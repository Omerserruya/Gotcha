/**
 * Which store product is in this picture (2026-12-14, Instagram plan P2, with the Supervisor's addition).
 *
 * A customer sends a photo, a screenshot of a story, or replies to the brand's post: "do you have this?". The words
 * rarely match the product's title, so the match goes by sight:
 *   1. Every product's main photo is described once, in fixed fields (type, colours, cut, material, details, text on
 *      the item), and kept on product_index (visual_desc / visual_text). Described again only when the image changes;
 *      at most VISUAL_DESCRIBE_DAILY_CAP a tenant a day.
 *   2. At match time the customer's picture is described in the same fields.
 *   3. Candidates (at most 8): word overlap of that description with each product's description, title and text,
 *      plus the caption and any text the customer wrote, which count three times (a product's own name in a post is
 *      the strongest signal there is).
 *   4. One compare call: the picture beside the candidates' photos. The model picks one, says it is not sure between
 *      two or three, or says none of them.
 * Confidence rules (the plan's B2.2, enforced here, not left to the model): "high" names one product; "medium" names
 * two or three to ask "this one?"; "none" names nothing. The caller never quotes stock or price for a product the
 * customer has not confirmed.
 *
 * Model: gpt-6-luna (the engine's), VISUAL_MATCH_MODEL to try another; no new vendor, no embeddings service. Every
 * call goes through generateResponse, so it is logged like every AI call. Never throws: a failure is "none" with its
 * reason.
 */
import { messagingCardsEnabled } from "./messaging-cards-turn.service";
import crypto from "crypto";
import { prisma } from "@chatcenter/shared";
import { precomputeCardLines, CARD_LINE_CHANNELS } from "./card-button-line.service";
import { getRedis } from "@chatcenter/shared/src/lib/redis";
import { safeFetchBuffer } from "@chatcenter/shared/src/lib/safe-fetch";
import { storedUploadName } from "@chatcenter/shared/src/lib/media-url";
import { generateResponse, getDefaultModel } from "./ai.service";
import { sniffImage, MAX_IMAGE_BYTES } from "./reply-engine/v3/images";

export const VISUAL_AI_TYPE = "visual_match";
export const MAX_CANDIDATES = 10;
export const MATCH_CACHE_S = 7 * 24 * 60 * 60;
export const IMAGE_FETCH_MS = 6000;

export function visualModel(env: NodeJS.ProcessEnv = process.env): string {
  return String(env.VISUAL_MATCH_MODEL ?? "").trim() || getDefaultModel();
}
export function describeDailyCap(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.VISUAL_DESCRIBE_DAILY_CAP ?? 500);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 500;
}

export interface VisualDesc { type: string; colours: string[]; cut: string; material: string; details: string[]; textOnItem: string }
export interface Candidate { productId: string; storeKey: string; title: string; imageUrl: string | null; permalink: string | null; score: number }
export interface Usage { calls: number; inputTokens: number; outputTokens: number; ms: number }
export interface MatchResult {
  confidence: "high" | "medium" | "none";
  /** high: one; medium: two or three; none: empty. */
  products: Candidate[];
  reason: string;
  described: VisualDesc | null;
  candidates: number;
  /** The products the model compared against (empty before that step). */
  candidateIds?: string[];
  usage: Usage;
  cached?: boolean;
}

export type ModelCall = (input: { tenantId: string; model: string; messages: any[]; maxTokens: number }) => Promise<{ content: string; inputTokens: number; outputTokens: number }>;
export interface VisualDeps {
  model?: ModelCall;
  modelName?: string;
  fetchImage?: (url: string) => Promise<Buffer | null>;
  db?: any;
  redis?: any;
  now?: () => number;
  /** Whether a tenant has messaging cards on (messaging-cards-turn.service); a seam for tests. */
  cardsEnabled?: (tenantId: string) => boolean;
  /** A video's analysis (video-analysis.service, P3); a seam for tests. */
  analyzeVideo?: (tenantId: string, video: { url?: string; cacheKey?: string }, context: { caption?: string | null }) => Promise<{ status: string; match?: MatchResult | null }>;
  /** The hourly job's card lines (card-button-line.service); a seam for tests. */
  precomputeLines?: (tenantId: string, cap: number) => Promise<{ candidates: number; made: number; capped: boolean }>;
}

