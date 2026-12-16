/**
 * The prefetch (the doc's component 5): in parallel, each part under its own timeout; a part that is late or fails is
 * left out. Knowledge, products and orders run only on their cue. Each block carries an id the claims cite.
 */
import { readableLinks, cutOutsideLinks } from "./links";
import type { Cues } from "./cues";
import type { ContextBlock } from "./prompt";
import type { V3Source } from "./verify";

export interface PrefetchDeps {
  knowledge: (query: string) => Promise<string>;
  products: ((query: string) => Promise<any>) | null;
  /** The product in focus (the card's), read by its id: its own data answers "and is it see-through?". */
  focusProduct?: (() => Promise<any>) | null;
  orders: (() => Promise<any>) | null;
  /**
   * The store's products the knowledge just read names, read by id, leaving out the ids already read (2026-12-14,
   * Smoovee turn 39102fbf: the knowledge named Christina for a Kenwood mixer, the search of the misspelled ask did not
   * bring her, and the reply had no price to give).
   */
  namedIn?: ((text: string, have: Set<string>) => Promise<any[] | null>) | null;
}
export interface PrefetchResult { blocks: ContextBlock[]; sources: Map<string, V3Source>; ms: Record<string, number>; late: string[];
  /** The store search of her words: how many it found, or null when none ran or it was late ("shown" also holds the product in focus and the knowledge's). */
  searched?: number | null;
  /** The query that search ran with. */
  searchedQuery?: string; shown: Array<{ ref: string; title: string; url?: string | null; handle?: string | null }>; knowledge: Array<{ id: string; title: string; head: string }>;
  /** The product in focus as read this turn (shown's first), or null. */
  focus?: { ref: string; title: string; url?: string | null; handle?: string | null } | null;
  /** The store's words the product search said the ask in (PRODUCT_QUERY_REWRITE), when it did. */
  rewrite?: string[] }

