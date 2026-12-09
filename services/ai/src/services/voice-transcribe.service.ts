/**
 * The customer's voice notes as text (2026-11-30, Omer's batch item 3: Teva and Alea customers send voice notes and
 * nothing transcribed them; the bot saw "[Voice message]").
 *
 * The vendor is a switch: VOICE_TRANSCRIBE_VENDOR = "deepgram" | "off" (default off). Deepgram nova-3, language he,
 * won the bake-off on 19 real notes (no language switches, no invented text, ~2x faster); its key is
 * DEEPGRAM_API_KEY. An LLM-vendor call, so it lives here in services/ai.
 *
 * A note is transcribed once: the text is stored on the message (metadata.transcript), and every later read uses it.
 * An empty transcript is no text: the turn asks once to write it and never guesses. A transcript can mishear names,
 * numbers and places (the bake-off: "2.30" came back "30"), so it is marked as one wherever it is shown to the model.
 * Never throws: a note that could not be read is reported with its reason and the turn goes on without it.
 */
import { prisma, trackAIUsage } from "@chatcenter/shared";
import { signMediaUrl, signedMediaPath, storedUploadName } from "@chatcenter/shared/src/lib/media-url";
import { providerCdn } from "./reply-engine/v3/images";

export const TRANSCRIBE_MS = 8000;
export const MAX_AUDIO_BYTES = 16 * 1024 * 1024;
export const DEEPGRAM_MODEL = "nova-3";

export interface StoredTranscript { text: string; vendor: string; model: string; seconds: number; ms: number; at: string }
export interface AudioRow { id: string; messageType?: string | null; mediaUrl?: string | null; metadata?: any }
export type TranscribeMiss = "off" | "no_key" | "no_signature" | "status" | "too_large" | "empty_audio" | "fetch_failed" | "vendor_failed" | "not_fetchable";
export interface TurnTranscripts {
  /** message id -> text ("" when the vendor heard nothing). */
  texts: Map<string, string>;
  failed: Array<{ id: string; reason: TranscribeMiss; detail?: string }>;
}
export interface TranscribeDeps {
  fetch?: typeof fetch;
  conversationUrl?: string;
  vendor?: string;
  key?: string;
  /** false in a replay: read stored transcripts, write none. */
  persist?: boolean;
  now?: () => number;
}

export const voiceVendor = (env: NodeJS.ProcessEnv = process.env) => String(env.VOICE_TRANSCRIBE_VENDOR ?? "off").trim().toLowerCase();

export function isAudioRow(m: AudioRow): boolean {
  const t = String(m?.messageType ?? "").toLowerCase();
  if (t === "audio" || t === "voice" || t === "ptt") return true;
  return String(m?.metadata?.media?.mimeType ?? "").toLowerCase().startsWith("audio/");
}

/** A transcript stored on the message by an earlier read, or null. */
export function storedTranscript(m: AudioRow): StoredTranscript | null {
  const t = m?.metadata?.transcript;
  return t && typeof t === "object" && typeof t.text === "string" ? (t as StoredTranscript) : null;
}

/** The turn's voice notes as text: stored ones as they are, the rest transcribed now (and stored, outside a replay). */
export async function transcribeTurnAudio(tenantId: string, rows: AudioRow[], deps: TranscribeDeps = {}): Promise<TurnTranscripts> {
  const out: TurnTranscripts = { texts: new Map(), failed: [] };
  const audio = (rows ?? []).filter((m) => m?.id && isAudioRow(m));
  for (const m of audio) {
    const stored = storedTranscript(m);
    if (stored) { out.texts.set(m.id, stored.text); continue; }
    const vendor = deps.vendor ?? voiceVendor();
    if (vendor !== "deepgram") { out.failed.push({ id: m.id, reason: "off" }); continue; }
    const key = deps.key ?? String(process.env.DEEPGRAM_API_KEY ?? "").trim();
    if (!key) { out.failed.push({ id: m.id, reason: "no_key" }); continue; }
    const got = await transcribeOne(tenantId, m, key, deps).catch((e: any) => ({ reason: "vendor_failed" as const, detail: String(e?.name ?? e?.message ?? "").slice(0, 40) }));
    if ("reason" in got) { out.failed.push({ id: m.id, reason: got.reason, ...(got.detail ? { detail: got.detail } : {}) }); continue; }
    out.texts.set(m.id, got.text);
    if (deps.persist !== false) {
      await prisma.message.updateMany({ where: { id: m.id, tenantId }, data: { metadata: { ...(m.metadata && typeof m.metadata === "object" ? m.metadata : {}), transcript: got } as any } }).catch(() => undefined);
    }
    void Promise.resolve(trackAIUsage({ tenantId, feature: "voice_transcription", model: `deepgram-${DEEPGRAM_MODEL}`, promptTokens: 0, completionTokens: 0, totalTokens: 0, metadata: { seconds: got.seconds, messageId: m.id } } as any)).catch(() => undefined);
  }
  for (const f of out.failed) if (f.reason !== "off") console.warn(`[voice] note not transcribed tenant=${tenantId} message=${f.id} reason=${f.reason}${f.detail ? ` detail=${f.detail}` : ""}`);
  return out;
}

