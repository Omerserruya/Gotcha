/**
 * Which store product is in the customer's picture, as a note for the turn (2026-12-14, Instagram plan P2; Backend-Team
 * agreed: prefetch, not a tool).
 *
 * Only when the turn really has a picture: the customer's own latest image in this turn, or the saved picture of the
 * story / post / reel the DM refers to (igContext). The match starts with the turn's image reads, in parallel; the reply
 * waits for it at most VISUAL_MATCH_WAIT_MS (6 s), and a late match is dropped (no note). A turn with no picture never
 * calls it.
 *
 * Owner-confirmed matches of the referred item come first (instant, no model call); otherwise matchProductFromImage,
 * cached per tenant and media id (igContext) or per message (the customer's own photo).
 *
 * The note is fixed internal text. Product ids and titles come from the catalogue rows (product_index, or the owner's
 * confirmed rows), never from the model's description. It never states a price or stock: those come only from the
 * store's live read, as for any product.
 */
import { prisma } from "@chatcenter/shared";
import { matchProductFromImage, type MatchResult } from "../../visual-match.service";
import { analyzeVideo, type VideoAnalysis } from "../../video-analysis.service";

/**
 * A wait from the env: a number of ms, or the default when the var is absent OR blank (2026-12-15, P0 on dev: the var
 * was "unset" as VISUAL_MATCH_WAIT_MS= in .env, Number("") is 0, and every photo turn waited 0 ms for its match).
 */
function envMs(raw: unknown): number | null {
  const t = String(raw ?? "").trim();
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) && n >= 0 ? n : null;
}
export function visualMatchWaitMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = envMs(env.VISUAL_MATCH_WAIT_MS);
  // 15 s (2026-12-14, test org live set: with 10 s the match was late on 11 of 22 photos, and the reply then said 7 times
  // that the store does not carry an item it does). The reply itself takes 12 to 22 s, so the wait adds time only when
  // the match is slower than the reply. Only a turn with a picture waits for it.
  return n ?? 15000;
}
/**
 * A video's wait (2026-12-15, P0, Omer's story reply on dev: frames, speech and a description took 17 s, the 15 s photo
 * wait passed, and the reply had no product): 22 s from her message. Only a turn whose picture is a video waits this
 * long. The worker's wall clock for the whole turn (ENGINE_V3_TURN_TIMEOUT_MS, 25 s by default) must leave the reply
 * its time after it: set it to 40 s where videos are matched.
 */
export function visualVideoWaitMs(env: NodeJS.ProcessEnv = process.env): number {
  return envMs(env.VISUAL_MATCH_VIDEO_WAIT_MS) ?? Math.max(22000, visualMatchWaitMs(env));
}
/** A look's items carded with the reply, at most (Backend-Team 12-14: medium stays at 3). */
export const LOOK_CARDS_MAX = 4;
/** A photo in her last few messages still counts for a question a turn later ("and how much is it?"). */
export const PHOTO_FOLLOW_UP_ROWS = 4;

/**
 * When the wait for the match starts: her latest message of the turn (history's createdAt), so the reply waits up to
 * VISUAL_MATCH_WAIT_MS from when she sent it. Never later than now; never so early that nothing is left: a turn that
 * starts late (queued, batched) still waits a fifth of the wait, at most 3 s.
 */
export function matchClock(history: any[], turnRows: any[], now: number, waitMs = visualMatchWaitMs()): number {
  const ids = new Set(turnRows.map((m) => String(m?.id ?? "")).filter(Boolean));
  let at = 0;
  for (const m of [...history, ...turnRows]) {
    if (!ids.has(String(m?.id ?? ""))) continue;
    const t = new Date(m?.createdAt ?? 0).getTime();
    if (Number.isFinite(t) && t > at) at = t;
  }
  if (!at || at > now) return now;
  return Math.max(at, now - waitMs + Math.min(3000, waitMs / 5));
}

export function visualMatchOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env.VISUAL_MATCH ?? "on").trim().toLowerCase() !== "off";
}

export interface MatchPicture { url: string; cacheKey: string; mediaId?: string; caption?: string | null; kind?: "image" | "video" }
export interface MatchedProduct { productId: string; title: string }
/** A video's analysis for the note (P3): what it shows, any defect seen, whether speech was heard. */
export interface VideoFacts { summary: string; showsDefect: boolean; defect: string | null; heard: string | null; own?: boolean }
/** One item of a look (an outfit the customer named no one item of): what it is, and its store products. */
export interface LookPart { item: string; confidence: "high" | "medium"; products: MatchedProduct[] }
export interface VisualOutcome { confidence: "high" | "medium" | "none"; products: MatchedProduct[]; source: "confirmed" | "model" | "cache"; reason?: string; video?: VideoFacts; look?: LookPart[] }

