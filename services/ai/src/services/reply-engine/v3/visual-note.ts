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

export function visualMatchWaitMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.VISUAL_MATCH_WAIT_MS);
  return Number.isFinite(n) && n >= 0 ? n : 6000;
}
export function visualMatchOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env.VISUAL_MATCH ?? "on").trim().toLowerCase() !== "off";
}

export interface MatchPicture { url: string; cacheKey: string; mediaId?: string; caption?: string | null }
export interface MatchedProduct { productId: string; title: string }
export interface VisualOutcome { confidence: "high" | "medium" | "none"; products: MatchedProduct[]; source: "confirmed" | "model" | "cache"; reason?: string }

const isImage = (m: any) => /image|photo|sticker/i.test(String(m?.messageType ?? "")) || /^image\//i.test(String(m?.metadata?.media?.mimeType ?? ""));

/**
 * The one picture to match: the referred item's saved picture when the turn refers to one (it is what she asks about),
 * else her latest own image of this turn. Null when the turn has none.
 */
export function pictureToMatch(turnRows: any[]): MatchPicture | null {
  for (const m of [...turnRows].reverse()) {
    const ig = m?.metadata?.igContext;
    if (ig?.mediaUrl && ig.mediaType === "image" && ig.mediaId) {
      return { url: String(ig.mediaUrl), cacheKey: `ig:${ig.mediaId}`, mediaId: String(ig.mediaId), caption: ig.caption ?? null };
    }
  }
  for (const m of [...turnRows].reverse()) {
    if (m?.direction === "INBOUND" && m?.mediaUrl && isImage(m) && m?.id) return { url: String(m.mediaUrl), cacheKey: `msg:${m.id}` };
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
}

/** The match for the turn's picture; never throws. */
export async function matchTurnPicture(tenantId: string, pic: MatchPicture, text: string | null, deps: VisualDeps = {}): Promise<VisualOutcome> {
  try {
    if (pic.mediaId) {
      const owned = await (deps.confirmed ?? ((t, m) => confirmedFor(t, m)))(tenantId, pic.mediaId).catch(() => []);
      if (owned.length) return { confidence: owned.length === 1 ? "high" : "medium", products: owned.slice(0, 3), source: "confirmed" };
    }
    const r = await (deps.match ?? ((t, i, c) => matchProductFromImage(t, i, c)))(tenantId, { url: pic.url, cacheKey: pic.cacheKey }, { caption: pic.caption ?? null, text });
    return { confidence: r.confidence, products: r.products.map((p) => ({ productId: p.productId, title: p.title })).slice(0, 3), source: r.cached ? "cache" : "model", reason: r.reason };
  } catch (err: any) {
    return { confidence: "none", products: [], source: "model", reason: String(err?.message ?? "failed").slice(0, 60) };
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
export function visualNote(o: VisualOutcome | null): string | null {
  if (!o || o.confidence === "none" || !o.products.length) return null;
  if (o.confidence === "high") {
    const p = o.products[0];
    return [
      "## The customer's picture (matched to the store's catalogue)",
      `The picture shows this store product: "${clean(p.title)}" (product id ${clean(p.productId)}). Treat it as the product she asks about.`,
      "Its price and stock come only from the store's live data, never from this note.",
    ].join("\n");
  }
  return [
    "## The customer's picture (possible matches in the store's catalogue)",
    `The picture may show one of these store products, and it is not clear which: ${o.products.map((p) => `"${clean(p.title)}" (product id ${clean(p.productId)})`).join("; ")}.`,
    "Ask her which one she means, by name, before saying anything about its price or stock. Never say it is in stock until she has confirmed which one.",
  ].join("\n");
}