async function transcribeOne(tenantId: string, m: AudioRow, key: string, deps: TranscribeDeps): Promise<StoredTranscript | { reason: TranscribeMiss; detail?: string }> {
  const f = deps.fetch ?? fetch;
  const stored = storedUploadName(m.mediaUrl);
  let target: string;
  if (stored) {
    const signed = signMediaUrl({ messageId: m.id, tenantId, ttlSeconds: 120 });
    if (!signed?.sig) return { reason: "no_signature" };
    target = `${(deps.conversationUrl ?? process.env.CONVERSATION_SERVICE_URL ?? "http://conversation:4002").replace(/\/$/, "")}${signedMediaPath(m.id, signed)}`;
  } else if (providerCdn(m.mediaUrl)) {
    target = String(m.mediaUrl);
  } else {
    return { reason: "not_fetchable" };
  }
  const media = await f(target, { signal: AbortSignal.timeout(TRANSCRIBE_MS) }).catch(() => null);
  if (!media) return { reason: "fetch_failed" };
  if (!media.ok) return { reason: "status", detail: String(media.status) };
  const buf = Buffer.from(await media.arrayBuffer());
  if (!buf.length) return { reason: "empty_audio" };
  if (buf.length > MAX_AUDIO_BYTES) return { reason: "too_large", detail: String(buf.length) };
  const type = String(m.metadata?.media?.mimeType ?? media.headers.get("content-type") ?? "audio/ogg").split(";")[0].trim() || "audio/ogg";
  const t0 = (deps.now ?? Date.now)();
  const r = await f(`https://api.deepgram.com/v1/listen?model=${DEEPGRAM_MODEL}&language=he&smart_format=true&punctuate=true`, {
    method: "POST", headers: { Authorization: `Token ${key}`, "Content-Type": type }, body: buf, signal: AbortSignal.timeout(TRANSCRIBE_MS),
  });
  if (!r.ok) return { reason: "vendor_failed", detail: String(r.status) };
  const j: any = await r.json();
  return {
    text: String(j?.results?.channels?.[0]?.alternatives?.[0]?.transcript ?? "").trim(),
    vendor: "deepgram", model: DEEPGRAM_MODEL, seconds: Number(j?.metadata?.duration ?? 0),
    ms: (deps.now ?? Date.now)() - t0, at: new Date((deps.now ?? Date.now)()).toISOString(),
  };
}

/** How a transcribed note reads in the customer's words of a turn and in the history. */
export const TRANSCRIPT_LABEL = "[Voice message, transcribed automatically: names, numbers and places may be misheard]";
export const transcriptLine = (text: string) => `${TRANSCRIPT_LABEL} ${text}`;
/**
 * The customer's words alone, for a search (2026-12-09, Smoovee replay: the store was searched for "Voice message
 * transcribed automatically", 12.6 s for nothing, which also timed out the hand-over check). The model still reads the
 * label; no search does.
 */
export const spokenOnly = (text: string) => String(text ?? "").split(TRANSCRIPT_LABEL).join(" ").replace(/[ \t]+/g, " ").replace(/^ | $/gm, "").trim();
/** The turn's note when a voice note was transcribed: a number or a place that drives an action is confirmed first. */
export const VOICE_TRANSCRIPT_NOTE =
  "## The customer's voice message\nIt was transcribed automatically, so a name, a number or a place in it may be misheard. Answer what it asks. A number, a size, an amount or a place from it that an action, an order or a price depends on: say it back and ask the customer to confirm it before you use it.";
/** The turn's note when a voice note could not be read: ask once to write it, never guess. */
export const VOICE_UNHEARD_NOTE =
  "## The customer's voice message\nIt could not be turned into text. Ask the customer, once and briefly, to write what they said. Never guess what it said.";
