/**
 * v3's product cards (2026-11-24, prod: Smoovee's widget got "...יש במלאי: https://smoovee-ltd.com/he/product/alexa/"
 * as bare text and no card; v2 sends a card for the same answer). The same builder and the same message shape as
 * v2: the conversation's own product turn (prepareWebchatCommerceTurn for a web chat with Woo products on,
 * prepareShopifyTurn for Shopify chat), its sendShopifyProducts staging, its staged records as the turn's
 * structuredMessages. Only on a channel that shows cards (the product turn exists only there), never on a hand-over.
 *
 * Which products: the ones the reply is about, from the turn's own data only, never invented:
 *   - a prefetched product the reply names (its title) or a claim cites (its source's id)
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

/** The products the reply is about, in its order, each once, capped. */
export function cardRefs(i: { reply: string; shown: ShownProduct[]; claims: V3Claim[]; sources: Map<string, V3Source>; hosts: ReadonlySet<string> }): CardRef[] {
  const reply = String(i.reply ?? "");
  if (!reply.trim()) return [];
  const at: Array<{ pos: number; ref: CardRef; key: string }> = [];
  const bySlug = new Map<string, ShownProduct>();
  for (const p of i.shown) {
    const s = (p.url && productSlug(p.url, i.hosts)) || (p.handle ? String(p.handle).toLowerCase() : null);
    if (s && !bySlug.has(s)) bySlug.set(s, p);
  }
  for (const p of i.shown) {
    if (!named(reply, p.title)) continue;
    const t = String(p.title).replace(/[‐-―−]/g, "-");
    const pos = reply.indexOf(t) >= 0 ? reply.indexOf(t) : reply.indexOf(t.split(/\s+/).slice(0, 3).join(" "));
    at.push({ pos, ref: { productId: p.ref }, key: `id:${p.ref}` });
  }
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
  return out;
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