const defaultModelCall: ModelCall = async ({ tenantId, model, messages, maxTokens }) => {
  const r = await generateResponse({ tenantId, model, temperature: 0, maxTokens, responseFormat: { type: "json_object" }, metadata: { type: VISUAL_AI_TYPE }, messages } as any);
  return { content: r.content, inputTokens: Number(r.usage?.input_tokens ?? 0), outputTokens: Number(r.usage?.output_tokens ?? 0) };
};

/** A product photo (https) or our own upload, as bytes; null when it cannot be read. */
async function defaultFetchImage(url: string): Promise<Buffer | null> {
  const name = storedUploadName(url);
  if (name) {
    const base = (process.env.CONVERSATION_SERVICE_URL ?? "http://conversation:4002").replace(/\/$/, "");
    const res = await fetch(`${base}/api/uploads/${name}`, { signal: AbortSignal.timeout(IMAGE_FETCH_MS) }).catch(() => null);
    if (!res?.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    return buf.length && buf.length <= MAX_IMAGE_BYTES ? buf : null;
  }
  if (!/^https:\/\//i.test(url)) return null;
  const r = await safeFetchBuffer(url, { maxBytes: MAX_IMAGE_BYTES, timeoutMs: IMAGE_FETCH_MS, maxRedirects: 3 }).catch(() => null);
  return r?.ok && r.buffer && !r.tooLarge ? r.buffer : null;
}

/** Bytes as an image part the model reads, or null when they are not a readable image. */
export function imagePart(buf: Buffer | null, detail: "low" | "auto"): { type: "image_url"; image_url: { url: string; detail: "low" | "auto" } } | null {
  if (!buf?.length) return null;
  const type = sniffImage(buf);
  if (!type || type === "image/heic") return null;
  return { type: "image_url", image_url: { url: `data:${type};base64,${buf.toString("base64")}`, detail } };
}

const DESCRIBE_PROMPT = [
  "You describe the main item for sale in a picture, for matching it to a store's products. Answer ONLY with JSON:",
  '{ "type": string, "colours": [string], "cut": string, "material": string, "details": [string], "textOnItem": string }',
  "- type: what the item is, in 1 to 3 words (dress, sneakers, mixer cover, ring).",
  "- colours: its main colours, most visible first, at most 3.",
  "- cut: shape or cut (midi, oversized, high top, round); empty when not applicable.",
  "- material: what it looks made of (cotton, leather, denim, silicone); empty when unsure.",
  "- details: up to 6 visible details that tell it apart (buttons, ruffles, logo, stripes, slit, print).",
  "- textOnItem: any text printed on the item or its tag; empty when none.",
  "Words in English, plus the Hebrew word in brackets for type and colours, e.g. \"dress (שמלה)\". Describe only what is visible; never guess a brand. When there is no item for sale in the picture, type is \"none\".",
].join("\n");

function cleanDesc(raw: any): VisualDesc | null {
  if (!raw || typeof raw !== "object") return null;
  const str = (v: unknown, n = 80) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, n) : "");
  const arr = (v: unknown, k: number) => (Array.isArray(v) ? v.map((x) => str(x, 60)).filter(Boolean).slice(0, k) : []);
  const d: VisualDesc = { type: str(raw.type, 60), colours: arr(raw.colours ?? raw.colors, 3), cut: str(raw.cut), material: str(raw.material), details: arr(raw.details, 6), textOnItem: str(raw.textOnItem, 120) };
  return d.type ? d : null;
}