const isVideo = (m: any) => /video/i.test(String(m?.messageType ?? "")) || /^video\//i.test(String(m?.metadata?.media?.mimeType ?? ""));
const isImage = (m: any) => /image|photo|sticker/i.test(String(m?.messageType ?? "")) || /^image\//i.test(String(m?.metadata?.media?.mimeType ?? ""));

/**
 * The one picture or video to match: the referred item's saved file when the turn refers to one (it is what the customer
 * asks about), else the customer's latest own image or video of this turn. Null when the turn has none.
 */
export function pictureToMatch(turnRows: any[]): MatchPicture | null {
  for (const m of [...turnRows].reverse()) {
    const ig = m?.metadata?.igContext;
    if (ig?.mediaUrl && (ig.mediaType === "image" || ig.mediaType === "video") && ig.mediaId) {
      return { url: String(ig.mediaUrl), cacheKey: `ig:${ig.mediaId}`, mediaId: String(ig.mediaId), caption: ig.caption ?? null, kind: ig.mediaType };
    }
  }
  for (const m of [...turnRows].reverse()) {
    // The turn's own rows are hers: the engine loads them by id without a direction (2026-12-14, test org A2: every
    // own photo was skipped, so no match ran). Only a row marked as ours is left out.
    if ((m?.direction ?? "INBOUND") === "INBOUND" && m?.mediaUrl && m?.id && (isImage(m) || isVideo(m))) return { url: String(m.mediaUrl), cacheKey: `msg:${m.id}`, kind: isVideo(m) ? "video" : "image" };
  }
  return null;
}

/** The owner's confirmed products for a referred item (none rejected), from the stored rows. */
export async function confirmedFor(tenantId: string, mediaId: string, db: any = prisma): Promise<MatchedProduct[]> {
  const rows: any[] = await db.instagramContentMatch.findMany({
    where: { tenantId, status: "confirmed", content: { tenantId, mediaId } },
    select: { productRef: true, title: true },
    orderBy: { decidedAt: "asc" },
    take: 3,
  });
  return rows.map((r) => ({ productId: String(r.productRef), title: String(r.title) }));
}

export interface VisualDeps {
  match?: (tenantId: string, image: { url: string; cacheKey: string }, context: { caption?: string | null; text?: string | null }) => Promise<MatchResult>;
  confirmed?: (tenantId: string, mediaId: string) => Promise<MatchedProduct[]>;
  video?: (tenantId: string, video: { url: string; cacheKey: string }, context: { caption?: string | null; text?: string | null }) => Promise<VideoAnalysis>;
}

/** The match for the turn's picture; never throws. */
export async function matchTurnPicture(tenantId: string, pic: MatchPicture, text: string | null, deps: VisualDeps = {}): Promise<VisualOutcome> {
  try {
    if (pic.kind === "video") {
      // A video (P3): frames, speech and a description, once per video (an item's video is analysed when it is saved).
      const owned = pic.mediaId ? await (deps.confirmed ?? ((t, m) => confirmedFor(t, m)))(tenantId, pic.mediaId).catch(() => []) : [];
      const v = await (deps.video ?? ((t, i, c) => analyzeVideo(t, i, c)))(tenantId, { url: pic.url, cacheKey: pic.cacheKey }, { caption: pic.caption ?? null, text });
      // A defect is noted only for the customer's own video, never for a store reel or story they refer to (Backend-Team).
      const own = !pic.mediaId;
      const video = v.described ? { summary: v.described.summary, showsDefect: own && v.described.showsDefect, defect: own ? v.described.defect : null, heard: v.transcript ?? null, own } : undefined;
      if (owned.length) return { confidence: owned.length === 1 ? "high" : "medium", products: owned.slice(0, 3), source: "confirmed", ...(video ? { video } : {}) };
      const m = v.match;
      return {
        confidence: m?.confidence ?? "none", products: (m?.products ?? []).map((p) => ({ productId: p.productId, title: p.title })).slice(0, 3),
        source: v.cached ? "cache" : "model", reason: m?.reason ?? `video_${v.status}`, ...(video ? { video } : {}),
      };
    }
    if (pic.mediaId) {
      const owned = await (deps.confirmed ?? ((t, m) => confirmedFor(t, m)))(tenantId, pic.mediaId).catch(() => []);
      if (owned.length) return { confidence: owned.length === 1 ? "high" : "medium", products: owned.slice(0, 3), source: "confirmed" };
    }
    const r = await (deps.match ?? ((t, i, c) => matchProductFromImage(t, i, c)))(tenantId, { url: pic.url, cacheKey: pic.cacheKey }, { caption: pic.caption ?? null, text });
    const pick = (ps: Array<{ productId: string; title: string }>) => ps.map((p) => ({ productId: p.productId, title: p.title }));
    const look = r.look?.length ? r.look.map((l) => ({ item: l.item, confidence: l.confidence, products: pick(l.products).slice(0, 3) })) : undefined;
    return { confidence: r.confidence, products: pick(r.products).slice(0, look ? LOOK_CARDS_MAX : 3), source: r.cached ? "cache" : "model", reason: r.reason, ...(look ? { look } : {}) };
  } catch (err: any) {
    return { confidence: "none", products: [], source: "model", reason: `error: ${String(err?.message ?? "failed").slice(0, 60)}` };
  }
}