/** Each knowledge chunk alone. The context's sources are "### Source N: <title>[ (weak match ...)]\n<text>". */
export const KNOWLEDGE_EACH = 2500;
/** Products the knowledge names that join the turn (prefetch namedIn). */
export const NAMED_MAX = 2;
export const KNOWLEDGE_TOTAL = 16000;
export function knowledgeSources(context: string): Array<{ title: string; text: string }> {
  const parts = String(context ?? "").split(/^### Source \d+: /m).slice(1);
  if (!parts.length) return context.trim() ? [{ title: "knowledge", text: context.trim() }] : [];
  return parts.map((p) => {
    const nl = p.indexOf("\n");
    const title = (nl < 0 ? p : p.slice(0, nl)).trim();
    const text = (nl < 0 ? "" : p.slice(nl + 1)).replace(/\n---\n*$/, "").replace(/---END KNOWLEDGE---[\s\S]*$/, "").trim();
    return { title, text };
  }).filter((x) => x.text);
}

export function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | typeof LATE> {
  return Promise.race([p, new Promise<typeof LATE>((r) => setTimeout(() => r(LATE), ms))]);
}
export const LATE = Symbol("late");

// A sale's state and its own dates (2026-11-29, Omer: promotions "until when", only as stated): on_sale and the
// sale window Woo gives; they were dropped here, so no sale date ever reached the model.
const KEEP = ["id", "name", "title", "body_html", "descriptionHtml", "variations", "product_variations", "default_attributes", "price", "regular_price", "sale_price", "on_sale", "date_on_sale_from", "date_on_sale_to", "currency", "stock_status", "stock_quantity", "inventory_quantity", "availableForSale",
  "permalink", "url", "handle", "short_description", "description", "attributes", "variants", "options", "categories", "status", "number", "order_number",
  "date_created", "created_at", "total", "line_items", "shipping", "tracking", "fulfillment_status", "financial_status", "date_paid", "date_completed",
  // The order's own invoice link (2026-12-02, woo-safe-output.ts).
  "invoice_url",
  // The family the customer named, from the product's own fits list (woocommerce.adapter fitsFamily, 2026-12-01).
  "fits_note"];
const strip = (s: string) => String(s ?? "").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
// A product's own text is where shades, undertones and materials are written (2026-11-23, replay: NE'A's shade
// descriptions sat past the old 400-character cut): descriptions keep 1,500 characters, other strings 400.
const LONG_TEXT = new Set(["description", "short_description", "body_html", "descriptionHtml"]);
/** A link's keys: kept whole, and decoded, so the model copies the letters, never a run of %-escapes. */
const LINK_KEYS = new Set(["permalink", "url", "invoice_url"]);
/**
 * A link as a reader writes it (2026-11-28, prod replay, chanivainberger: a Hebrew permalink is six characters an
 * escape per letter, past the 400-character cut; the model copied a link cut mid-escape, "%d7a7", and the claim
 * failed). Decoded where it decodes; never cut below 2,000 characters.
 */
export function readableLink(raw: string): string {
  const t = String(raw ?? "").trim();
  let d = t;
  try { d = decodeURI(t); } catch { d = t; }
  return d.slice(0, 2000);
}
function compact(v: any, depth = 0, key = ""): any {
  // An attribute's options, whole and as one line (2026-12-15, demo2: the ME bracelet's "צבע" options sat one level
  // past the depth limit and the model never saw its gold).
  if (key === "options" && Array.isArray(v) && v.every((x) => typeof x === "string" || typeof x === "number")) return v.slice(0, 16).map(String).join(", ");
  if (v == null || depth > 3) return undefined;
  if (typeof v === "string" && LINK_KEYS.has(key)) return readableLink(v);
  if (typeof v === "string") return strip(v).slice(0, LONG_TEXT.has(key) ? 1500 : 400);
  if (typeof v !== "object") return v;
  if (Array.isArray(v)) return v.slice(0, 8).map((x) => compact(x, depth + 1)).filter((x) => x !== undefined);
  const out: Record<string, any> = {};
  for (const k of Object.keys(v)) if (depth > 0 || KEEP.includes(k)) { const c = compact(v[k], depth + 1, k); if (c !== undefined && c !== "") out[k] = c; }
  return out;
}
/** At most this many of the focus product's variations are read beside it. */
export const FOCUS_VARIATIONS_MAX = 8;
/**
 * The product in focus with its variations read in (2026-11-29, prod NE'A: "מה ההבדל בין שתי האפשרויות קריסטל או
 * פטאל" about the highlighter in play; the product read gave only variation ids, so the reply asked for a link or a
 * photo). Each variation as the model reads it: its option words, price, stock and own description, under
 * product_variations. A product with no variations, or a read that failed, is returned as it was.
 */
export function withVariations(product: any, variations: any): any {
  const list = Array.isArray(variations) ? variations : Array.isArray(variations?.result) ? variations.result : null;
  if (!product || typeof product !== "object" || !list?.length) return product;
  const flat = list.slice(0, FOCUS_VARIATIONS_MAX).map((v: any) => ({
    option: (Array.isArray(v?.attributes) ? v.attributes : []).map((a: any) => String(a?.option ?? "")).filter(Boolean).join(" / "),
    price: v?.price, regular_price: v?.regular_price, sale_price: v?.sale_price, stock_status: v?.stock_status,
    description: strip(String(v?.description ?? "")).slice(0, 400) || undefined,
  })).filter((v: any) => v.option);
  return flat.length ? { ...product, product_variations: flat } : product;
}
/** A variable product's id, when the read says it has variations to read. */
export function variableProductId(out: any): string | null {
  const p = itemsOf(out)[0];
  return p && Array.isArray(p.variations) && p.variations.length > 0 && p.id != null ? String(p.id) : null;
}

/** One product as the model reads it: the same keys and cuts as the turn's own product blocks. */
export function compactProduct(p: any): any { return compact(p); }

/** The list inside an adapter result: { ok, result: [...] } or an array, or one object. */
export function itemsOf(out: any): any[] {
  const r = out?.result ?? out?.data ?? out;
  if (Array.isArray(r)) return r;
  if (Array.isArray(r?.products)) return r.products;
  if (Array.isArray(r?.orders)) return r.orders;
  if (Array.isArray(r?.items)) return r.items;
  return r && typeof r === "object" && out?.ok !== false ? [r] : [];
}

export async function prefetch(i: { cues: Cues; query: string; timeoutMs: number; deps: PrefetchDeps;
  /** The product read's and the focus read's own bound (flags.productWaitMs); the general bound when absent. */
  productTimeoutMs?: number }): Promise<PrefetchResult> {
  const blocks: ContextBlock[] = [];
  const sources = new Map<string, V3Source>();
  const ms: Record<string, number> = {};
  const late: string[] = [];
  const shown: PrefetchResult["shown"] = [];
  const kHeads: PrefetchResult["knowledge"] = [];
  const timed = async <T,>(k: string, run: () => Promise<T>) => {
    const t0 = Date.now();
    const r = await withTimeout(run().catch(() => LATE as any), (k === "products" || k === "focus") && i.productTimeoutMs ? Math.max(i.timeoutMs, i.productTimeoutMs) : i.timeoutMs);
    ms[k] = Date.now() - t0;
    if (r === LATE) { late.push(k); return null; }
    return r as T;
  };
  const [kn, pr, or, fp] = await Promise.all([
    i.cues.knowledge || i.cues.products ? timed("knowledge", () => i.deps.knowledge(i.query)) : Promise.resolve(null),
    i.cues.products && i.deps.products ? timed("products", () => i.deps.products!(i.query)) : Promise.resolve(null),
    i.cues.orders && i.deps.orders ? timed("orders", () => i.deps.orders!()) : Promise.resolve(null),
    // Any question reads the product in play, not only one the product cue saw (2026-11-28, prod, Teva: "מה המחיר ?"
    // and "איפה המוצר ?" are about the lupin flour; the literal words searched the store and found nothing).
    (i.cues.products || i.cues.knowledge) && i.deps.focusProduct ? timed("focus", () => i.deps.focusProduct!()) : Promise.resolve(null),
  ]);
  // One block per knowledge source, each its own id, in the search's own order (2026-11-23, dev: the hours were the
  // eighth source of a 10,074-character context cut at 6,000 into one block, so the model never saw them).
  if (typeof kn === "string" && kn.trim()) {
    let total = 0;
    knowledgeSources(kn).forEach((k, n) => {
      if (total >= KNOWLEDGE_TOTAL) return;
      const id = `K${n + 1}`;
      // Its links decoded and whole: never a link cut mid-escape for the model to copy (2026-11-28, chanivainberger).
      const text = cutOutsideLinks(readableLinks(k.text), Math.min(KNOWLEDGE_EACH, KNOWLEDGE_TOTAL - total));
      total += text.length;
      blocks.push({ id, title: `Knowledge: ${k.title}`.slice(0, 120), text });
      sources.set(id, { id, kind: "knowledge", text: readableLinks(k.text) });
      kHeads.push({ id, title: k.title.slice(0, 40), head: k.text.replace(/\s+/g, " ").slice(0, 60) });
    });
  }
  // The product in focus first, then the products the knowledge names, then the search's (the same product once).
  // Up to three: a size or colour ask after a reply that showed several products reads each (engine.ts focusProduct).
  const focusItems = itemsOf(fp).slice(0, 3);
  const have = new Set([...focusItems, ...itemsOf(pr)].map((p: any) => String(p?.id ?? "")).filter(Boolean));
  const named = typeof kn === "string" && kn.trim() && i.deps.namedIn
    ? ((await timed("named", () => i.deps.namedIn!(kn, have))) ?? []).filter((p: any) => p?.id != null && !have.has(String(p.id))).slice(0, NAMED_MAX)
    : [];
  const seenIds = new Set([...focusItems, ...named].map((p: any) => String(p?.id ?? "")));
  [...focusItems, ...named, ...itemsOf(pr).filter((p: any) => !seenIds.has(String(p?.id ?? "")))].slice(0, 8).forEach((p: any, n: number) => {
    const id = `P${n + 1}`;
    const text = JSON.stringify(compact(p));
    blocks.push({ id, title: `Product: ${strip(p?.name ?? p?.title ?? "")}`.slice(0, 120), text: text.slice(0, 3000) });
    sources.set(id, { id, kind: "product", text });
    // Its page and slug too: a link in the reply finds its product by them (cards.ts).
    shown.push({ ref: String(p?.id ?? id), title: strip(p?.name ?? p?.title ?? ""), url: typeof p?.permalink === "string" ? p.permalink : typeof p?.url === "string" ? p.url : null, handle: typeof p?.slug === "string" ? p.slug : typeof p?.handle === "string" ? p.handle : null });
  });
  itemsOf(or).slice(0, 3).forEach((o: any, n: number) => {
    const id = `O${n + 1}`;
    const text = JSON.stringify(compact(o));
    blocks.push({ id, title: `The customer's order ${o?.number ?? o?.order_number ?? o?.id ?? ""}`.trim(), text: text.slice(0, 1800) });
    sources.set(id, { id, kind: "order", text });
  });
  // The store's words the search said her ask in (PRODUCT_QUERY_REWRITE), for the trace.
  const rewrite = [...new Set(itemsOf(pr).map((p: any) => (typeof p?.matched_term === "string" ? p.matched_term : "")).filter(Boolean))];
  const searched = i.cues.products && i.deps.products && !late.includes("products") && pr !== null ? itemsOf(pr).length : null;
  return { blocks, sources, ms, late, shown, searched, ...(searched != null ? { searchedQuery: i.query } : {}), knowledge: kHeads, focus: focusItems.length ? shown[0] ?? null : null, ...(rewrite.length ? { rewrite } : {}) };
}