/** The description as plain words for matching (lowercase, both scripts). */
export function descText(d: VisualDesc): string {
  return [d.type, ...d.colours, d.cut, d.material, ...d.details, d.textOnItem].join(" ").toLowerCase().replace(/[()"'.,:;!?\/\\[\]{}]/g, " ").replace(/\s+/g, " ").trim();
}

const STOP = new Set(["the", "a", "an", "and", "or", "of", "with", "in", "on", "for", "to", "is", "none", "item", "של", "עם", "את", "זה", "זו", "יש", "לכם", "גם", "או", "על", "the", "this", "do", "you", "have", "it"]);
export function words(text: string): string[] {
  return String(text ?? "").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 2 && !STOP.has(w));
}

/** Describe one picture. */
export async function describeImage(tenantId: string, part: NonNullable<ReturnType<typeof imagePart>>, deps: VisualDeps, usage: Usage): Promise<VisualDesc | null> {
  const call = deps.model ?? defaultModelCall;
  const t0 = Date.now();
  const r = await call({ tenantId, model: deps.modelName ?? visualModel(), maxTokens: 400, messages: [{ role: "user", content: [{ type: "text", text: DESCRIBE_PROMPT }, part] }] });
  usage.calls++; usage.inputTokens += r.inputTokens; usage.outputTokens += r.outputTokens; usage.ms += Date.now() - t0;
  try { return cleanDesc(JSON.parse(r.content)); } catch { return null; }
}

/** Which image was described: its URL (Shopify and Woo give a changed image a new URL), so nothing is fetched to check. */
export const imageHash = (url: string) => crypto.createHash("sha256").update(url).digest("hex").slice(0, 32);

/**
 * The catalogue's photos described, the ones not yet described or whose image changed, at most the day's cap.
 * Returns how many were described now.
 */
export async function describeCatalog(tenantId: string, deps: VisualDeps & { limit?: number } = {}): Promise<{ described: number; failed: number; capped: boolean; usage: Usage }> {
  const db = deps.db ?? prisma;
  const usage: Usage = { calls: 0, inputTokens: 0, outputTokens: 0, ms: 0 };
  const cap = describeDailyCap();
  const r = deps.redis ?? getRedis();
  const day = new Date((deps.now ?? Date.now)()).toISOString().slice(0, 10);
  const key = `vis:desc:${tenantId}:${day}`;
  const used = Number(await r.get(key).catch(() => 0)) || 0;
  const budget = Math.max(0, Math.min(cap - used, deps.limit ?? cap));
  if (budget === 0) return { described: 0, failed: 0, capped: true, usage };
  const rows: any[] = await db.productIndex.findMany({
    where: { tenantId, imageUrl: { not: null } },
    select: { id: true, imageUrl: true, visualImageHash: true },
    orderBy: { updatedAt: "desc" },
    take: 2000,
  });
  const fetchImage = deps.fetchImage ?? defaultFetchImage;
  let described = 0, failed = 0, spent = 0;
  for (const row of rows) {
    if (spent >= budget) break;
    const url = String(row.imageUrl);
    const hash = imageHash(url);
    if (row.visualImageHash === hash) continue;
    const buf = await fetchImage(url).catch(() => null);
    const part = imagePart(buf, "auto");
    if (!part) { failed++; continue; }
    spent++;
    const d = await describeImage(tenantId, part, deps, usage).catch(() => null);
    if (!d) { failed++; continue; }
    await db.productIndex.update({ where: { id: row.id }, data: { visualDesc: d as any, visualText: descText(d), visualImageHash: hash, visualModel: deps.modelName ?? visualModel(), visualAt: new Date((deps.now ?? Date.now)()) } });
    described++;
  }
  if (spent) await r.set(key, String(used + spent), "EX", 36 * 60 * 60).catch(() => undefined);
  return { described, failed, capped: spent >= budget && rows.length > described + failed, usage };
}

/** The products most like the description and the words around the picture (caption, the customer's text). */
export function rankCandidates(rows: Array<{ productId: string; storeKey: string; title: string; docText?: string | null; visualText?: string | null; imageUrl?: string | null; permalink?: string | null }>, desc: VisualDesc | null, context: string, max = MAX_CANDIDATES): Candidate[] {
  const seen = new Set(desc ? words(descText(desc)) : []);
  const typeWords = new Set(desc ? words(desc.type) : []);
  const ctx = new Set(words(context));
  const scored = rows.map((p) => {
    const title = new Set(words(p.title));
    const body = new Set(words(`${p.docText ?? ""} ${p.visualText ?? ""}`));
    let score = 0;
    for (const w of seen) { if (body.has(w) || title.has(w)) score += 1; }
    const ownType = new Set(words(p.visualText ?? "").slice(0, 4));
    for (const w of typeWords) { if (title.has(w) || ownType.has(w)) score += 3; }
    for (const w of ctx) { if (title.has(w)) score += 3; }
    return { productId: p.productId, storeKey: p.storeKey, title: p.title, imageUrl: p.imageUrl ?? null, permalink: p.permalink ?? null, score };
  });
  return scored.filter((c) => c.score > 0 && c.imageUrl).sort((a, b) => b.score - a.score).slice(0, max);
}

const COMPARE_PROMPT = (n: number, words: { caption?: string | null; text?: string | null } = {}) => [
  `You match a customer's picture to a store's products. Image Q is the customer's picture. Images C1 to C${n} are product photos from the store, each with its title.`,
  ...(words.text ? [`The customer wrote: "${String(words.text).replace(/\s+/g, " ").slice(0, 300)}"`] : []),
  ...(words.caption ? [`The post or story's caption: "${String(words.caption).replace(/\s+/g, " ").slice(0, 300)}"`] : []),
  "Answer ONLY with JSON: { \"pick\": \"C<n>\" or null, \"confidence\": \"high\" | \"medium\" | \"none\", \"alternatives\": [\"C<n>\"], \"reason\": string }",
  "- Ignore what was added on top of the picture: text, stickers, frames, a blurred background, a screenshot's bars.",
  "- A picture often shows a whole outfit (a top and a bottom). When the customer's words or the caption name the item (\"the pants\", a product name), match that item. When they do not say which item and candidates match different items of the outfit, answer medium with those candidates.",
  "- high: the item is clearly the same product as one candidate: same type, same colour, AND the telling details (neckline, straps, waistband, length, cut, texture, logo) are visible in both and agree. Same type and colour alone is not enough: that is medium.",
  "- medium: it is very likely one of two or three candidates and you cannot tell which; pick the likeliest and list the others in alternatives.",
  "- none: none of the candidates is the same product. A similar style, a different colour, or the same kind of item from another brand is not the same product.",
  "- When unsure between high and medium, say medium. When unsure between medium and none, say none.",
  "- reason: one short English sentence naming the detail you relied on.",
].join("\n");

const COLOUR_FAMILIES: Array<[string, RegExp]> = [
  ["black", /\b(black|charcoal|jet|onyx)\b/],
  ["grey", /\b(gr[ae]y|charcoal|heather|silver|ash|stone)\b/],
  ["white", /\b(white|ivory|cream|off-white|ecru|beige|oat)\b/],
  ["brown", /\b(brown|taupe|mocha|chocolate|camel|tan|beige|coffee|truffle|toffee|cognac)\b/],
  ["blue", /\b(blue|navy|denim|indigo|cobalt|azure|teal|turquoise|sky)\b/],
  ["green", /\b(green|olive|sage|mint|khaki|emerald|forest)\b/],
  ["red", /\b(red|burgundy|wine|maroon|chili|crimson|cherry)\b/],
  ["pink", /\b(pink|blush|rose|fuchsia|magenta|peach|coral)\b/],
  ["purple", /\b(purple|lilac|lavender|violet|plum|mauve)\b/],
  ["yellow", /\b(yellow|mustard|lemon|gold)\b/],
  ["orange", /\b(orange|rust|terracotta|peach|coral)\b/],
];
function colourFamilies(colours: string[]): Set<string> {
  const out = new Set<string>();
  for (const c of colours) for (const [f, re] of COLOUR_FAMILIES) if (re.test(String(c).toLowerCase())) out.add(f);
  return out;
}
/** A confident match needs a colour in common with the customer's picture (when both sides name one we know). */
export function coloursAgree(desc: VisualDesc | null, productColours: string[] | undefined): boolean {
  const a = colourFamilies(desc?.colours ?? []);
  const b = colourFamilies(productColours ?? []);
  if (!a.size || !b.size) return true;
  for (const f of a) if (b.has(f)) return true;
  return false;
}

/** Which store product is in this picture. */
export async function matchProductFromImage(
  tenantId: string,
  image: { url?: string; bytes?: Buffer; cacheKey?: string },
  context: { caption?: string | null; text?: string | null } = {},
  deps: VisualDeps = {},
): Promise<MatchResult> {
  const usage: Usage = { calls: 0, inputTokens: 0, outputTokens: 0, ms: 0 };
  const none = (reason: string, described: VisualDesc | null = null, candidates = 0): MatchResult => ({ confidence: "none", products: [], reason, described, candidates, usage });
  const r = deps.redis ?? getRedis();
  const cacheKey = image.cacheKey ? `vis:match:${tenantId}:${image.cacheKey}` : null;
  if (cacheKey) {
    const hit = await r.get(cacheKey).catch(() => null);
    if (hit) { try { return { ...JSON.parse(hit), cached: true }; } catch { /* recompute */ } }
  }
  const fetchImage = deps.fetchImage ?? defaultFetchImage;
  const buf = image.bytes ?? (image.url ? await fetchImage(image.url).catch(() => null) : null);
  const q = imagePart(buf, "auto");
  if (!q) return none("image_unreadable");
  const db = deps.db ?? prisma;
  try {
    // No indexed products: nothing to match, no model call.
    const rows: any[] = await db.productIndex.findMany({
      where: { tenantId, imageUrl: { not: null } },
      select: { productId: true, storeKey: true, title: true, docText: true, visualText: true, visualDesc: true, imageUrl: true, permalink: true },
      take: 5000,
    });
    if (!rows.length) return none("no_catalogue");
    const desc = await describeImage(tenantId, q, deps, usage);
    if (desc && /^none\b/i.test(desc.type)) return none("no_item_in_picture", desc);
    const rowsColours = new Map<string, string[] | undefined>(rows.map((p) => [p.productId, Array.isArray(p.visualDesc?.colours) ? p.visualDesc.colours : undefined]));
    const cands = rankCandidates(rows, desc, `${context.caption ?? ""} ${context.text ?? ""}`);
    if (!cands.length) return none("no_candidates", desc);
    const parts: any[] = [{ type: "text", text: COMPARE_PROMPT(cands.length, context) }, { type: "text", text: "Image Q (the customer's picture):" }, q];
    const shown: Candidate[] = [];
    for (const c of cands) {
      const p = imagePart(await fetchImage(String(c.imageUrl)).catch(() => null), "low");
      if (!p) continue;
      shown.push(c);
      parts.push({ type: "text", text: `Image C${shown.length}: ${c.title.slice(0, 120)}` }, p);
    }
    if (!shown.length) return none("candidate_images_unreadable", desc, cands.length);
    if (shown.length !== cands.length) parts[0] = { type: "text", text: COMPARE_PROMPT(shown.length, context) };
    // Two opinions in parallel, the candidates in opposite orders (a pick that follows the order is not trusted).
    const call = deps.model ?? defaultModelCall;
    const reversed = [...shown].reverse();
    const partsB: any[] = [parts[0], parts[1], parts[2]];
    reversed.forEach((c, i) => {
      const at = 3 + shown.indexOf(c) * 2;
      partsB.push({ type: "text", text: `Image C${i + 1}: ${c.title.slice(0, 120)}` }, parts[at + 1]);
    });
    const ask = async (content: any[], order: Candidate[]) => {
      const t0 = Date.now();
      const out = await call({ tenantId, model: deps.modelName ?? visualModel(), maxTokens: 300, messages: [{ role: "user", content }] });
      usage.calls++; usage.inputTokens += out.inputTokens; usage.outputTokens += out.outputTokens; usage.ms += Date.now() - t0;
      let ans: any = null;
      try { ans = JSON.parse(out.content); } catch { /* an opinion of none */ }
      const at = (l: unknown) => { const m = /^C(\d{1,2})$/.exec(String(l ?? "").trim()); const i = m ? Number(m[1]) - 1 : -1; return i >= 0 && i < order.length ? order[i] : null; };
      const pick = at(ans?.pick);
      const conf: "high" | "medium" | "none" = pick && (ans?.confidence === "high" || ans?.confidence === "medium") ? ans.confidence : "none";
      const alts = (Array.isArray(ans?.alternatives) ? ans.alternatives : []).map(at).filter((c: Candidate | null): c is Candidate => !!c && c !== pick);
      return { pick: conf === "none" ? null : pick, conf, alts, reason: typeof ans?.reason === "string" ? ans.reason.slice(0, 200) : "" };
    };
    const [a, b] = await Promise.all([ask(parts, shown), ask(partsB, reversed)]);
    const candidateIds = shown.map((c) => c.productId);
    let result: MatchResult;
    const reason = a.reason || b.reason;
    const desc0 = desc;
    if (a.conf === "high" && b.conf === "high" && a.pick === b.pick && coloursAgree(desc0, rowsColours.get(a.pick!.productId))) {
      result = { confidence: "high", products: [a.pick!], reason, described: desc0, candidates: shown.length, candidateIds, usage };
    } else if (a.pick || b.pick) {
      const list: Candidate[] = [];
      for (const c of [a.pick, b.pick, ...a.alts, ...b.alts]) if (c && !list.includes(c)) list.push(c);
      result = { confidence: "medium", products: list.slice(0, 3), reason: a.pick && b.pick && a.pick !== b.pick ? `opinions differ: ${reason}` : reason, described: desc0, candidates: shown.length, candidateIds, usage };
    } else result = { ...none(reason || "model_none", desc0, shown.length), candidateIds };
    if (cacheKey) await r.set(cacheKey, JSON.stringify({ ...result, usage: { calls: 0, inputTokens: 0, outputTokens: 0, ms: 0 } }), "EX", MATCH_CACHE_S).catch(() => undefined);
    return result;
  } catch (err: any) {
    return none(err?.name === "AiUnitsExhaustedError" ? "units_refused" : "model_failed");
  }
}

// ── Content customers engaged with, matched to products (P2, F2.1; Omer: on demand) ─────
//
// incoming-worker saves the story, post or reel a DM refers to (instagram_content, our uploads link, the caption) and
// asks for its match here, once per new item. The proposals are stored (instagram_content_matches, status "proposed")
// for the owner to confirm or reject; a decided match is never overwritten. The result is cached per media id.

/** The picture of an item: a video's cover, else the media itself. */
export function contentPicture(row: { mediaType?: string | null; mediaUrl?: string | null; thumbnailUrl?: string | null }): string | null {
  return row.mediaType === "video" ? row.thumbnailUrl ?? null : row.mediaUrl ?? row.thumbnailUrl ?? null;
}

export async function matchContent(tenantId: string, contentId: string, deps: VisualDeps = {}): Promise<{ status: "matched" | "none" | "skipped"; confidence?: string; proposals: number; reason?: string }> {
  const db = deps.db ?? prisma;
  const row: any = await db.instagramContent.findFirst({
    where: { id: contentId, tenantId },
    select: { id: true, mediaId: true, mediaType: true, mediaUrl: true, thumbnailUrl: true, caption: true, _count: { select: { matches: true } } },
  });
  if (!row) return { status: "skipped", proposals: 0, reason: "not_found" };
  if (row._count?.matches) return { status: "skipped", proposals: 0, reason: "already_matched" };
  // A reel or a video story (P3): the video itself is analysed (frames, speech), once, cached by media id, so a later
  // DM about it reads the analysis at once. Without ffmpeg or a readable video: the cover picture, as before.
  let r: MatchResult | null = null;
  let videoMiss: string | null = null;
  if (row.mediaType === "video" && row.mediaUrl) {
    const analyze = deps.analyzeVideo ?? (async (t: string, v: { url?: string; cacheKey?: string }, c: { caption?: string | null }) => (await import("./video-analysis.service")).analyzeVideo(t, v, c, deps));
    const v = await analyze(tenantId, { url: row.mediaUrl, cacheKey: `ig:${row.mediaId}` }, { caption: row.caption }).catch(() => null);
    if (v?.status === "ok" && v.match) r = v.match;
    else videoMiss = `video_${v?.status ?? "failed"}`;
  }
  if (!r) {
    const url = contentPicture(row);
    if (!url) return { status: "skipped", proposals: 0, reason: videoMiss ?? "no_picture" };
    r = await matchProductFromImage(tenantId, { url, cacheKey: `ig:${row.mediaId}` }, { caption: row.caption }, deps);
  }
  if (r.confidence === "none") return { status: "none", proposals: 0, reason: r.reason };
  let proposals = 0;
  for (const p of r.products) {
    await db.instagramContentMatch.upsert({
      where: { contentId_productSource_productRef: { contentId: row.id, productSource: p.storeKey, productRef: p.productId }, tenantId },
      create: { tenantId, contentId: row.id, productSource: p.storeKey, productRef: p.productId, title: p.title.slice(0, 300), imageUrl: p.imageUrl, confidence: r.confidence, status: "proposed" },
      update: {},
    });
    proposals++;
  }
  return { status: "matched", confidence: r.confidence, proposals };
}

// ── The catalogue's photos described, hourly (P2) ─────────────────────────────
//
// Its own repeatable, not a hook in the product index sync: every hour, each tenant whose store is indexed AND that has
// a connected channel where customers send photos (Instagram, Messenger, WhatsApp) gets its new or changed photos
// described, within the day's cap. VISUAL_DESCRIBE=off turns it off.

const DESCRIBE_QUEUE = "visual-describe";
const DESCRIBE_CRON = process.env.VISUAL_DESCRIBE_CRON || "17 * * * *";
const PHOTO_CHANNELS = ["INSTAGRAM", "MESSENGER", "WHATSAPP"];

export function visualDescribeOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env.VISUAL_DESCRIBE ?? "on").trim().toLowerCase() !== "off";
}

