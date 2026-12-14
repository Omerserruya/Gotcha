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
import { columnReady } from "./product-index.service";
import { liveModelOr } from "@chatcenter/shared/src/lib/platform-models";

export const VISUAL_AI_TYPE = "visual_match";
export const MAX_CANDIDATES = 10;
/** How many of the shortlist come from the description's meaning rather than its words. */
export const MEANING_SLOTS = 3;
const MEANING_MS = 2000;
/**
 * A second way into the shortlist (Omer 12-14, consistency set: the right product was not among the photos compared when
 * the description named it with another word, "turtleneck top" for a store's "sweatshirt"). The description is searched
 * in the store's own index (keyword and meaning, as the product search does), and its best hits take the last places of
 * the shortlist. Bounded; a failure leaves the word ranking as it was.
 */
export async function withMeaning(tenantId: string, rows: any[], cands: Candidate[], desc: VisualDesc | null, deps: VisualDeps, max = MAX_CANDIDATES): Promise<Candidate[]> {
  if (!desc || (!deps.meaning && deps.db)) return cands;
  const storeKey = String(rows[0]?.storeKey ?? "");
  if (!storeKey) return cands;
  const search = deps.meaning ?? (async (t: string, k: string, q: string) => {
    const { hybridProductSearch } = await import("./product-index.service");
    return ((await hybridProductSearch({ tenantId: t, storeKey: k, query: q, keywordIds: [], limit: 6 })) ?? []).map((x: any) => String(x.productId));
  });
  const ids = await Promise.race([search(tenantId, storeKey, descText(desc)).catch(() => [] as string[]), new Promise<string[]>((r) => setTimeout(() => r([]), MEANING_MS))]);
  const byId = new Map(rows.map((p: any) => [String(p.productId), p]));
  const have = new Set(cands.map((c) => c.productId));
  const extra: Candidate[] = [];
  for (const id of ids) {
    if (extra.length >= MEANING_SLOTS) break;
    const p = byId.get(id);
    if (!p || have.has(id) || !p.imageUrl) continue;
    extra.push({ productId: p.productId, storeKey: p.storeKey, title: p.title, imageUrl: p.imageUrl, permalink: p.permalink ?? null, score: 0 });
  }
  if (!extra.length) return cands;
  // The places come from the lowest-scored candidates; on a tie another colour of a shortlisted model stays (a lone product that
  // ties the top score is never the one given up: gal-1497 lost its place to the siblings of weaker models, 12-14).
  const sibling = (i: number) => !!cands[i].family && cands.some((x, j) => j !== i && x.family === cands[i].family);
  const free = Math.max(0, cands.length + extra.length - max);
  const drop = new Set(cands.map((_, i) => i).sort((a, b) => cands[a].score - cands[b].score || Number(sibling(a)) - Number(sibling(b)) || b - a).slice(0, free));
  const keep = cands.filter((_, i) => !drop.has(i));
  return [...keep, ...extra];
}

/** One fixed seed for every photo-match call: the same picture should get the same answer (Omer 12-14: consistent). */
export const VISUAL_SEED = 1214;
export const MATCH_CACHE_S = 7 * 24 * 60 * 60;
export const IMAGE_FETCH_MS = 6000;

export function visualModel(env: NodeJS.ProcessEnv = process.env): string {
  // The configured vision model (Omer: gpt-6-luna), never a retired id (gpt-5-mini/nano 404 since 2026-12-13).
  return liveModelOr(String(env.VISUAL_MATCH_MODEL ?? "").trim() || getDefaultModel());
}
export function describeDailyCap(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.VISUAL_DESCRIBE_DAILY_CAP ?? 500);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 500;
}

export interface VisualDesc { type: string; colours: string[]; cut: string; material: string; details: string[]; textOnItem: string }
export interface Candidate { productId: string; storeKey: string; title: string; imageUrl: string | null; permalink: string | null; score: number; family?: string }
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
  /**
   * An outfit or a set whose customer named no one item (Omer 12-14): every store item found in it, each with its own
   * match. Present only when two or more were found; the result is then "medium" and products holds each item's first.
   */
  look?: LookItem[];
  /** How many items the describe step saw in the customer's picture (1 when it saw one, or for an older result). */
  items?: number;
}
/** One item of a look: what it is (from the description) and its own match. */
export interface LookItem { item: string; confidence: "high" | "medium"; products: Candidate[]; reason: string }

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
  /** Whether product_index.image_urls exists, when a test gives its own db. */
  galleryReady?: boolean;
  /** A video's analysis (video-analysis.service, P3); a seam for tests. */
  analyzeVideo?: (tenantId: string, video: { url?: string; cacheKey?: string }, context: { caption?: string | null }) => Promise<{ status: string; match?: MatchResult | null }>;
  /** The store index's meaning search for the description (product-index hybridProductSearch); a seam for tests. */
  meaning?: (tenantId: string, storeKey: string, query: string) => Promise<string[]>;
  /** The hourly job's card lines (card-button-line.service); a seam for tests. */
  precomputeLines?: (tenantId: string, cap: number) => Promise<{ candidates: number; made: number; capped: boolean }>;
}