/** The match, or null when it is later than the wait (measured from when it started). */
export async function waitForMatch(p: Promise<VisualOutcome>, startedAt: number, waitMs = visualMatchWaitMs(), now: () => number = Date.now): Promise<VisualOutcome | null> {
  const left = Math.max(0, waitMs - (now() - startedAt));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((res) => { timer = setTimeout(() => res(null), left); });
  const r = await Promise.race([p.catch(() => null), late]);
  if (timer) clearTimeout(timer);
  return r;
}

const clean = (s: string) => String(s).replace(/[\r\n#]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);

/** The fixed internal note; null for none. */
/**
 * The match did not finish in time. Without a note the reply judged the picture alone and told customers, 7 times in 11,
 * that the store does not carry an item it does (2026-12-14). Fixed text: no product, no claim either way.
 */
export const LATE_PICTURE_NOTE = [
  "## The customer's picture (the store's photo check did not finish in time)",
  "Do not say whether this item is or is not sold here, and do not offer other products as if it were missing. Say what you see in the picture in a few words and ask the customer for the product's name or a link to it.",
  "Never write a link for it: no product of the store was found for this picture yet, and a link is only ever copied from a product's own data.",
].join("\n");

/**
 * The match is still running and a follow-up will come (ENGINE_V3_LATE_MATCH on; Supervisor 2026-12-15: asking for the
 * name and then answering it ourselves 26 s later "reads like we made them work for nothing").
 */
export const CHECKING_PICTURE_NOTE = [
  "## The customer's picture (the store's photo check is still running)",
  "Write ONE short line and nothing else, in this exact form in Hebrew: \"שנייה, כבר מוצאים לכם את {item}\", where {item} is a short noun phrase for what is in the picture with הזה or הזאת (\"החולצה הזאת\", \"הג׳קט הזה\"), or \"זה\" when it cannot be told. In English: \"One moment, we're already finding {item} for you\". A follow-up message comes in a moment with what was found.",
  "Do not describe the picture, do not ask for the item's name or a link, do not name any store product, never write a link, and do not say whether it is or is not sold here.",
].join("\n");

/** The follow-up when the check found nothing sure (a none, or no result at all): the promise of a check is closed. */
export const CHECKED_NOTHING_NOTE = [
  "## The store's photo check has finished without a sure match",
  "You told the customer you were checking the item in her picture. Write ONE short follow-up: you could not identify it for sure from the picture, and ask for the item's name or a link to it.",
  "Do not say whether it is or is not sold here, name no store product, write no link, do not greet again, and never set handoff.",
  "Speak as \"we\", the same voice as the first reply (\"לא הצלחנו לזהות\"), and to the customer in the plural unless the context says her address.",
].join("\n");

export function visualNote(o: VisualOutcome | null): string | null {
  const video = videoNote(o?.video);
  const products = productNote(o);
  return [video, products].filter(Boolean).join("\n\n") || null;
}

/** What the video shows (P3), described automatically from its frames. A defect seen is a complaint about the item. */
function videoNote(v: VideoFacts | undefined): string | null {
  if (!v) return null;
  return [
    v.own ? "## The customer's video (described automatically from its frames; details may be wrong)" : "## The video the customer refers to (described automatically from its frames; details may be wrong)",
    `It shows: ${clean(v.summary)}`,
    ...(v.heard ? [`Said in it (transcribed automatically, may be misheard): ${clean(v.heard)}`] : []),
    // An observation the turn weighs with the customer's own words; a misread frame alone never makes a complaint.
    ...(v.own && v.showsDefect ? [`The customer's video seems to show ${clean(v.defect ?? "damage to an item")}. If what they write agrees, treat it as a complaint about a damaged or wrong item.`] : []),
  ].join("\n");
}

/**
 * Only the photo check says a pictured item is not sold here (Supervisor 12-14: a text search alone never does; in set 1
 * the reply denied 7 items the store carries). In time and none: it may be said.
 */
export const NOT_FOUND_PICTURE_NOTE = [
  "## The customer's picture (checked against the store's catalogue)",
  // Omer 12-14, 3-run set: 4 of 96 "none" answers were store products the shortlist missed; a "none" is not proof.
  "The store's photo check found no close match for the picture. Do NOT say it is or is not sold here: say in a few words what you see, ask for the item's name or a link, and you may offer similar products only from the context, never as the same item.",
  // Supervisor 12-14: "no close match in the catalogue" reads to a customer as "not sold".
  "Say nothing at all about the catalogue, the store's range, a search or a match result, in any wording (not \"no match\", not \"not found\", not \"not in the catalogue\"). Only: what you see, the request for the name or a link, and similar products.",
].join("\n");

export function comparedNone(reason: string | undefined): boolean {
  const r = String(reason ?? "").trim();
  return !!r && !/^[a-z_]+$/.test(r) && !r.startsWith("error:");
}

function productNote(o: VisualOutcome | null): string | null {
  if (!o) return null;
  // Only a real comparison's none (its reason is the model's sentence): a failure (image_unreadable, no_catalogue,
  // video_no_ffmpeg, an error) checked nothing, so it supports no claim either way.
  if (o.confidence === "none" || !o.products.length) return !o.video && comparedNone(o.reason) ? NOT_FOUND_PICTURE_NOTE : null;
  if (o.confidence === "high") {
    const p = o.products[0];
    return [
      "## The customer's picture (matched to the store's catalogue)",
      `The picture shows this store product: "${clean(p.title)}" (product id ${clean(p.productId)}). Treat it as the product the customer asks about.`,
      "Its price and stock come only from the store's live data, never from this note. Never say it is not sold here.",
      CARD_LINK_LINE,
    ].join("\n");
  }
  if (o.look && o.look.length > 1) return lookNote(o.look);
  // Look-alikes (Omer 12-14): all of them, side by side as options, none singled out as the match.
  return [
    "## The customer's picture (look-alike matches in the store's catalogue)",
    `The picture shows one of these store products, which look alike: ${o.products.map((p) => `"${clean(p.title)}" (product id ${clean(p.productId)})`).join("; ")}.`,
    "Offer all of them to the customer as options, each by its name (their cards are shown with the reply), and let the customer say which one it is: say naturally that it looks like one of these, and name every one. Do not single one out as the item in the picture, not even when the customer asks for \"the link\" or \"the price\" of it: answer for each option, or ask which one. Never say an option is in stock until the customer has chosen it, and never say the item is not sold here.",
    CARD_LINK_LINE,
    "Do not open with a yes (\"כן\"): it is not yet known which one is hers.",
    // c5 live 12-14: "יש כמה אפשרויות דומות בקטלוג".
    "Say nothing about the catalogue, a search or a match result: just name the options.",
  ].join("\n");
}

/** Every matched picture's products go out as cards, each with its own link (Omer 2026-12-15: a raw link with its
 * tracking pasted beside the cards). */
export const CARD_LINK_LINE = "Each product's link is on its card: never write a product link in the text. When the customer asks for the link, say it is on the card.";

/**
 * An outfit or a set the customer named no one item of (Omer 12-14): every store item found in it, each by its name and
 * card. An item the store's check found only possibly is offered as possible; items not found are not mentioned.
 */
function lookNote(look: LookPart[]): string {
  const line = (l: LookPart) => l.confidence === "high"
    ? `- ${clean(l.item)}: the store product "${clean(l.products[0].title)}" (product id ${clean(l.products[0].productId)})`
    : `- ${clean(l.item)}: possibly ${l.products.map((p) => `"${clean(p.title)}" (product id ${clean(p.productId)})`).join(" or ")}`;
  return [
    "## The customer's picture (a look with several items, matched to the store's catalogue)",
    "The picture shows several items, and the customer did not say which one they mean. These store products are in it:",
    ...look.map(line),
    "Offer each of them by its name (their cards are shown with the reply); an item marked possibly is offered as a possible match, not as certain. Price and stock come only from the store's live data. Say nothing about whether other items in the picture are sold here.",
    "Say nothing about the catalogue, a search or a match result.",
  ].join("\n");
}
