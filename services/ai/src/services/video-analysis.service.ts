/**
 * Videos (Instagram plan P3, 2026-12-14; ffmpeg approved by Omer as D1). A reel, a video story or a customer's own video:
 *
 * - Frames: VIDEO_FRAMES stills spread over the video (ffmpeg, a child process with a time limit; no npm package).
 * - Sound: what is said in it, by Deepgram (already used for voice notes; it takes mp4 as it is). Optional: off when
 *   VOICE_TRANSCRIBE_VENDOR is not deepgram.
 * - One vision call over the frames and the transcript: a short description, whether it shows a defect or damage, and
 *   the items in it. The middle frame then goes through the photo match (visual-match.service), with the caption and
 *   the transcript as the customer's words.
 * - Once per video: cached per tenant and media id. Caps: VIDEO_MAX_BYTES and VIDEO_MAX_SECONDS (longer videos are
 *   sampled over their first VIDEO_MAX_SECONDS).
 * - Never throws. Without ffmpeg (the image lacks it), the analysis reports no_ffmpeg and callers fall back to the
 *   cover picture and the caption, as before.
 */
import { execFile } from "child_process";
import { promisify } from "util";
import { mkdtemp, readFile, rm, writeFile } from "fs/promises";
import os from "os";
import path from "path";
import { getRedis } from "@chatcenter/shared";
import { generateResponse } from "./ai.service";
import { storedUploadName } from "@chatcenter/shared/src/lib/media-url";
import { safeFetchBuffer } from "@chatcenter/shared/src/lib/safe-fetch";
import { matchProductFromImage, visualModel, type MatchResult, type VisualDeps } from "./visual-match.service";

const run = promisify(execFile);

export const VIDEO_AI_TYPE = "video_analysis";
export const VIDEO_FRAMES = 5;
export const VIDEO_MAX_BYTES = 50 * 1024 * 1024;
export const VIDEO_MAX_SECONDS = 60;
const FFMPEG_MS = 20000;
const FETCH_MS = 15000;
const TRANSCRIBE_MS = 15000;
const CACHE_TTL_S = 30 * 24 * 3600;

export interface VideoSummary { summary: string; showsDefect: boolean; defect: string | null; items: string[] }

export interface VideoAnalysis {
  status: "ok" | "unreadable" | "too_large" | "no_ffmpeg" | "no_frames";
  durationSec?: number;
  frames?: number;
  transcript?: string | null;
  described?: VideoSummary | null;
  match?: MatchResult | null;
  cached?: boolean;
}

export interface VideoDeps extends VisualDeps {
  fetchVideo?: (url: string) => Promise<Buffer | null>;
  /** Stills from the video (jpeg), and its length. */
  frames?: (video: Buffer, count: number) => Promise<{ frames: Buffer[]; durationSec: number }>;
  transcribe?: (video: Buffer) => Promise<string | null>;
  summarize?: (args: { tenantId: string; frames: Buffer[]; transcript: string | null; caption: string | null }) => Promise<VideoSummary | null>;
  match?: typeof matchProductFromImage;
}

async function defaultFetchVideo(url: string): Promise<Buffer | null> {
  const name = storedUploadName(url);
  if (name) {
    const base = (process.env.CONVERSATION_SERVICE_URL ?? "http://conversation:4002").replace(/\/$/, "");
    const res = await fetch(`${base}/api/uploads/${name}`, { signal: AbortSignal.timeout(FETCH_MS) }).catch(() => null);
    if (!res?.ok) return null;
    if (Number(res.headers.get("content-length") ?? 0) > VIDEO_MAX_BYTES) return Buffer.alloc(VIDEO_MAX_BYTES + 1);
    return Buffer.from(await res.arrayBuffer());
  }
  if (!/^https:\/\//i.test(url)) return null;
  const r = await safeFetchBuffer(url, { maxBytes: VIDEO_MAX_BYTES, timeoutMs: FETCH_MS, maxRedirects: 3 }).catch(() => null);
  if (r?.tooLarge) return Buffer.alloc(VIDEO_MAX_BYTES + 1);
  return r?.ok && r.buffer ? r.buffer : null;
}

/** Evenly spread times (seconds) inside the sampled length, never the very first or last instant. */
export function frameTimes(durationSec: number, count: number): number[] {
  const span = Math.max(0.1, Math.min(durationSec || 0, VIDEO_MAX_SECONDS));
  return Array.from({ length: count }, (_, i) => Number(((span * (i + 1)) / (count + 1)).toFixed(2)));
}

async function defaultFrames(video: Buffer, count: number): Promise<{ frames: Buffer[]; durationSec: number }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "vid-"));
  try {
    const file = path.join(dir, "in");
    await writeFile(file, video);
    const probe = await run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file], { timeout: FFMPEG_MS });
    const durationSec = Number(String(probe.stdout).trim()) || 0;
    const frames: Buffer[] = [];
    for (const [i, t] of frameTimes(durationSec, count).entries()) {
      const out = path.join(dir, `f${i}.jpg`);
      await run("ffmpeg", ["-v", "error", "-ss", String(t), "-i", file, "-frames:v", "1", "-vf", "scale='min(768,iw)':-2", "-q:v", "4", "-y", out], { timeout: FFMPEG_MS })
        .then(async () => frames.push(await readFile(out)))
        .catch(() => undefined);
    }
    return { frames, durationSec };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function defaultTranscribe(video: Buffer): Promise<string | null> {
  const key = process.env.DEEPGRAM_API_KEY;
  if (String(process.env.VOICE_TRANSCRIBE_VENDOR ?? "off").toLowerCase() !== "deepgram" || !key) return null;
  const r = await fetch("https://api.deepgram.com/v1/listen?model=nova-3&language=he&smart_format=true&punctuate=true", {
    method: "POST", headers: { Authorization: `Token ${key}`, "Content-Type": "video/mp4" }, body: video, signal: AbortSignal.timeout(TRANSCRIBE_MS),
  }).catch(() => null);
  if (!r?.ok) return null;
  const j: any = await r.json().catch(() => null);
  return String(j?.results?.channels?.[0]?.alternatives?.[0]?.transcript ?? "").trim() || null;
}

