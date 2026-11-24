/**
 * v3's product cards (2026-11-24, prod: Smoovee's widget got "...יש במלאי: https://smoovee-ltd.com/he/product/alexa/"
 * as bare text and no card; v2 sends a card for the same answer). The same builder and the same message shape as
 * v2: the conversation's own product turn (prepareWebchatCommerceTurn for a web chat with Woo products on,
 * prepareShopifyTurn for Shopify chat), its sendShopifyProducts staging, its staged records as the turn's
 * structuredMessages. Only on a channel that shows cards (the product turn exists only there), never on a hand-over.
 *
 * Which products: the ones the reply is about, from the turn's own data only, never invented:
 *   - a prefetched product the reply names (its title) or a claim cites (its source's id)
 *   - a product of the store's catalogue (the search hits and the catalogue this process holds) whose distinctive
 *     name word the reply says (2026-11-24, prod: "לתמי 4 מתאים משטח אלכסה" named "סמובי אלכסה - משטח הזזה 35*28
 *     ס"מ" with no link, and no card went). Distinctive: not a number or a size, not a generic product word, not
 *     a word most of the catalogue's names share (the brand "סמובי", "משטח", "הזזה"), and in this product's name only.
 *   - a link in the reply to the store's product page (Woo /product/<slug>, Shopify /products/<handle>): the
 *     prefetched product with that page, else the store's own product by that slug (the stager re-reads it; an
 *     unknown slug gives no card)
 * In the reply's order, each product once, at most V3_CARD_CAP (v2's cap); the stager also caps to the carousel.
 *
 * Never in the reply's way: a failure or a slow store gives no card, the reply goes as it is.
 */
import { hostKey } from "../../commerce-measure/links";
import type { V3Claim, V3Source } from "./verify";

/** v2's cap (engine.ts: picked.slice(0, 6)). */
export const V3_CARD_CAP = 6;
/** The store's reads for the cards, at most this long; later, no card. */
export const V3_CARD_TIMEOUT_MS = 2500;

export interface ShownProduct { ref: string; title: string; url?: string | null; handle?: string | null }
export interface CardRef { productId?: string; handle?: string }
export interface StructuredMessage { messageType: string; body: string; metadata: Record<string, unknown> }
/** The part of v2's product turn the cards need (WooTurn and ShopifyTurn both have it). */
export interface CardTurn {
  staged: StructuredMessage[];
  sendShopifyProducts?: (args: { products: Array<{ productId?: string; handle?: string }> }) => Promise<{ ok: boolean; reason?: string }>;
}