const defaultModelCall: ModelCall = async ({ tenantId, model, messages, maxTokens }) => {
  const r = await generateResponse({ tenantId, model, temperature: 0, seed: VISUAL_SEED, maxTokens, responseFormat: { type: "json_object" }, metadata: { type: VISUAL_AI_TYPE }, messages } as any);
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

// Store photos read in the last hour, by URL (a changed photo gets a new URL): at most 300, the oldest dropped first.
const PHOTO_TTL_MS = 60 * 60_000;
const PHOTO_MAX = 300;
const photoCache = new Map<string, { at: number; buf: Buffer }>();
/** A store photo's bytes, from memory when fresh. A test's own fetcher is never cached. */
export async function storePhoto(url: string, fetchImage: (u: string) => Promise<Buffer | null>, testFetch = false): Promise<Buffer | null> {
  if (testFetch) return fetchImage(url).catch(() => null);
  const hit = photoCache.get(url);
  if (hit && Date.now() - hit.at < PHOTO_TTL_MS) return hit.buf;
  const buf = await fetchImage(url).catch(() => null);
  if (buf) {
    if (photoCache.size >= PHOTO_MAX) photoCache.delete(photoCache.keys().next().value as string);
    photoCache.set(url, { at: Date.now(), buf });
  }
  return buf;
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
  "The main item is the largest, most central, in-focus one (in a worn outfit, the outer or most visible garment). Describe only that item; ignore text, stickers, frames and a phone held in a mirror.",
  '{ "type": string, "colours": [string], "cut": string, "material": string, "details": [string], "textOnItem": string }',
  "- type: what the item is, in 1 to 3 words (dress, sneakers, mixer cover, ring).",
  "- colours: its main colours, most visible first, at most 3.",
  "- cut: shape or cut (midi, oversized, high top, round); empty when not applicable.",
  "- material: what it looks made of (cotton, leather, denim, silicone); empty when unsure.",
  "- details: up to 6 visible details that tell it apart (buttons, a logo, stripes, a print, a handle, printed numbers).",
  "- textOnItem: any text printed on the item or its tag; empty when none.",
  "Words in English, plus the Hebrew word in brackets for type and colours, e.g. \"dress (שמלה)\". Describe only what is visible; never guess a brand. When there is no item for sale in the picture, type is \"none\".",
].join("\n");

/**
 * The store's own photo of a product: something is for sale, so "none" is never the answer (2026-12-14: the courses of a
 * books store had a screenshot for a photo, were described "none" and could never be offered).
 */
const CATALOGUE_PROMPT = [
  "This is the store's own photo of one of its products, so there IS an item for sale: never answer type \"none\".",
  "When the photo is not of a physical item (a screenshot, a cover, a logo, a poster, a digital product), describe what it shows: type is what it is (\"course screenshot\", \"book cover\", \"gift card\"), and textOnItem holds its main visible words.",
].join("\n");

/** A store product shown in several photos (its gallery): one item, every side merged (A2, 2026-12-14). */
const DESCRIBE_VIEWS_PROMPT = (n: number) => [
  `Images 1 to ${n} show ONE item for sale from different sides or closer (the front, the back, a detail). Describe that item once,`,
  "merging what every image shows: a detail seen only on the back or the side is part of the item; name where it is (\"lace-up back\",",
  "\"zip at the side\"). The first image is the main photo: its colours are the item's. If another image shows a different colour of",
  "the item, ignore that image's colour.",
].join("\n");
/** At most this many gallery photos go with the main one. */
export const DESCRIBE_EXTRA_VIEWS = 2;

function cleanDesc(raw: any): VisualDesc | null {
  if (!raw || typeof raw !== "object") return null;
  const str = (v: unknown, n = 80) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, n) : "");
  const arr = (v: unknown, k: number) => (Array.isArray(v) ? v.map((x) => str(x, 60)).filter(Boolean).slice(0, k) : []);
  const d: VisualDesc = { type: str(raw.type, 60), colours: arr(raw.colours ?? raw.colors, 3), cut: str(raw.cut), material: str(raw.material), details: arr(raw.details, 8), textOnItem: str(raw.textOnItem, 120) };
  return d.type ? d : null;
}