export const SUMMARY_PROMPT = [
  "These are stills from one short video a customer sent to an online store, or shared from the store's own posts, in order.",
  "Describe what the video shows in one or two plain sentences: the items in it (type, colours) and what happens.",
  "Say whether it shows a defect or damage in an item (a tear, a stain, a broken part, a wrong item): true only when you can see it.",
  'Answer JSON only: {"summary": "...", "showsDefect": true|false, "defect": "what is wrong" or null, "items": ["short item descriptions"]}.',
].join("\n");

async function defaultSummarize(args: { tenantId: string; frames: Buffer[]; transcript: string | null; caption: string | null }): Promise<VideoSummary | null> {
  const content: any[] = [
    { type: "text", text: [args.caption ? `Caption: ${args.caption.slice(0, 500)}` : "", args.transcript ? `What is said in it (automatic, may be misheard): ${args.transcript.slice(0, 1000)}` : ""].filter(Boolean).join("\n") || "No caption, no speech." },
    ...args.frames.map((f) => ({ type: "image_url", image_url: { url: `data:image/jpeg;base64,${f.toString("base64")}`, detail: "low" } })),
  ];
  const r = await generateResponse({
    tenantId: args.tenantId, model: visualModel(), temperature: 0, maxTokens: 300, responseFormat: { type: "json_object" },
    metadata: { type: VIDEO_AI_TYPE }, messages: [{ role: "system", content: SUMMARY_PROMPT }, { role: "user", content }],
  } as any);
  return parseSummary((r as any)?.content);
}

export function parseSummary(raw: unknown): VideoSummary | null {
  try {
    const j = typeof raw === "string" ? JSON.parse(raw) : raw;
    const summary = String((j as any)?.summary ?? "").replace(/[–—]/g, ",").trim().slice(0, 400);
    if (!summary) return null;
    const showsDefect = (j as any)?.showsDefect === true;
    return {
      summary,
      showsDefect,
      defect: showsDefect && typeof (j as any)?.defect === "string" ? String((j as any).defect).slice(0, 200) : null,
      items: Array.isArray((j as any)?.items) ? (j as any).items.filter((x: unknown) => typeof x === "string").slice(0, 5).map((x: string) => x.slice(0, 80)) : [],
    };
  } catch {
    return null;
  }
}

/** What the video shows, what is said in it, and the store product it shows. Once per video. Never throws. */
export async function analyzeVideo(
  tenantId: string,
  video: { url?: string; bytes?: Buffer; cacheKey?: string },
  context: { caption?: string | null; text?: string | null } = {},
  deps: VideoDeps = {},
): Promise<VideoAnalysis> {
  const r = deps.redis ?? getRedis();
  const key = video.cacheKey ? `vis:video:${tenantId}:${video.cacheKey}` : null;
  if (key) {
    const hit = await Promise.resolve(r.get(key)).catch(() => null);
    if (hit) { try { return { ...JSON.parse(hit), cached: true }; } catch { /* recompute */ } }
  }
  try {
    const buf = video.bytes ?? (video.url ? await (deps.fetchVideo ?? defaultFetchVideo)(video.url).catch(() => null) : null);
    if (!buf?.length) return { status: "unreadable" };
    if (buf.length > VIDEO_MAX_BYTES) return { status: "too_large" };
    let got: { frames: Buffer[]; durationSec: number };
    try {
      got = await (deps.frames ?? defaultFrames)(buf, VIDEO_FRAMES);
    } catch (err: any) {
      if (err?.code === "ENOENT") return { status: "no_ffmpeg" };
      throw err;
    }
    if (!got.frames.length) return { status: "no_frames", durationSec: got.durationSec };
    const transcript = await (deps.transcribe ?? defaultTranscribe)(buf).catch(() => null);
    const caption = context.caption ?? null;
    const [described, match] = await Promise.all([
      (deps.summarize ?? defaultSummarize)({ tenantId, frames: got.frames, transcript, caption }).catch(() => null),
      (deps.match ?? matchProductFromImage)(
        tenantId,
        { bytes: got.frames[Math.floor(got.frames.length / 2)], ...(video.cacheKey ? { cacheKey: `${video.cacheKey}:frame` } : {}) },
        { caption, text: [context.text, transcript].filter(Boolean).join("\n") || null },
        deps,
      ).catch(() => null),
    ]);
    const out: VideoAnalysis = { status: "ok", durationSec: got.durationSec, frames: got.frames.length, transcript, described, match };
    if (key) await Promise.resolve(r.set(key, JSON.stringify(out), "EX", CACHE_TTL_S)).catch(() => null);
    return out;
  } catch (err: any) {
    console.warn(`[video-analysis] tenant=${tenantId} key=${video.cacheKey ?? "-"}: ${String(err?.message ?? err).slice(0, 120)}`);
    return { status: "unreadable" };
  }
}