/** One tick: the tenants it applies to, one log line each. */
export async function runDescribeTick(deps: VisualDeps = {}): Promise<void> {
  if (!visualDescribeOn()) return;
  const db = deps.db ?? prisma;
  const indexed: Array<{ tenantId: string }> = await db.productIndex.groupBy({ by: ["tenantId"], where: { imageUrl: { not: null } } });
  if (!indexed.length) return;
  const withPhotos: Array<{ tenantId: string }> = await db.channelAccount.findMany({
    where: { tenantId: { in: indexed.map((r) => r.tenantId) }, channel: { in: PHOTO_CHANNELS }, isActive: true, connectionStatus: "CONNECTED" },
    select: { tenantId: true },
    distinct: ["tenantId"],
  });
  // Opt-in (Supervisor 12-14): only tenants with messaging cards on get vision calls; an off tenant gets none.
  const cardsOn = deps.cardsEnabled ?? ((t: string) => messagingCardsEnabled(t));
  for (const { tenantId } of withPhotos) {
    if (!cardsOn(tenantId)) continue;
    const r = await describeCatalog(tenantId, deps).catch((err: any) => { console.warn(`[visual-describe] tenant=${tenantId} failed: ${err?.message ?? err}`); return null; });
    if (r && (r.described || r.failed || r.capped)) {
      console.log(`[visual-describe] tenant=${tenantId} described=${r.described} failed=${r.failed}${r.capped ? " capped" : ""} tokens_in=${r.usage.inputTokens} tokens_out=${r.usage.outputTokens}`);
    }
  }
  // The product cards' button lines, made ahead for tenants that can show channel cards (card-button-line.service).
  const cardTenants: Array<{ tenantId: string }> = await db.channelAccount.findMany({
    where: { tenantId: { in: indexed.map((r) => r.tenantId) }, channel: { in: [...CARD_LINE_CHANNELS] as any }, isActive: true, connectionStatus: "CONNECTED" },
    select: { tenantId: true },
    distinct: ["tenantId"],
  });
  for (const { tenantId } of cardTenants) {
    if (!cardsOn(tenantId)) continue;
    const r = await (deps.precomputeLines ?? precomputeCardLines)(tenantId, describeDailyCap()).catch((err: any) => { console.warn(`[card-lines] tenant=${tenantId} failed: ${err?.message ?? err}`); return null; });
    if (r && (r.made || r.capped)) console.log(`[card-lines] tenant=${tenantId} made=${r.made} of=${r.candidates}${r.capped ? " capped" : ""}`);
  }
}

let describeStarted = false;
export async function startVisualDescribeScheduler(): Promise<void> {
  if (describeStarted || !visualDescribeOn()) return;
  describeStarted = true;
  const { Queue } = await import("bullmq");
  const { createWorker } = await import("@chatcenter/shared");
  const queue = new Queue(DESCRIBE_QUEUE, { connection: { url: process.env.REDIS_URL || "redis://localhost:6379" } });
  await queue
    .add("describe-tick", { type: "describe_tick" }, { repeat: { pattern: DESCRIBE_CRON }, jobId: "visual-describe-tick", removeOnComplete: { count: 10 }, removeOnFail: { count: 20 } })
    .catch((err) => console.error("[visual-describe] failed to schedule tick:", err?.message));
  // Spans tenants (createWorker gives cross-tenant access); one tick at a time.
  createWorker(DESCRIBE_QUEUE, async () => { await runDescribeTick(); }, 1);
  console.log(`[visual-describe] scheduler started (cron="${DESCRIBE_CRON}")`);
}