/** The description as plain words for matching (lowercase, both scripts). */
export function descText(d: VisualDesc): string {
  return [d.type, ...d.colours, d.cut, d.material, ...d.details, d.textOnItem].join(" ").toLowerCase().replace(/[()"'.,:;!?\/\\[\]{}]/g, " ").replace(/\s+/g, " ").trim();
}

const STOP = new Set(["the", "a", "an", "and", "or", "of", "with", "in", "on", "for", "to", "is", "none", "item", "של", "עם", "את", "זה", "זו", "יש", "לכם", "גם", "או", "על", "the", "this", "do", "you", "have", "it"]);
export function words(text: string): string[] {
  // A geresh or an apostrophe is part of the word (ג'קט, בז'): dropped, not split on, so ג'קט, ג׳קט and גקט are one word.
  return String(text ?? "").toLowerCase().replace(/['\u05F3\u2019`]/g, "").split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 2 && !STOP.has(w));
}

// ── Kinds of item, said loosely (A2, 2026-12-14) ─────────────────────────────
// A customer's word for a kind of item covers its near kinds: in Hebrew ג'קט or ז'קט is said of a blazer too. Used only to
// rank which product photos the model compares; the model decides.
const KINDS: string[][] = [
  ["jacket", "jackets", "blazer", "blazers", "coat", "coats", "גקט", "גקטים", "זקט", "זקטים", "בלייזר", "בלייזרים", "מעיל", "מעילים"],
  ["pants", "trousers", "jeans", "slacks", "מכנסיים", "מכנסי", "מכנס", "גינס"],
  ["sweater", "jumper", "knit", "cardigan", "pullover", "סוודר", "סוודרים", "סריג", "סריגים", "קרדיגן"],
  ["shirt", "top", "blouse", "tee", "חולצה", "חולצת", "חולצות", "טופ", "גופייה", "גופיית", "גופיות"],
  ["dress", "dresses", "שמלה", "שמלת", "שמלות"],
  ["skirt", "skirts", "חצאית", "חצאיות"],
  ["bag", "bags", "handbag", "tote", "purse", "תיק", "תיקים"],
  ["shoes", "sneakers", "boots", "sandals", "נעליים", "נעלי", "סניקרס", "מגפיים"],
];
const KIND_OF = new Map<string, string[]>();
for (const k of KINDS) for (const w of k) KIND_OF.set(w, k);
/** The words with their near kinds added. */
export function withKinds(ws: Iterable<string>): Set<string> {
  const out = new Set<string>();
  for (const w of ws) { out.add(w); for (const k of KIND_OF.get(w) ?? []) out.add(k); }
  return out;
}

// ── One model in several colours (A2, 2026-12-14) ─────────────────────────────
// Stores often list each colour of a design as its own product ("בלייזר סלינה בז'", "... שחור", "... חום"), and each colour's
// photo may show another side: the lace-up back was described only on the black one. A product's model is its title
// without colour words (its own colours, its colour attribute, and common colour words).
const COLOUR_WORDS = new Set(words(
  "black white ivory cream beige brown grey gray navy blue green olive khaki red burgundy wine pink purple lilac yellow orange gold silver " +
  "camel tan taupe ecru nude mint sage stone sand dark light off " +
  "שחור שחורה שחורים שחורות לבן לבנה לבנים שמנת בז שנהב חום חומה חומים כהה בהיר בהירה אפור אפורה כחול כחולה נייבי ירוק ירוקה זית " +
  "חאקי אדום אדומה בורדו ורוד ורודה סגול סגולה לילך צהוב צהובה כתום כתומה זהב זהוב כסף כסוף קאמל ניוד תכלת מנטה אבן חול אוף וייט",
));
/** The colours a product names for itself: its photo's description and a "Color:" or "צבע:" attribute in its text. */
export function ownColourWords(row: { visualDesc?: any; docText?: string | null }): string[] {
  const out: string[] = [];
  if (Array.isArray(row.visualDesc?.colours)) out.push(...words(row.visualDesc.colours.join(" ")));
  out.push(...attributeColourWords(row.docText));
  return out;
}
/** The colour a store names in a variant attribute (Woo pa_color "Color: ...", Shopify option "Color: ...", "צבע: ..."). */
export function attributeColourWords(docText: string | null | undefined): string[] {
  const out: string[] = [];
  for (const m of String(docText ?? "").matchAll(/(?:colou?rs?|צבע(?:ים)?|גוונים|גוון)\s*:\s*([^;|\n]+)/gi)) out.push(...words(m[1]));
  return out;
}
/** The model a product belongs to: its title without colour words; "" when fewer than two words are left. */
export function familyKey(title: string, ownColours: string[] = []): string {
  const own = new Set(ownColours);
  const left = words(title).filter((w) => !COLOUR_WORDS.has(w) && !own.has(w));
  return left.length >= 2 ? left.join(" ") : "";
}
/** Models with more than one product: model -> product ids. */
export function families(rows: Array<{ productId: string; title: string; visualDesc?: any; docText?: string | null }>, variants: Set<string> = catalogueVariants(rows)): Map<string, string[]> {
  const all = new Map<string, string[]>();
  for (const r of rows) {
    const k = familyKey(r.title, [...ownColourWords(r), ...variants]);
    if (!k) continue;
    const list = all.get(k) ?? [];
    list.push(r.productId);
    all.set(k, list);
  }
  for (const [k, ids] of all) if (ids.length < 2) all.delete(k);
  return all;
}

/** Describe one picture. */
export async function describeImage(tenantId: string, part: NonNullable<ReturnType<typeof imagePart>>, deps: VisualDeps, usage: Usage, views: Array<NonNullable<ReturnType<typeof imagePart>>> = [], opts: { catalogue?: boolean } = {}): Promise<VisualDesc | null> {
  const call = deps.model ?? defaultModelCall;
  const t0 = Date.now();
  const prompt = opts.catalogue ? `${DESCRIBE_PROMPT}\n${CATALOGUE_PROMPT}` : DESCRIBE_PROMPT;
  const content: any[] = views.length
    ? [{ type: "text", text: `${prompt}\n${DESCRIBE_VIEWS_PROMPT(views.length + 1)}` }, { type: "text", text: "Image 1 (the main photo):" }, part,
      ...views.flatMap((v, i) => [{ type: "text", text: `Image ${i + 2}:` }, v])]
    : [{ type: "text", text: prompt }, part];
  const r = await call({ tenantId, model: deps.modelName ?? visualModel(), maxTokens: 400, messages: [{ role: "user", content }] });
  usage.calls++; usage.inputTokens += r.inputTokens; usage.outputTokens += r.outputTokens; usage.ms += Date.now() - t0;
  try { return cleanDesc(JSON.parse(r.content)); } catch { return null; }
}

/** At most this many items of one picture are matched (each costs a shortlist and two opinions, in parallel). */
export const LOOK_MAX = 3;
const LOOK_PROMPT = [
  "You describe the items for sale in a customer's picture, for matching them to a store's products. Answer ONLY with JSON:",
  '{ "items": [{ "type": string, "colours": [string], "cut": string, "material": string, "details": [string], "textOnItem": string }], "named": number or null }',
  "- items: every distinct item a store could sell that is clearly visible (each garment of a worn outfit, shoes, a bag, jewellery, a product), the most visible first, at most 4. Ignore text, stickers, frames, the background, and a phone held in a mirror. A picture of one item has one.",
  "- Besides the first item, list only items that are a clear, substantial part of the picture: never a small, blurred, cut-off or mostly hidden one. A picture that shows one product (a product shot, one garment in focus) has one item, even when other clothes are visible.",
  "- For each item: type is what it is in 1 to 3 words (dress, sneakers, mixer cover, ring); colours its main colours, most visible first, at most 3; cut its shape or cut (midi, oversized, high top), empty when not applicable; material what it looks made of, empty when unsure; details up to 6 visible details that tell it apart (buttons, a logo, stripes, a print, a handle, printed numbers); textOnItem any text printed on it or its tag, empty when none.",
  "- named: when the customer's words or the caption name one of the items (a kind of item such as \"the shirt\", \"החולצה\", \"המעיל\", \"המכנס\", or a product name), its number in items counting from 1; otherwise null. A general question (\"do you have this?\", \"יש לכם את זה?\") names none.",
  "Words in English, plus the Hebrew word in brackets for type and colours, e.g. \"dress (שמלה)\". Describe only what is visible; never guess a brand. When there is no item for sale in the picture, items is empty.",
].join("\n");

/** What a customer's picture shows: its items, and the one their words name (null when none is named). */
export interface LookDesc { items: VisualDesc[]; named: number | null }
export function cleanLook(raw: any): LookDesc | null {
  if (!raw || typeof raw !== "object") return null;
  // A single item's shape (an older answer) is one item.
  const list: any[] = Array.isArray(raw.items) ? raw.items : raw.type ? [raw] : [];
  const items = list.map(cleanDesc).filter((d): d is VisualDesc => !!d && !/^none\b/i.test(d.type)).slice(0, 4);
  const n = Number(raw.named);
  const named = Number.isInteger(n) && n >= 1 && n <= items.length ? n - 1 : null;
  return { items, named };
}

/** Describe a customer's picture: every item in it, with the customer's words for the one they mean. */
export async function describeLook(tenantId: string, part: NonNullable<ReturnType<typeof imagePart>>, deps: VisualDeps, usage: Usage, context: { caption?: string | null; text?: string | null } = {}): Promise<LookDesc | null> {
  const call = deps.model ?? defaultModelCall;
  const t0 = Date.now();
  const said = [
    ...(context.text ? [`The customer wrote: "${String(context.text).replace(/\s+/g, " ").slice(0, 300)}"`] : []),
    ...(context.caption ? [`The post or story's caption: "${String(context.caption).replace(/\s+/g, " ").slice(0, 300)}"`] : []),
  ];
  const r = await call({ tenantId, model: deps.modelName ?? visualModel(), maxTokens: 900, messages: [{ role: "user", content: [{ type: "text", text: [LOOK_PROMPT, ...said].join("\n") }, part] }] });
  usage.calls++; usage.inputTokens += r.inputTokens; usage.outputTokens += r.outputTokens; usage.ms += Date.now() - t0;
  try { return cleanLook(JSON.parse(r.content)); } catch { return null; }
}

/** An item named for the compare step: its kind and colours, in the description's own words. */
export function itemLine(d: VisualDesc): string {
  return [d.type, d.colours.length ? `(${d.colours.join(", ")})` : "", d.details.length ? `with ${d.details.slice(0, 3).join(", ")}` : ""].filter(Boolean).join(" ").replace(/\s+/g, " ").slice(0, 200);
}

/** Which image was described: its URL (Shopify and Woo give a changed image a new URL), so nothing is fetched to check. */
export const imageHash = (url: string) => crypto.createHash("sha256").update(url).digest("hex").slice(0, 32);
/** The photos a product is described from: the main one, then its gallery's first few. */
export function describeViews(imageUrl: string, gallery: unknown): string[] {
  const g = Array.isArray(gallery) ? gallery.filter((u): u is string => typeof u === "string" && /^https:\/\//i.test(u) && u !== imageUrl) : [];
  return [imageUrl, ...g.slice(0, DESCRIBE_EXTRA_VIEWS)];
}
/** Which photos were described: the main image's hash alone when it is the only one (descriptions made before the gallery stay). */
export const viewsHash = (urls: string[]) => (urls.length <= 1 ? imageHash(urls[0] ?? "") : imageHash(urls.join("\n")));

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
  const gallery = deps.db ? deps.galleryReady === true : await columnReady("image_urls").catch(() => false);
  const rows: any[] = await db.productIndex.findMany({
    where: { tenantId, imageUrl: { not: null } },
    select: { id: true, imageUrl: true, visualImageHash: true, visualDesc: true, ...(gallery ? { imageUrls: true } : {}) },
    orderBy: { updatedAt: "desc" },
    take: 2000,
  });
  const fetchImage = deps.fetchImage ?? defaultFetchImage;
  let described = 0, failed = 0, spent = 0;
  for (const row of rows) {
    if (spent >= budget) break;
    const url = String(row.imageUrl);
    const urls = describeViews(url, row.imageUrls);
    const hash = viewsHash(urls);
    // A product once described "none" is described again, once, with the catalogue prompt; a second "none" is kept.
    const wasNone = /^none\b/i.test(String(row.visualDesc?.type ?? ""));
    if ((row.visualImageHash === hash && !wasNone) || row.visualImageHash === `${hash}:none`) continue;
    const buf = await fetchImage(url).catch(() => null);
    const part = imagePart(buf, "auto");
    if (!part) { failed++; continue; }
    // The other sides at low detail (a few hundred tokens each); an unreadable one is left out.
    const views: Array<NonNullable<ReturnType<typeof imagePart>>> = [];
    for (const u of urls.slice(1)) { const v = imagePart(await fetchImage(u).catch(() => null), "low"); if (v) views.push(v); }
    spent++;
    const d = await describeImage(tenantId, part, deps, usage, views, { catalogue: true }).catch(() => null);
    if (!d) { failed++; continue; }
    const none = /^none\b/i.test(d.type);
    await db.productIndex.update({ where: { id: row.id }, data: { visualDesc: d as any, visualText: none ? "" : descText(d), visualImageHash: none ? `${hash}:none` : hash, visualModel: deps.modelName ?? visualModel(), visualAt: new Date((deps.now ?? Date.now)()) } });
    described++;
  }
  if (spent) await r.set(key, String(used + spent), "EX", 36 * 60 * 60).catch(() => undefined);
  return { described, failed, capped: spent >= budget && rows.length > described + failed, usage };
}

// ── The store's own words for kinds and variants (2026-12-14) ─────────────────
// The lists above know clothes in Hebrew and English. A store selling books, cosmetics or furniture names its kinds and
// variants in its own words, so they are read from its catalogue: what each product's photo was described as (its type,
// with the store-language word in brackets: "blazer (בלייזר)"), its title and its categories. The fixed lists are used
// only when the catalogue says too little (nothing described yet).
const HEBREW = /^[\u0590-\u05FF]+$/;
const FINAL: Record<string, string> = { "ך": "כ", "ם": "מ", "ן": "נ", "ף": "פ", "ץ": "צ" };
/** A Hebrew plural and its singular count as one word (גקטים, גקט; טייצים, טייץ): final letters written plain. */
export function stem(w: string): string {
  if (!HEBREW.test(w)) return w;
  const base = w.length >= 5 && /(ים|ות)$/.test(w) ? w.slice(0, -2) : w;
  return base.replace(/[ךםןףץ]/g, (c) => FINAL[c]);
}
/** A word, and for a Hebrew word with a "the" or "and" prefix (הגקט, וגקטים) the word without it. */
function forms(w: string): string[] {
  const out = [stem(w)];
  if (HEBREW.test(w) && w.length >= 4 && /^[הו]/.test(w)) out.push(stem(w.slice(1)));
  return out;
}
/** A product's kind from its photo: the head of the described type ("clutch bag (תיק קלאץ׳)" -> bag). */
export function typeHead(type: unknown): string {
  const latin = words(String(type ?? "").split("(")[0]);
  return latin.length ? latin[latin.length - 1] : "";
}
type VocabRow = { productId: string; title: string; categories?: string[] | null; docText?: string | null; visualDesc?: any };
/** Words that are the only difference between two titles (בז / שחור), never a number (a model number is another product). */
export function catalogueVariants(rows: VocabRow[]): Set<string> {
  const out = new Set<string>();
  for (const r of rows) for (const w of ownColourWords(r)) out.add(w);
  const byRest = new Map<string, Set<string>>();
  for (const r of rows) {
    const ws = words(r.title);
    if (ws.length < 3) continue;
    ws.forEach((w, i) => {
      if (/\d/.test(w)) return;
      const rest = [...ws.slice(0, i), "*", ...ws.slice(i + 1)].join(" ");
      const set = byRest.get(rest) ?? new Set<string>();
      set.add(w);
      byRest.set(rest, set);
    });
  }
  // Only where the rest still names a model (two words or more that are not colours): "ג'קט ראלן *" gives its colours,
  // but "ג'קט * שחור" would give the model names (ראלן, סלינה) and no model would group (Omer's photo 12-14: the beige
  // Ralen jacket never reached the comparison while its brown sibling did).
  for (const [rest, set] of byRest) {
    if (set.size < 2) continue;
    if (rest.split(" ").filter((w) => w !== "*" && !COLOUR_WORDS.has(w)).length < 2) continue;
    for (const w of set) out.add(w);
  }
  return out;
}
export interface Vocabulary { expand: (ws: Iterable<string>) => Set<string>; kindWords: number; fromCatalogue: boolean }
/**
 * Which words name a kind of item in this catalogue, and which kinds go together. A word is a kind word when the
 * products carrying it (in their title, categories or described type) are of at most three kinds and it appears in
 * more than one model; a collection name ("Lisse" on leggings, tops and bras) or a category like "new in" is not.
 * Kind words that share a kind expand to each other, so a customer's "ג'קט" reaches the store's blazers when the
 * store files blazers under jackets.
 */
export function catalogueVocabulary(rows: VocabRow[], variants: Set<string> = catalogueVariants(rows)): Vocabulary {
  const heads = new Map<string, Map<string, number>>();
  const models = new Map<string, Set<string>>();
  const modelOf = new Map<string, string>();
  for (const [k, ids] of families(rows as any, variants)) for (const id of ids) modelOf.set(id, k);
  const typeWordsOf = new Set<string>();
  for (const r of rows) {
    const head = typeHead(r.visualDesc?.type);
    if (!head) continue;
    const own = new Set<string>();
    for (const w of words(String(r.visualDesc?.type ?? ""))) for (const f of forms(w)) { own.add(f); typeWordsOf.add(f); }
    for (const w of words(r.title)) for (const f of forms(w)) own.add(f);
    for (const c of r.categories ?? []) for (const w of words(c)) for (const f of forms(w)) own.add(f);
    for (const w of own) {
      if (variants.has(w) || /\d/.test(w)) continue;
      const m = heads.get(w) ?? new Map<string, number>();
      m.set(head, (m.get(head) ?? 0) + 1);
      heads.set(w, m);
      const ms = models.get(w) ?? new Set<string>();
      ms.add(modelOf.get(r.productId) ?? r.productId);
      models.set(w, ms);
    }
  }
  const kindsOf = new Map<string, Set<string>>();
  for (const [w, m] of heads) {
    const total = [...m.values()].reduce((a, b) => a + b, 0);
    const top = [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3);
    const covered = top.reduce((a, [, n]) => a + n, 0);
    // The described type's own words always name its kind (a store with one bag still calls it a bag).
    // A collection name has about one product of each kind; a kind word many of few kinds.
    if (!typeWordsOf.has(w) && (m.size > 3 || total / m.size < 1.5 || covered < 0.8 * total || (models.get(w)?.size ?? 0) < 2)) continue;
    // A kind word's kinds: those carrying at least a quarter of its products.
    kindsOf.set(w, new Set(top.filter(([, n]) => n >= 0.25 * total).map(([h]) => h)));
  }
  const wordsOfKind = new Map<string, Set<string>>();
  for (const [w, ks] of kindsOf) for (const k of ks) { const set = wordsOfKind.get(k) ?? new Set<string>(); set.add(w); wordsOfKind.set(k, set); }
  const fromCatalogue = kindsOf.size >= 3;
  const expand = (ws: Iterable<string>): Set<string> => {
    if (!fromCatalogue) return withKinds(ws);
    const out = new Set<string>();
    for (const w of ws) {
      out.add(w);
      for (const f of forms(w)) {
        if (!kindsOf.has(f)) continue;
        out.add(f);
        for (const k of kindsOf.get(f) ?? []) for (const x of wordsOfKind.get(k) ?? []) out.add(x);
      }
    }
    return out;
  };
  return { expand, kindWords: kindsOf.size, fromCatalogue };
}

/** The products most like the description and the words around the picture (caption, the customer's text). */
export function rankCandidates(rows: Array<{ productId: string; storeKey: string; title: string; categories?: string[] | null; docText?: string | null; visualText?: string | null; visualDesc?: any; imageUrl?: string | null; permalink?: string | null }>, desc: VisualDesc | null, context: string, max = MAX_CANDIDATES): Candidate[] {
  const seen = new Set(desc ? words(descText(desc)) : []);
  const variants = catalogueVariants(rows);
  // Colour words are language, not a kind of store: the common ones always count, with the catalogue's own variants.
  const isVariant = (w: string) => variants.has(w) || COLOUR_WORDS.has(w);
  const vocab = catalogueVocabulary(rows, variants);
  const typeWords = vocab.expand(desc ? words(desc.type) : []);
  const ctx = vocab.expand(words(context));
  // A model's details are every colour's: what one colour's photo shows (a lace-up back) counts for its siblings too.
  const fam = families(rows, variants);
  const familyOf = new Map<string, string>();
  for (const [k, ids] of fam) for (const id of ids) familyOf.set(id, k);
  const byId = new Map(rows.map((p) => [p.productId, p]));
  const modelText = new Map<string, Set<string>>();
  for (const [k, ids] of fam) {
    const all = new Set<string>();
    for (const id of ids) for (const w of words(byId.get(id)?.visualText ?? "")) if (!isVariant(w)) all.add(w);
    modelText.set(k, all);
  }
  const scored = rows.map((p) => {
    const title = new Set(words(p.title).flatMap((w) => [w, ...forms(w)]));
    const body = new Set(words(`${p.docText ?? ""} ${p.visualText ?? ""}`));
    const family = familyOf.get(p.productId);
    const shared = family ? modelText.get(family)! : null;
    let score = 0;
    for (const w of seen) { if (body.has(w) || title.has(w) || shared?.has(w)) score += 1; }
    const ownType = new Set(words(p.visualText ?? "").slice(0, 4).flatMap((w) => [w, ...forms(w)]));
    for (const w of typeWords) { if (title.has(w) || ownType.has(w)) score += 3; }
    for (const w of ctx) { if (title.has(w)) score += 3; }
    return { productId: p.productId, storeKey: p.storeKey, title: p.title, imageUrl: p.imageUrl ?? null, permalink: p.permalink ?? null, score, ...(family ? { family } : {}) };
  });
  const ranked = scored.filter((c) => c.score > 0 && c.imageUrl).sort((a, b) => b.score - a.score);
  // A shortlisted model's other colours come right after it, in place of weaker candidates (never more than max in
  // all: every photo more makes the comparison slower, and a live turn waits for it), so the model sees every side
  // the store photographed.
  const out: Candidate[] = [];
  const have = new Set<string>();
  for (const c of ranked) {
    if (out.length >= max) break;
    if (have.has(c.productId)) continue;
    out.push(c); have.add(c.productId);
    for (const id of c.family ? fam.get(c.family) ?? [] : []) {
      if (out.length >= max) break;
      if (have.has(id)) continue;
      const s = scored.find((x) => x.productId === id);
      if (s?.imageUrl) { out.push(s); have.add(id); }
    }
  }
  // Siblings never push out a product that is in the top by its own score: it takes the place of the lowest-scored
  // entry that is not (12-14, gal-1497: a lone top-scoring sweater behind four colours of two weaker models).
  const top = ranked.slice(0, max);
  const topIds = new Set(top.map((c) => c.productId));
  for (const c of top) {
    if (have.has(c.productId)) continue;
    let worst = -1;
    out.forEach((x, i) => { if (!topIds.has(x.productId) && (worst < 0 || x.score <= out[worst].score)) worst = i; });
    if (worst < 0) break;
    have.delete(out[worst].productId);
    out.splice(worst, 1);
    out.push(c); have.add(c.productId);
  }
  return out;
}

/**
 * The model's pick in the colour the customer's picture shows: when the pick's colours disagree with the picture and
 * another colour of the same model agrees, that one (a family-level match beats a different model in the right colour).
 */
export function inColourSeen<C extends { productId: string; family?: string }>(pick: C, desc: VisualDesc | null, colours: Map<string, string[] | undefined>, siblings: (family: string) => C[]): C {
  if (!pick.family || !desc?.colours?.length) return pick;
  if (coloursAgree(desc, colours.get(pick.productId)) && colourFamilies(colours.get(pick.productId) ?? []).size) return pick;
  // The sibling in the picture's MAIN colour first (its colours are listed most visible first): a beige jacket with a
  // black collar is the beige one, not the black one (Omer's Ralen photo 12-14).
  const rank = (s: C): number => {
    const own = colourFamilies(colours.get(s.productId) ?? []);
    if (!own.size) return Infinity;
    const i = desc.colours.findIndex((c) => [...colourFamilies([c])].some((f) => [...own].some((g) => near(f, g))));
    return i < 0 ? Infinity : i;
  };
  const other = siblings(pick.family).filter((s) => s.productId !== pick.productId).map((s) => ({ s, r: rank(s) })).filter((x) => x.r < Infinity).sort((a, b) => a.r - b.r)[0]?.s;
  return other ?? pick;
}

/**
 * The details that tell this store's products apart, as its own descriptions name them: the shortlist's most common
 * detail words (neckline and straps for clothes, a volume letter for books). Examples for the model, never a rule.
 */
export function detailExamples(rows: Array<{ visualDesc?: any }>, max = 6): string[] {
  const count = new Map<string, number>();
  for (const r of rows) for (const d of Array.isArray(r.visualDesc?.details) ? r.visualDesc.details : []) {
    const k = String(d).toLowerCase().replace(/\s*\(.*?\)\s*/g, " ").trim();
    if (k && k.length <= 40) count.set(k, (count.get(k) ?? 0) + 1);
  }
  return [...count.entries()].sort((a, b) => b[1] - a[1]).slice(0, max).map(([k]) => k);
}

const COMPARE_PROMPT = (n: number, words: { caption?: string | null; text?: string | null } = {}, examples: string[] = [], item?: string) => [
  `You match a customer's picture to a store's products. Image Q is the customer's picture. Images C1 to C${n} are product photos from the store, each with its title.`,
  ...(words.text ? [`The customer wrote: "${String(words.text).replace(/\s+/g, " ").slice(0, 300)}"`] : []),
  ...(words.caption ? [`The post or story's caption: "${String(words.caption).replace(/\s+/g, " ").slice(0, 300)}"`] : []),
  "Answer ONLY with JSON: { \"pick\": \"C<n>\" or null, \"confidence\": \"high\" | \"medium\" | \"none\", \"alternatives\": [\"C<n>\"], \"reason\": string }",
  "- Ignore what was added on top of the picture: text, stickers, frames, a blurred background, a screenshot's bars.",
  item
    // One item of several in the picture (Omer 12-14: an outfit is matched item by item).
    ? `- The picture shows several items. Match ONLY this one: ${item}. The other items in the picture are not it and are never alternatives.`
    : "- A picture may show several items together (an outfit, a set, a shelf). When the customer's words or the caption name the item (a kind of item, a product name), match that item. Otherwise match ONLY the main item: the largest, most central, in-focus one (in a worn outfit, the outer or most visible garment). Never pick a smaller or partly hidden item instead; other items are not alternatives.",
  "- high: the item is clearly the same product as one candidate: same type, same colour, AND the telling details (shape, parts, pattern, texture, printed words or numbers, logo) are visible in both and agree. Same type and colour alone is not enough: that is medium.",
  ...(examples.length ? [`  Details this store's descriptions use for these products, for example: ${examples.join(", ")}.`] : []),
  "- medium: it is very likely one of two or three candidates and you cannot tell which; pick the likeliest and list the others in alternatives.",
  "- none: none of the candidates is the same product. A similar style, a different colour, or the same kind of item from another brand is not the same product.",
  "- Candidates marked with the same model are ONE design in different colours. A store photo often shows one side only (the front or the back): a telling detail seen in any colour's photo belongs to the whole model. When the item matches a model's details, pick that model in the colour you see in Q, even when that colour's photo shows another side. That is a better answer than a different model in the right colour.",
  "- The customer's word for the kind of item is loose: they may name a near kind (the store's own name for it may differ).",
  "- When unsure between high and medium, say medium. When unsure between medium and none, say none.",
  "- reason: one short English sentence naming the detail you relied on.",
].join("\n");

const COLOUR_FAMILIES: Array<[string, RegExp]> = [
  ["black", /\b(black|charcoal|jet|onyx)\b/],
  ["grey", /\b(gr[ae]y|charcoal|heather|silver|ash|stone)\b/],
  ["white", /\b(white|ivory|cream|off-white|ecru)\b/],
  // Beige, tan, camel and sand are one colour, apart from brown (Supervisor 12-14: "beige" vs a store's "tan").
  ["beige", /\b(beige|tan|camel|sand|oat|oatmeal|nude|fawn|biscuit)\b/],
  ["brown", /\b(brown|taupe|mocha|chocolate|coffee|truffle|toffee|cognac)\b/],
  ["blue", /\b(blue|navy|denim|indigo|cobalt|azure|teal|turquoise|sky)\b/],
  ["green", /\b(green|olive|sage|mint|khaki|emerald|forest)\b/],
  ["red", /\b(red|burgundy|wine|maroon|chili|crimson|cherry)\b/],
  ["pink", /\b(pink|blush|rose|fuchsia|magenta|peach|coral)\b/],
  ["purple", /\b(purple|lilac|lavender|violet|plum|mauve)\b/],
  ["yellow", /\b(yellow|mustard|lemon|gold)\b/],
  ["orange", /\b(orange|rust|terracotta|peach|coral)\b/],
];
// The same families in Hebrew, by word (geresh dropped, as words() does), with their feminine and plural forms.
const HEBREW_COLOURS: Array<[string, string[]]> = [
  ["black", ["שחור", "שחורה", "שחורים", "שחורות"]],
  ["white", ["לבן", "לבנה", "לבנים", "לבנות", "שמנת", "שנהב", "אוףוייט"]],
  ["grey", ["אפור", "אפורה", "אפורים", "אפורות"]],
  ["beige", ["בז", "שזוף", "שזופה", "קאמל", "חול", "ניוד"]],
  ["brown", ["חום", "חומה", "חומים", "חומות"]],
  ["blue", ["כחול", "כחולה", "כחולים", "נייבי", "תכלת", "גינס"]],
  ["green", ["ירוק", "ירוקה", "ירוקים", "זית", "חאקי", "מנטה"]],
  ["red", ["אדום", "אדומה", "אדומים", "בורדו"]],
  ["pink", ["ורוד", "ורודה", "ורודים"]],
  ["purple", ["סגול", "סגולה", "לילך"]],
  ["yellow", ["צהוב", "צהובה", "חרדל"]],
  ["orange", ["כתום", "כתומה"]],
];
const HEBREW_COLOUR_OF = new Map<string, string>();
for (const [f, ws] of HEBREW_COLOURS) for (const w of ws) HEBREW_COLOUR_OF.set(w, f);
export function colourFamilies(colours: string[]): Set<string> {
  const out = new Set<string>();
  for (const c of colours) {
    const low = String(c).toLowerCase();
    let hit = false;
    for (const [f, re] of COLOUR_FAMILIES) if (re.test(low)) { out.add(f); hit = true; }
    // A Hebrew colour counts only when the English one did not name it ("beige (בז׳)" is beige once).
    if (!hit) for (const w of words(low)) { const f = HEBREW_COLOUR_OF.get(w); if (f) out.add(f); }
  }
  return out;
}
/**
 * A product's colours for the colour checks: the colour its own title names wins over its photo's description (the
 * store calls it "בז'" while the photo was described "tan"); the description when the title names none.
 */
export function productColours(p: { title?: string | null; visualDesc?: any; docText?: string | null }): string[] | undefined {
  // The store's colour attribute first (Woo pa_color, a Shopify option), then a colour word in the title, then the photo.
  const fromAttr = attributeColourWords(p.docText).filter((w) => HEBREW_COLOUR_OF.has(w) || COLOUR_FAMILIES.some(([, re]) => re.test(w)));
  if (fromAttr.length) return fromAttr;
  const fromTitle = words(String(p.title ?? "")).filter((w) => HEBREW_COLOUR_OF.has(w) || COLOUR_FAMILIES.some(([, re]) => re.test(w)));
  if (fromTitle.length) return fromTitle;
  return Array.isArray(p.visualDesc?.colours) ? p.visualDesc.colours : undefined;
}
/** Colours a photo or a store may call by the other's name: ivory or cream is often sold as "בז'". */
const NEAR: Array<[string, string]> = [["white", "beige"]];
function near(a: string, b: string): boolean {
  return a === b || NEAR.some(([x, y]) => (x === a && y === b) || (x === b && y === a));
}
/** A confident match needs a colour in common with the customer's picture (when both sides name one we know). */
export function coloursAgree(desc: VisualDesc | null, productColours: string[] | undefined): boolean {
  const a = colourFamilies(desc?.colours ?? []);
  const b = colourFamilies(productColours ?? []);
  if (!a.size || !b.size) return true;
  for (const f of a) for (const g of b) if (near(f, g)) return true;
  return false;
}

/**
 * The matches of a look's items as one result. One item found: its own result. Two or more: "medium" with a look, high
 * items first, each item's first product once (a product found for two items counts once).
 */
export function lookResult(parts: MatchResult[], usage: Usage): MatchResult {
  // The first part is the most visible item. Any other item counts only when it is sure (12-14, offline set: the sweatpants
  // of an outfit the store does not sell were a "possibly" for the store's cream pants on 3 not-sold photos, all runs).
  const found = parts.filter((x, i) => x.products.length && (x.confidence === "high" || (i === 0 && x.confidence === "medium")));
  const candidateIds = [...new Set(parts.flatMap((x) => x.candidateIds ?? []))];
  if (!found.length) return { ...parts[0], ...(parts[0].confidence === "none" ? {} : { confidence: "none" as const, products: [], reason: "look: only an unsure match of a lesser item" }), candidateIds, usage };
  if (found.length === 1) return { ...found[0], usage };
  const order = [...found.filter((x) => x.confidence === "high"), ...found.filter((x) => x.confidence !== "high")];
  const have = new Set<string>();
  const look: LookItem[] = [];
  for (const x of order) {
    const products = x.products.filter((p) => !have.has(p.productId));
    if (!products.length) continue;
    have.add(products[0].productId);
    look.push({ item: x.described?.type ?? "", confidence: x.confidence as "high" | "medium", products: products.slice(0, 3), reason: x.reason });
  }
  if (look.length === 1) return { ...order[0], usage };
  return {
    confidence: "medium", products: look.map((l) => l.products[0]), reason: `look: ${look.map((l) => `${l.item} ${l.confidence}`).join("; ")}`,
    described: found[0].described, candidates: parts.reduce((n, x) => n + x.candidates, 0), candidateIds, usage, look,
  };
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
  // The customer's words are part of the key (Backend-Team 12-14): a look matched for "do you have this?" is not the
  // answer when a later turn names one item of the same picture ("and the shoes?"). No words: the picture's own key.
  const said = String(context.text ?? "").replace(/\s+/g, " ").trim();
  const cacheKey = image.cacheKey ? `vis:match:${tenantId}:${image.cacheKey}${said ? `:w:${crypto.createHash("sha256").update(said).digest("hex").slice(0, 12)}` : ""}` : null;
  if (cacheKey) {
    const hit = await r.get(cacheKey).catch(() => null);
    if (hit) { try { return { ...JSON.parse(hit), cached: true }; } catch { /* recompute */ } }
    // The picture's match with no words (an IG item's, made when it was saved) still answers, when the picture showed one
    // item: with several, the answer can change with the item the words name (a look, or one item of several matched).
    if (said) {
      const base = await r.get(`vis:match:${tenantId}:${image.cacheKey}`).catch(() => null);
      if (base) { try { const b = JSON.parse(base); if (!b?.look?.length && (b?.items ?? 1) <= 1) return { ...b, cached: true }; } catch { /* recompute */ } }
    }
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
      select: { productId: true, storeKey: true, title: true, categories: true, docText: true, visualText: true, visualDesc: true, imageUrl: true, permalink: true },
      take: 5000,
    });
    if (!rows.length) return none("no_catalogue");
    const rowsColours = new Map<string, string[] | undefined>(rows.map((p) => [p.productId, productColours(p)]));
    // One item's shortlist and two opinions; item names it among several in the picture.
    const matchItem = async (desc: VisualDesc | null, item?: string): Promise<MatchResult> => {
      const cands = await withMeaning(tenantId, rows, rankCandidates(rows, desc, `${context.caption ?? ""} ${context.text ?? ""}`), desc, deps);
      if (!cands.length) return none("no_candidates", desc);
      const byPid = new Map(rows.map((p: any) => [p.productId, p]));
      const examples = detailExamples(cands.map((c) => byPid.get(c.productId) ?? {}));
      const parts: any[] = [{ type: "text", text: COMPARE_PROMPT(cands.length, context, examples, item) }, { type: "text", text: "Image Q (the customer's picture):" }, q];
      // The store's photos all at once, from memory when read in the last hour (2026-12-14, test org: one by one, 11 to
      // 14 of them made the match later than the turn waits, every time).
      const got = await Promise.all(cands.map((c) => storePhoto(String(c.imageUrl), fetchImage, !!deps.fetchImage)));
      const shown: Candidate[] = [];
      cands.forEach((c, i) => {
        const p = imagePart(got[i], "low");
        if (!p) return;
        shown.push(c);
        parts.push({ type: "text", text: `Image C${shown.length}: ${c.title.slice(0, 120)}` }, p);
      });
      if (!shown.length) return none("candidate_images_unreadable", desc, cands.length);
      // The same model's colours named on each label (in each order's own numbering).
      const label = (c: Candidate, order: Candidate[]) => {
        const sib = c.family ? order.map((x, i) => (x !== c && x.family === c.family ? `C${i + 1}` : "")).filter(Boolean) : [];
        return `${c.title.slice(0, 120)}${sib.length ? ` (the same model in other colours: ${sib.join(", ")})` : ""}`;
      };
      shown.forEach((c, i) => { parts[3 + i * 2] = { type: "text", text: `Image C${i + 1}: ${label(c, shown)}` }; });
      if (shown.length !== cands.length) parts[0] = { type: "text", text: COMPARE_PROMPT(shown.length, context, examples, item) };
      // Two opinions in parallel, the candidates in opposite orders (a pick that follows the order is not trusted).
      const call = deps.model ?? defaultModelCall;
      const reversed = [...shown].reverse();
      const partsB: any[] = [parts[0], parts[1], parts[2]];
      reversed.forEach((c, i) => {
        const at = 3 + shown.indexOf(c) * 2;
        partsB.push({ type: "text", text: `Image C${i + 1}: ${label(c, reversed)}` }, parts[at + 1]);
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
      const [a0, b0] = await Promise.all([ask(parts, shown), ask(partsB, reversed)]);
      // Each opinion's pick in the colour seen (its model's sibling, from the shortlist or the catalogue).
      const siblings = (family: string): Candidate[] => {
        const out: Candidate[] = shown.filter((c) => c.family === family);
        for (const p of rows) {
          if (out.some((c) => c.productId === p.productId) || !p.imageUrl) continue;
          if (familyKey(p.title, ownColourWords(p)) === family) out.push({ productId: p.productId, storeKey: p.storeKey, title: p.title, imageUrl: p.imageUrl, permalink: p.permalink ?? null, score: 0, family });
        }
        return out;
      };
      let switched = false;
      const recolour = (o: typeof a0) => {
        if (!o.pick) return o;
        const pick = inColourSeen(o.pick, desc, rowsColours, siblings);
        if (pick === o.pick) return o;
        switched = true;
        return { ...o, pick, alts: [o.pick, ...o.alts.filter((x: Candidate) => x !== o.pick && x.productId !== pick.productId)] };
      };
      const a = recolour(a0);
      const b = recolour(b0);
      const same = (x: Candidate | null, y: Candidate | null) => !!x && !!y && x.productId === y.productId;
      const candidateIds = shown.map((c) => c.productId);
      const reason = `${a.reason || b.reason}${switched ? " (the same model, in the colour seen)" : ""}`;
      const desc0 = desc;
      if (a.conf === "high" && b.conf === "high" && same(a.pick, b.pick) && coloursAgree(desc0, rowsColours.get(a.pick!.productId))) {
        return { confidence: "high", products: [a.pick!], reason, described: desc0, candidates: shown.length, candidateIds, usage };
      } else if (a.pick || b.pick) {
        // The same order every time, whichever opinion answered first: a pick counts twice, an alternative once; then
        // the shortlist's score, then the product id (Omer 12-14: the same top choice first every time).
        const votes = new Map<string, { c: Candidate; v: number }>();
        const vote = (c: Candidate | null, v: number) => { if (!c) return; const x = votes.get(c.productId); if (x) x.v += v; else votes.set(c.productId, { c, v }); };
        vote(a.pick, 2); vote(b.pick, 2);
        for (const c of a.alts) vote(c, 1);
        for (const c of b.alts) vote(c, 1);
        const list: Candidate[] = [...votes.values()].sort((x, y) => y.v - x.v || y.c.score - x.c.score || (x.c.productId < y.c.productId ? -1 : x.c.productId > y.c.productId ? 1 : 0)).map((x) => x.c);
        return { confidence: "medium", products: list.slice(0, 3), reason: a.pick && b.pick && !same(a.pick, b.pick) ? `opinions differ: ${reason}` : reason, described: desc0, candidates: shown.length, candidateIds, usage };
      }
      return { ...none(reason || "model_none", desc0, shown.length), candidateIds };
    };
    // Every item in her picture (Omer 12-14): the one her words name, or else each item of the look, matched apart.
    const seen = await describeLook(tenantId, q, deps, usage, context);
    if (seen && !seen.items.length) return none("no_item_in_picture");
    const items = seen?.items ?? [];
    const targets = seen?.named != null ? [items[seen.named]] : items.slice(0, LOOK_MAX);
    const several = items.length > 1;
    let result: MatchResult;
    const seenItems = Math.max(1, items.length);
    if (targets.length <= 1) result = await matchItem(targets[0] ?? null, several ? itemLine(targets[0]) : undefined);
    else result = lookResult(await Promise.all(targets.map((d) => matchItem(d, itemLine(d)))), usage);
    if (seenItems > 1) result = { ...result, items: seenItems };
    if (cacheKey) {
      const saved = JSON.stringify({ ...result, usage: { calls: 0, inputTokens: 0, outputTokens: 0, ms: 0 } });
      await r.set(cacheKey, saved, "EX", MATCH_CACHE_S).catch(() => undefined);
      // One item in the picture: the picture's own key too (never over one already there), so a later turn's other words
      // ("how much is it?") get the same product back, no new match (Backend-Team 12-14). A picture of several items stays
      // under its words only (12-14 live: the sweater of an outfit came back for "and the trousers?").
      if (said && !result.look?.length && (result.items ?? 1) <= 1) await r.set(`vis:match:${tenantId}:${image.cacheKey}`, saved, "EX", MATCH_CACHE_S, "NX").catch(() => undefined);
    }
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
      // A look's item keeps its own certainty (an outfit post: the sure jacket is not "medium" for the owner).
      create: { tenantId, contentId: row.id, productSource: p.storeKey, productRef: p.productId, title: p.title.slice(0, 300), imageUrl: p.imageUrl, confidence: r.look?.find((l) => l.products[0]?.productId === p.productId)?.confidence ?? r.confidence, status: "proposed" },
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