const URL_IN_TEXT = /https?:\/\/[^\s<>"'`]+/gi;
const TRAILING = /[.,!?;:…»"'*_~״׳\])}]+$/;

/** The slug of a store product page: Woo /product/<slug>/ (any language prefix), Shopify /products/<handle>. */
export function productSlug(raw: string, hosts: ReadonlySet<string>): string | null {
  let u: URL;
  try { u = new URL(String(raw ?? "").replace(TRAILING, "")); } catch { return null; }
  const host = hostKey(u.hostname);
  if (!host || !hosts.has(host)) return null;
  const parts = u.pathname.split("/").filter(Boolean);
  const at = parts.findIndex((p) => p === "product" || p === "products");
  const slug = at >= 0 ? parts[at + 1] : null;
  if (!slug) return null;
  try { return decodeURIComponent(slug).toLowerCase(); } catch { return slug.toLowerCase(); }
}

const named = (reply: string, title: string) => {
  const t = String(title ?? "").replace(/[‐-―−]/g, "-").trim();
  if (!t || !reply) return false;
  if (reply.includes(t)) return true;
  const head = t.split(/\s+/).slice(0, 3).join(" ");
  return head.length >= 6 && reply.includes(head);
};
const sourceProductId = (s: V3Source | undefined): string | null => {
  if (!s || s.kind !== "product") return null;
  try { const id = JSON.parse(s.text)?.id; return id == null || id === "" ? null : String(id); } catch { return null; }
};

const H = "\u0590-\u05FF";
/** Words no product name makes distinctive. */
const GENERIC = new Set(["משטח", "משטחים", "הזזה", "מגש", "סט", "דגם", "מוצר", "מארז", "חבילה", "ערכה", "גודל", "מידה", "מידות", "צבע", "לבן", "שחור", "אפור", "שקוף", "חדש", "חדשה", "מבצע", "מתאים", "מתאימה", "של", "עם", "בלי", "לכל", "גדול", "קטן", "בינוני", "product", "set", "pack", "new", "the", "and", "with", "for"]);
const nameWords = (title: string): string[] =>
  [...new Set((String(title ?? "").toLowerCase().match(/[\p{L}]+/gu) ?? []).filter((w) => w.length >= 3 && !GENERIC.has(w) && !/^(?:ס"?מ|cm|mm)$/.test(w)))];
/** The word said in the reply as a word, with at most one Hebrew prefix letter (ו, ה, ב, ל, מ, ש, כ). */
const says = (reply: string, w: string) => new RegExp(`(?<![${H}\\p{L}])(?:[והבלמשכ])?${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![${H}\\p{L}])`, "iu").test(reply);

/**
 * The products whose distinctive name word the reply says. A word is distinctive when it is in only this product's
 * name and in less than 40% of the pool's names (with four names or more; fewer, the generic list alone decides).
 */
export function namedByWord(reply: string, pool: ShownProduct[]): Array<{ p: ShownProduct; word: string; pos: number }> {
  const words = pool.map((p) => nameWords(p.title));
  const df = new Map<string, number>();
  for (const ws of words) for (const w of ws) df.set(w, (df.get(w) ?? 0) + 1);
  const common = (w: string) => pool.length >= 4 && (df.get(w) ?? 0) / pool.length >= 0.4;
  const out: Array<{ p: ShownProduct; word: string; pos: number }> = [];
  pool.forEach((p, k) => {
    const hit = words[k].find((w) => (df.get(w) ?? 0) === 1 && !common(w) && says(reply, w));
    if (hit) out.push({ p, word: hit, pos: Math.max(0, reply.toLowerCase().indexOf(hit)) });
  });
  return out;
}

export interface CardPick { refs: CardRef[]; pool: number; named: string[] }

/** The products the reply is about, in its order, each once, capped. */
export function cardRefs(i: { reply: string; shown: ShownProduct[]; claims: V3Claim[]; sources: Map<string, V3Source>; hosts: ReadonlySet<string>; catalogue?: ShownProduct[] | null }): CardRef[] {
  return pickCards(i).refs;
}
/** cardRefs, with what it chose from (for the trace: the next "no_product" is explained). */
export function pickCards(i: { reply: string; shown: ShownProduct[]; claims: V3Claim[]; sources: Map<string, V3Source>; hosts: ReadonlySet<string>; catalogue?: ShownProduct[] | null }): CardPick {
  const reply = String(i.reply ?? "");
  const poolMap = new Map<string, ShownProduct>();
  for (const p of [...i.shown, ...(i.catalogue ?? [])]) if (p?.ref && p.title && !poolMap.has(p.ref)) poolMap.set(p.ref, p);
  const pool = [...poolMap.values()];
  if (!reply.trim()) return { refs: [], pool: pool.length, named: [] };
  const at: Array<{ pos: number; ref: CardRef; key: string }> = [];
  const bySlug = new Map<string, ShownProduct>();
  for (const p of pool) {
    const s = (p.url && productSlug(p.url, i.hosts)) || (p.handle ? String(p.handle).toLowerCase() : null);
    if (s && !bySlug.has(s)) bySlug.set(s, p);
  }
  for (const p of i.shown) {
    if (!named(reply, p.title)) continue;
    const t = String(p.title).replace(/[‐-―−]/g, "-");
    const pos = reply.indexOf(t) >= 0 ? reply.indexOf(t) : reply.indexOf(t.split(/\s+/).slice(0, 3).join(" "));
    at.push({ pos, ref: { productId: p.ref }, key: `id:${p.ref}` });
  }
  const byWord = namedByWord(reply, pool);
  for (const x of byWord) at.push({ pos: x.pos, ref: { productId: x.p.ref }, key: `id:${x.p.ref}` });
  for (const c of i.claims ?? []) {
    if (c?.kind === "action") continue;
    const id = sourceProductId(i.sources.get(String(c?.sourceId ?? "")));
    if (id) at.push({ pos: Math.max(0, reply.indexOf(String(c.value ?? ""))), ref: { productId: id }, key: `id:${id}` });
  }
  for (const m of reply.matchAll(URL_IN_TEXT)) {
    const slug = productSlug(m[0], i.hosts);
    if (!slug) continue;
    const p = bySlug.get(slug);
    at.push(p ? { pos: m.index ?? 0, ref: { productId: p.ref }, key: `id:${p.ref}` } : { pos: m.index ?? 0, ref: { handle: slug }, key: `slug:${slug}` });
  }
  at.sort((a, b) => a.pos - b.pos);
  const seen = new Set<string>();
  const out: CardRef[] = [];
  for (const x of at) {
    if (seen.has(x.key)) continue;
    seen.add(x.key);
    out.push(x.ref);
    if (out.length >= V3_CARD_CAP) break;
  }
  const titleOf = (r: CardRef) => (r.productId ? poolMap.get(r.productId)?.title : null) ?? r.handle ?? "";
  return { refs: out, pool: pool.length, named: out.map((r) => String(titleOf(r)).slice(0, 80)) };
}

/** The cards for these products through the conversation's own stager; [] on any failure or past the timeout. */
export async function stageV3Cards(turn: CardTurn | null, refs: CardRef[], timeoutMs = V3_CARD_TIMEOUT_MS): Promise<{ cards: StructuredMessage[]; why: string | null }> {
  if (!turn?.sendShopifyProducts) return { cards: [], why: "no_card_channel" };
  if (!refs.length) return { cards: [], why: "no_product" };
  let timer: NodeJS.Timeout | undefined;
  try {
    const late = new Promise<"late">((r) => { timer = setTimeout(() => r("late"), timeoutMs); });
    const r = await Promise.race([turn.sendShopifyProducts({ products: refs }), late]);
    if (r === "late") return { cards: [], why: "late" };
    if (!r.ok) return { cards: [], why: String(r.reason ?? "not_staged").slice(0, 80) };
    return { cards: [...turn.staged], why: null };
  } catch (err) {
    return { cards: [], why: `error: ${String((err as Error)?.message ?? err).slice(0, 80)}` };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
