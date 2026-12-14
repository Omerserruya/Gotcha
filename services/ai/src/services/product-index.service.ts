/**
 * Product search by meaning as the main path (2026-11-30, Omer, for every organisation).
 *
 * catalog-semantic.service ranks by meaning only when the store's own search
 * found nothing, only on catalogues of 300 or fewer, from a per-process cache,
 * and never for a category ask. Seen failures: a Hebrew ask on Latin product
 * names, a transliterated name, a synonym, and a category ask over 100+
 * products answered from a fixed list.
 *
 * This keeps a persistent index per store (table product_index, one row per
 * product: its doc text, the doc's hash, its embedding, categories and a
 * price/stock snapshot) and searches it on every product ask:
 *
 *   - keyword: the store's own search (the adapter's result, in its order)
 *     plus a title / category / tag match over the index rows;
 *   - meaning: cosine of the query's embedding against every row (in process,
 *     there is no pgvector), top-k above a floor;
 *   - merged by reciprocal-rank fusion; a product whose title holds the whole
 *     query (or the query holds its whole title) stays first.
 *
 * The index is for RANKING only. The price and stock a customer is told come
 * from a live read of the shown products, done by the adapter.
 *
 * A category ask ("which X are in stock") reads the index by category and by
 * meaning, in-stock snapshot first; the adapter then reads only those products
 * live and keeps the in-stock ones. Never a whole-catalogue page.
 *
 * Behind PRODUCT_INDEX_SEARCH (default off). Generic: no store words here.
 */
import { soundFold, withFold } from "./sound-alike";
import { createHash } from "crypto";
import { prisma, readDurableSetting, writeDurableSetting } from "@chatcenter/shared";
import { generateEmbeddings, generateResponse, getMicroModel } from "./ai.service";
import { productDoc } from "./catalog-semantic.service";

/** The switch. Off unless PRODUCT_INDEX_SEARCH is on / true / 1. */
export function productIndexSearchOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return /^(on|true|1|yes)$/i.test(String(env.PRODUCT_INDEX_SEARCH ?? "").trim());
}

/** The query rewrite's own switch (default off): PRODUCT_QUERY_REWRITE on / true / 1. */
export function productRewriteOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return /^(on|true|1|yes)$/i.test(String(env.PRODUCT_QUERY_REWRITE ?? "").trim());
}
const REWRITE_MAX = 3;
/**
 * The rewrite call runs up to REWRITE_TIMEOUT_MS and fills the cache; a search waits for it only PRODUCT_QUERY_REWRITE_WAIT_MS (1200)
 * (2026-12-01, dev: the micro model is a reasoning model, 2-3 s; v3's whole product prefetch has 2.5 s). Late: this
 * read goes on without it, and the next read of the same ask (the model's own search, the next turn) has it.
 */
const REWRITE_TIMEOUT_MS = Number(process.env.PRODUCT_QUERY_REWRITE_TIMEOUT_MS || 6000);
const rewriteWaitMs = (): number => Number(process.env.PRODUCT_QUERY_REWRITE_WAIT_MS || 1200);
const REWRITE_TTL_MS = 10 * 60_000;
const VOCABULARY_MAX = 400;
const rewrites = new Map<string, { at: number; terms: string[] | null; pending: Promise<string[]> | null }>();

const BATCH = 100;
const ROWS_TTL_MS = 5 * 60_000;
const RRF_K = 60;
const MEANING_TOP_K = 20;
/** text-embedding-3-small cosine: an absolute floor, and the distance from the best hit a meaning hit may be. */
const MIN_SCORE = Number(process.env.PRODUCT_INDEX_MIN_SCORE || 0.3);
const BAND = Number(process.env.PRODUCT_INDEX_BAND || 0.12);

// ── Storage ─────────────────────────────────────────────────────────────

export interface IndexRow {
  productId: string;
  title: string;
  categories: string[];
  docText: string;
  docHash: string;
  embedding: number[];
  priceSnapshot: string | null;
  stockSnapshot: string | null;
  /** Written only where the copy columns exist. */
  copy?: ProductCopy & { copyHash: string };
  /** Read back from the copy columns (where they exist). */
  regularPrice?: string | null;
  salePrice?: string | null;
  saleFrom?: Date | string | null;
  saleTo?: Date | string | null;
  currency?: string | null;
  imageUrl?: string | null;
  variants?: CopyVariant[] | null;
  permalink?: string | null;
  copyHash?: string | null;
  refreshedAt?: Date | string | null;
}
export type IndexHash = Pick<IndexRow, "productId" | "docHash" | "priceSnapshot" | "stockSnapshot"> & { copyHash?: string | null; currency?: string | null };

/** One variant in the copy. Prices are the store's own strings; a sale counts only inside its window. */
export interface CopyVariant {
  id: string;
  title: string | null;
  price: string | null;
  regularPrice: string | null;
  salePrice: string | null;
  saleFrom: string | null;
  saleTo: string | null;
  inStock: boolean | null;
  qty: number | null;
  inventoryItemId?: string | null;
}
/** What the employee answers from (2026-12-07, Omer): prices, the sale window, currency, image, variants. */
export interface ProductCopy {
  regularPrice: string | null;
  salePrice: string | null;
  saleFrom: string | null;
  saleTo: string | null;
  currency: string | null;
  imageUrl: string | null;
  variants: CopyVariant[];
  /** The product's page: Woo permalink, Shopify onlineStoreUrl. */
  permalink?: string | null;
  /** Its other photos (the gallery after the main image, at most 4): other sides of the item, for describing it (A2). */
  images?: string[];
}

export interface IndexDb {
  list(tenantId: string, storeKey: string): Promise<IndexRow[]>;
  hashes(tenantId: string, storeKey: string): Promise<IndexHash[]>;
  upsert(tenantId: string, storeKey: string, row: IndexRow): Promise<void>;
  /** `copy` is written too when given (the copy columns exist). */
  updateSnapshots(tenantId: string, storeKey: string, productId: string, priceSnapshot: string | null, stockSnapshot: string | null, copy?: ProductCopy & { copyHash: string }): Promise<void>;
  /** Mark rows as confirmed now (refreshed_at), without changing anything else. */
  touch?(tenantId: string, storeKey: string, productIds: string[], at: Date): Promise<void>;
  remove(tenantId: string, storeKey: string, productIds: string[]): Promise<number>;
  /** A cheap fingerprint of a store's rows (count and newest update): unchanged means the cached rows still hold. */
  version?(tenantId: string, storeKey: string): Promise<string>;
}

// The ProductIndex model is new in this change and the shared Prisma client in
// this checkout was generated before it, so its delegate is reached untyped.
// Only the delegate: every where / select / data below is a plain literal.
const delegate = (): any => (prisma as any).productIndex;

export const prismaIndexDb: IndexDb = {
  async list(tenantId, storeKey) {
    const where = { tenantId, storeKey };
    const copy = (await copyColumnsReady())
      ? { regularPrice: true, salePrice: true, saleFrom: true, saleTo: true, currency: true, imageUrl: true, variants: true, copyHash: true, refreshedAt: true, ...((await columnReady("permalink")) ? { permalink: true } : {}) }
      : {};
    const select = { productId: true, title: true, categories: true, docText: true, docHash: true, embedding: true, priceSnapshot: true, stockSnapshot: true, ...copy };
    return delegate().findMany({ where, select });
  },
  async hashes(tenantId, storeKey) {
    const where = { tenantId, storeKey };
    const ready = await copyColumnsReady();
    const select = { productId: true, docHash: true, priceSnapshot: true, stockSnapshot: true, ...(ready ? { copyHash: true, currency: true } : {}) };
    return delegate().findMany({ where, select });
  },
  async upsert(tenantId, storeKey, row) {
    const where = { tenantId_storeKey_productId: { tenantId, storeKey, productId: row.productId } };
    const ready = await copyColumnsReady();
    if (ready) { await columnReady("permalink"); await columnReady("image_urls"); }
    const fields = { title: row.title, categories: row.categories, docText: row.docText, docHash: row.docHash, embedding: row.embedding, priceSnapshot: row.priceSnapshot, stockSnapshot: row.stockSnapshot, ...(ready && row.copy ? copyData(row.copy) : {}) };
    await delegate().upsert({ where, create: { tenantId, storeKey, productId: row.productId, ...fields }, update: fields });
  },
  async updateSnapshots(tenantId, storeKey, productId, priceSnapshot, stockSnapshot, copy) {
    const where = { tenantId, storeKey, productId };
    const ready = await copyColumnsReady();
    if (ready) { await columnReady("permalink"); await columnReady("image_urls"); }
    await delegate().updateMany({ where, data: { priceSnapshot, stockSnapshot, ...(ready && copy ? copyData(copy) : {}) } });
  },
  async touch(tenantId, storeKey, productIds, at) {
    if (!productIds.length || !(await copyColumnsReady())) return;
    for (let i = 0; i < productIds.length; i += 500) {
      const where = { tenantId, storeKey, productId: { in: productIds.slice(i, i + 500) } };
      await delegate().updateMany({ where, data: { refreshedAt: at } });
    }
  },
  async remove(tenantId, storeKey, productIds) {
    if (!productIds.length) return 0;
    const where = { tenantId, storeKey, productId: { in: productIds } };
    const r = await delegate().deleteMany({ where });
    return Number(r?.count ?? 0);
  },
  async version(tenantId, storeKey) {
    const where = { tenantId, storeKey };
    const r = await delegate().aggregate({ where, _count: { _all: true }, _max: { updatedAt: true } });
    const at = r?._max?.updatedAt;
    return `${Number(r?._count?._all ?? 0)}|${at instanceof Date ? at.toISOString() : String(at ?? "")}`;
  },
};

/** The copy's columns as Prisma data. refreshed_at is set by every write of the copy. */
function copyData(c: ProductCopy & { copyHash: string }) {
  const at = (x: string | null) => (x && Number.isFinite(Date.parse(x)) ? new Date(x) : null);
  return {
    regularPrice: c.regularPrice, salePrice: c.salePrice, saleFrom: at(c.saleFrom), saleTo: at(c.saleTo),
    currency: c.currency, imageUrl: c.imageUrl, variants: c.variants, copyHash: c.copyHash, refreshedAt: new Date(),
    ...(permalinkReady ? { permalink: c.permalink ?? null } : {}),
    ...(imagesReady ? { imageUrls: c.images ?? [] } : {}),
  };
}

/**
 * Whether product_index has the copy columns (migration 20261207180000_product_index_copy). Asked once per process
 * and remembered when true: a deploy that runs ahead of its migration keeps writing the old columns only.
 */
const columnState = new Map<string, { ready: boolean; at: number }>();
/** Whether product_index has this column. Remembered when true; asked again after 10 minutes when false. */
export async function columnReady(column: string): Promise<boolean> {
  const hit = columnState.get(column);
  if (hit?.ready) return true;
  if (hit && Date.now() - hit.at < 10 * 60_000) return false;
  let ready = false;
  try {
    const rows: any[] = await (prisma as any).$queryRawUnsafe(
      `SELECT 1 FROM information_schema.columns WHERE table_name = 'product_index' AND column_name = $1 LIMIT 1`, column,
    );
    ready = Array.isArray(rows) && rows.length > 0;
  } catch { ready = false; }
  columnState.set(column, { ready, at: Date.now() });
  if (column === "permalink") permalinkReady = ready;
  if (column === "image_urls") imagesReady = ready;
  return ready;
}
/** The copy columns (migration 20261207180000_product_index_copy): a deploy ahead of its migration writes the old columns only. */
export const copyColumnsReady = (): Promise<boolean> => columnReady("copy_hash");
let permalinkReady = false;
/** product_index.image_urls (migration 20261214160000_product_index_image_urls): the gallery is written once it exists. */
let imagesReady = false;
/** Test seam: set a column's state (null forgets it). */
export function _setCopyColumnsReady(v: boolean | null, column = "copy_hash"): void {
  if (v === null) columnState.delete(column); else columnState.set(column, { ready: v, at: Date.now() });
  if (column === "permalink") permalinkReady = v === true;
  if (column === "image_urls") imagesReady = v === true;
}

type Embed = (tenantId: string, inputs: string[]) => Promise<number[][]>;
const defaultEmbed: Embed = (tenantId, inputs) => generateEmbeddings({ tenantId, inputs, feature: "product_index" });

/**
 * The ask said again in the store's own words (2026-12-01, dev bridal store: "כיסוי לכתפיים" never reached the tulle
 * top or the cape; no word is shared and the meaning scores of the right products sat below the dresses'). One micro
 * call: the customer's words and the store's vocabulary in, at most REWRITE_MAX search terms out. [] when none fits.
 */
type Rewrite = (tenantId: string, ask: string, vocabulary: string[]) => Promise<string[]>;
const defaultRewrite: Rewrite = async (tenantId, ask, vocabulary) => {
  const resp = await generateResponse({
    tenantId,
    // Its own model when set (PRODUCT_QUERY_REWRITE_MODEL): a fast one keeps it inside the product read's wait.
    model: String(process.env.PRODUCT_QUERY_REWRITE_MODEL ?? "").trim() || getMicroModel(),
    maxTokens: 300,
    reasoningEffort: "minimal",
    responseFormat: { type: "json_object" },
    signal: AbortSignal.timeout(REWRITE_TIMEOUT_MS),
    metadata: { type: "product_query_rewrite" },
    messages: [
      { role: "system", content: `A shopper asked a store for something in their own words. The store's vocabulary (its category names and the words of its product titles) is below. Answer JSON {"terms": [...]}: up to ${REWRITE_MAX} short search terms, each made ONLY of words from the vocabulary, naming the kinds of products that would answer the shopper. Nothing fits: {"terms": []}. Never a word that is not in the vocabulary.` },
      { role: "user", content: `Shopper: ${ask.slice(0, 300)}\nVocabulary: ${vocabulary.join(" | ")}` },
    ],
  } as any);
  const parsed = JSON.parse(String((resp as any)?.content ?? "{}"));
  return Array.isArray(parsed?.terms) ? parsed.terms.map((t: unknown) => String(t ?? "")) : [];
};

/** Where the time of a store's last complete sync is kept (a durable setting per tenant). */
export interface CompleteMarks { read(tenantId: string, key: string): Promise<string | null>; write(tenantId: string, key: string, value: string): Promise<void> }
const durableMarks: CompleteMarks = {
  read: (tenantId, key) => readDurableSetting(tenantId, key),
  write: async (tenantId, key, value) => { await writeDurableSetting(tenantId, key, value, "product-index"); },
};

let deps: { db: IndexDb; embed: Embed; rewrite: Rewrite; marks: CompleteMarks } = { db: prismaIndexDb, embed: defaultEmbed, rewrite: defaultRewrite, marks: durableMarks };
/** Test seam: swap the storage, the embedding model and the rewrite. Call with no argument to restore. */
export function _setProductIndexDeps(d?: Partial<{ db: IndexDb; embed: Embed; rewrite: Rewrite; marks: CompleteMarks }>): void {
  deps = { db: d?.db ?? prismaIndexDb, embed: d?.embed ?? defaultEmbed, rewrite: d?.rewrite ?? defaultRewrite, marks: d?.marks ?? durableMarks };
  completeMemo.clear();
  rowsCache.clear();
  rowsPending.clear();
  queries.clear();
  queriesPending.clear();
  kicked.clear();
  rewrites.clear();
}

// ── Product facts ───────────────────────────────────────────────────────

const sha = (s: string) => createHash("sha1").update(s).digest("hex");
const nameOf = (x: any): string => (typeof x === "string" ? x : String(x?.name ?? x?.title ?? x?.value ?? ""));

export function productIdOf(p: any): string {
  return String(p?.id ?? p?.legacyResourceId ?? "").trim();
}

/** The product's categories: Woo categories, Shopify product type, and tags (a tag is often how a store groups). */
export function productCategories(p: any): string[] {
  const out = new Set<string>();
  for (const c of Array.isArray(p?.categories) ? p.categories : []) { const n = nameOf(c).trim(); if (n) out.add(n); }
  if (typeof p?.product_type === "string" && p.product_type.trim()) out.add(p.product_type.trim());
  const tags = Array.isArray(p?.tags) ? p.tags.map(nameOf) : typeof p?.tags === "string" ? p.tags.split(",") : [];
  for (const t of tags) { const n = String(t).trim(); if (n) out.add(n); }
  return [...out].slice(0, 40);
}

/** In stock, out of stock or on backorder, from a Woo or a Shopify product. */
export function stockOf(p: any): string | null {
  if (typeof p?.stock_status === "string" && p.stock_status) return p.stock_status;
  if (Array.isArray(p?.variants) && p.variants.length) {
    return p.variants.some((v: any) => v?.available === true || v?.availableForSale === true || Number(v?.inventory_quantity) > 0 || String(v?.inventory_policy ?? "") === "continue") ? "instock" : "outofstock";
  }
  return null;
}

function priceOf(p: any): string | null {
  if (p?.price != null && String(p.price) !== "") return String(p.price);
  const prices = (Array.isArray(p?.variants) ? p.variants : []).map((v: any) => Number(v?.price)).filter((n: number) => Number.isFinite(n));
  return prices.length ? String(Math.min(...prices)) : null;
}

const inStockSnap = (s: string | null) => s === "instock" || s === "onbackorder";

const str = (v: unknown): string | null => (v == null || String(v).trim() === "" ? null : String(v).trim());
const num = (v: unknown): number | null => { const n = Number(v); return v == null || v === "" || !Number.isFinite(n) ? null : n; };
/** A Woo GMT date ("2026-12-01T00:00:00", no zone) or any ISO date, as ISO; null when absent or unreadable. */
function isoDate(v: unknown): string | null {
  const s = str(v);
  if (!s) return null;
  const t = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : `${s}Z`);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}
const wooStock = (x: any): boolean | null => (typeof x?.stock_status === "string" ? x.stock_status === "instock" || x.stock_status === "onbackorder" : null);

/**
 * The copy of a product as a sync or a webhook brings it (2026-12-07): Woo (REST, with its variations in
 * `_variations` when read) or Shopify (REST webhook or our GraphQL mapping, the same field names). Shopify has no
 * sale window: a compare-at price above the price is the regular price, the price is the sale price.
 */
export function productCopy(p: any, currency: string | null = null): ProductCopy {
  const imageUrl = str(p?.image?.src) ?? str(Array.isArray(p?.images) ? p.images[0]?.src : null);
  const images = galleryOf(p, imageUrl);
  const isShopify = Array.isArray(p?.variants) && p.variants.length > 0 && !("stock_status" in (p ?? {}));
  if (isShopify) {
    const variants: CopyVariant[] = p.variants.map((v: any) => {
      const price = str(v?.price);
      const cmp = str(v?.compare_at_price);
      const onSale = price != null && cmp != null && Number(cmp) > Number(price);
      const qty = num(v?.inventory_quantity);
      const inStock = v?.available === true || v?.availableForSale === true || (qty != null && qty > 0) || String(v?.inventory_policy ?? "") === "continue"
        ? true : v?.available === false || qty != null ? false : null;
      // A product with no options has one variant Shopify titles "Default Title": kept (its inventory item maps
      // inventory events to the product), untitled, and never shown (shownVariants).
      const title = p.variants.length === 1 && /^default title$/i.test(String(v?.title ?? "").trim()) ? null : str(v?.title);
      return { id: String(v?.id ?? ""), title, price, regularPrice: onSale ? cmp : price, salePrice: onSale ? price : null, saleFrom: null, saleTo: null, inStock, qty, inventoryItemId: str(v?.inventory_item_id) };
    }).filter((v: CopyVariant) => v.id);
    const cheapest = [...variants].filter((v) => v.price != null).sort((a, b) => Number(a.price) - Number(b.price))[0];
    return { regularPrice: cheapest?.regularPrice ?? null, salePrice: cheapest?.salePrice ?? null, saleFrom: null, saleTo: null, currency, imageUrl, variants, permalink: str(p?.online_store_url), ...(images.length ? { images } : {}) };
  }
  const variants: CopyVariant[] = (Array.isArray(p?._variations) ? p._variations : []).map((v: any) => ({
    id: String(v?.id ?? ""),
    title: Array.isArray(v?.attributes) && v.attributes.length ? v.attributes.map((a: any) => str(a?.option)).filter(Boolean).join(" / ") : str(v?.name),
    price: str(v?.price),
    regularPrice: str(v?.regular_price),
    salePrice: str(v?.sale_price),
    saleFrom: isoDate(v?.date_on_sale_from_gmt ?? v?.date_on_sale_from),
    saleTo: isoDate(v?.date_on_sale_to_gmt ?? v?.date_on_sale_to),
    inStock: wooStock(v),
    qty: num(v?.stock_quantity),
  })).filter((v: CopyVariant) => v.id);
  let regularPrice = str(p?.regular_price);
  let salePrice = str(p?.sale_price);
  let saleFrom = isoDate(p?.date_on_sale_from_gmt ?? p?.date_on_sale_from);
  let saleTo = isoDate(p?.date_on_sale_to_gmt ?? p?.date_on_sale_to);
  // A variable product's own prices are empty: its "from" price is the cheapest variation's, with that variation's
  // sale and window (dev demo store, 2026-12-07: 49 regular, 19.90 on sale, said as 49 without this).
  if (!regularPrice && variants.length) {
    const cheapest = [...variants].filter((v) => v.price != null || v.regularPrice != null).sort((a, b) => Number(a.price ?? a.regularPrice) - Number(b.price ?? b.regularPrice))[0];
    regularPrice = cheapest?.regularPrice ?? cheapest?.price ?? null;
    salePrice = cheapest?.salePrice ?? null;
    saleFrom = cheapest?.saleFrom ?? null;
    saleTo = cheapest?.saleTo ?? null;
  }
  return {
    regularPrice,
    salePrice,
    saleFrom,
    saleTo,
    currency,
    imageUrl,
    variants,
    permalink: str(p?.permalink),
    ...(images.length ? { images } : {}),
  };
}

/** A product's other photos, after its main image: https links, no repeats, at most 4. */
export function galleryOf(p: any, main: string | null): string[] {
  const out: string[] = [];
  for (const im of Array.isArray(p?.images) ? p.images : []) {
    const u = str(im?.src ?? im?.url);
    if (!u || !/^https:\/\//i.test(u) || u === main || out.includes(u)) continue;
    out.push(u);
    if (out.length >= 4) break;
  }
  return out;
}

/**
 * The price a customer pays now, from the copy: the sale price only inside its window (open ends count), else the
 * regular price. An ended or a future sale is not on.
 */
export function priceNow(c: Pick<CopyVariant, "price" | "regularPrice" | "salePrice" | "saleFrom" | "saleTo">, now = Date.now()): { price: string | null; regularPrice: string | null; onSale: boolean; saleEnds: string | null } {
  const from = c.saleFrom ? Date.parse(c.saleFrom) : null;
  const to = c.saleTo ? Date.parse(c.saleTo) : null;
  const inWindow = (from == null || from <= now) && (to == null || now < to);
  const onSale = !!c.salePrice && inWindow && (c.regularPrice == null || Number(c.salePrice) < Number(c.regularPrice));
  const regular = c.regularPrice ?? c.price;
  return { price: onSale ? c.salePrice : regular, regularPrice: regular, onSale, saleEnds: onSale ? c.saleTo : null };
}

// ── Words ───────────────────────────────────────────────────────────────

/**
 * Words that carry no product meaning in an ask: question words, stock words,
 * articles and prepositions, Hebrew and English. Generic, no store's words.
 */
const STOP = new Set([
  "which", "what", "who", "do", "does", "you", "have", "has", "are", "is", "there", "any", "some", "in", "on", "of", "for", "the", "a", "an", "and", "or", "to", "with", "me", "my", "i", "we", "your", "stock", "available", "now", "currently", "show", "all", "list", "please", "sell", "kinds", "kind", "types", "type",
  "איזה", "אילו", "איזו", "מה", "יש", "לכם", "לך", "אצלכם", "במלאי", "מלאי", "זמין", "זמינים", "זמינות", "כרגע", "עכשיו", "של", "את", "עם", "על", "גם", "אני", "רוצה", "מחפש", "מחפשת", "אפשר", "בבקשה", "כל", "סוגי", "סוגים", "סוג", "מוכרים", "האם", "או", "וגם", "לי",
]);

/** Lower case, no Hebrew points, letters and digits only. */
export function normalize(text: unknown): string {
  return String(text ?? "").toLowerCase().replace(/[֑-ׇ]/g, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

/** A word's comparable stem: one Hebrew prefix letter off a long word, plural endings off (Hebrew and Latin). */
export function stem(word: string): string {
  let w = word;
  if (/^[א-ת]+$/.test(w)) {
    if (w.length > 3 && /^[והבלמשכ]/.test(w)) w = w.slice(1);
    if (w.length > 4 && /(ים|ות)$/.test(w)) w = w.slice(0, -2);
    return w;
  }
  if (w.length > 4 && /ies$/.test(w)) return `${w.slice(0, -3)}y`;
  if (w.length > 4 && /(ses|xes|ches|shes)$/.test(w)) return w.slice(0, -2);
  if (w.length > 3 && /s$/.test(w) && !/ss$/.test(w)) return w.slice(0, -1);
  return w;
}

/** The ask's content words, stemmed. */
export function contentStems(text: unknown): string[] {
  return [...new Set(normalize(text).split(" ").filter((w) => w.length >= 2 && !STOP.has(w)).map(stem))];
}

// With each Hebrew stem's sound-alike fold (sound-alike.ts): "טמי" in an ask finds "תמי" in a product's text.
const stemsOf = (text: unknown): Set<string> => new Set(withFold(normalize(text).split(" ").filter(Boolean).map(stem)));

/**
 * A word's sound across scripts (2026-11-30, NE'A: "אינפיניטי" never reached "Infinite Lip Balm", by keyword or by
 * meaning): its consonants in sound classes, vowels and silent letters dropped. Hebrew "אינפיניטי" and Latin
 * "infinite" are both N-P-N-T. Null for a word with fewer than three consonants (too weak to compare).
 */
const HE_SOUND: Record<string, string> = { "ב": "B", "ג": "G", "ד": "D", "ז": "S", "ח": "K", "ט": "T", "כ": "K", "ך": "K", "ל": "L", "מ": "M", "ם": "M", "נ": "N", "ן": "N", "ס": "S", "פ": "P", "ף": "P", "צ": "S", "ץ": "S", "ק": "K", "ר": "R", "ש": "S", "ת": "T" };
export function soundKey(word: string): string | null {
  const w = String(word ?? "").toLowerCase();
  // A vowel or silent letter leaves a gap ("-"): only letters truly side by side collapse (2026-12-01, dev bridal store:
  // "vivienne" collapsed to B-N across its vowels, too short to compare, so "ויויאן" never found VIVIENNE).
  let out = "";
  if (/^[א-ת]+$/.test(w)) {
    const ls = [...w];
    ls.forEach((ch, i) => {
      // ו is V at the start of a word, doubled (וו), or before a vowel letter (ויויאן = V-V-N); elsewhere a vowel.
      if (ch === "ו") {
        const consonant = i === 0 || ls[i + 1] === "ו" || ls[i - 1] === "ו" || /[יאה]/.test(ls[i + 1] ?? "");
        out += consonant ? "B" : "-";
        return;
      }
      out += HE_SOUND[ch] ?? "-";
    });
  } else if (/^[a-z]+$/.test(w)) {
    const t = w.replace(/ph/g, "p").replace(/ch|ck|q|c(?=[aou]|$)/g, "k").replace(/sh|c(?=[eiy])/g, "s").replace(/th/g, "t").replace(/x/g, "ks");
    const L: Record<string, string> = { b: "B", v: "B", w: "B", f: "P", p: "P", g: "G", j: "G", d: "D", t: "T", k: "K", c: "K", s: "S", z: "S", l: "L", m: "M", n: "N", r: "R" };
    for (const ch of t) out += L[ch] ?? "-";
  } else return null;
  out = out.replace(/(.)\1+/g, "$1").replace(/-/g, "");
  return out.length >= 3 ? out : null;
}
const latinSounds = (text: unknown): Set<string> => new Set(normalize(text).split(" ").filter((x) => /^[a-z]{4,}$/.test(x)).map(soundKey).filter((k): k is string => !!k));
const hebrewSounds = (words: string[]): string[] => words.filter((x) => /^[א-ת]{4,}$/.test(x)).map(soundKey).filter((k): k is string => !!k);

// ── Rows, cached briefly per process ────────────────────────────────────

/**
 * A store's rows stay in process until they change (2026-12-07, prod: the 5-minute re-read of every row and its
 * embedding cost 0.1 s at 50 products and 1.8 s at 3,200, on most turns of a quiet store). Every
 * PRODUCT_INDEX_RECHECK_MS (30 s) a cheap fingerprint (count, newest update) is compared; a sync's writes change it,
 * so the next read reloads. A store unused for an hour is dropped. A storage without a fingerprint keeps the old
 * 5-minute expiry. The raw embedding arrays are not kept: only their Float32 copies.
 */
interface Loaded { at: number; checkedAt: number; usedAt: number; version: string | null; rows: Array<IndexRow & { vec: Float32Array | null; titleStems: Set<string>; catStems: Set<string>; docStems: Set<string>; titleSounds: Set<string> }> }
const rowsCache = new Map<string, Loaded>();
const rowsPending = new Map<string, Promise<Loaded["rows"]>>();
const rk = (tenantId: string, storeKey: string) => `${tenantId}|${storeKey}`;
const recheckMs = (): number => { const n = Number(process.env.PRODUCT_INDEX_RECHECK_MS); return Number.isFinite(n) && n >= 0 ? n : 30_000; };
const ROWS_IDLE_MS = 60 * 60_000;

async function loadRows(tenantId: string, storeKey: string): Promise<Loaded["rows"]> {
  const key = rk(tenantId, storeKey);
  const hit = rowsCache.get(key);
  const now = Date.now();
  if (hit) {
    hit.usedAt = now;
    if (deps.db.version && hit.version !== null) {
      if (now - hit.checkedAt < recheckMs()) return hit.rows;
      const v = await deps.db.version(tenantId, storeKey).catch(() => null);
      if (v !== null && v === hit.version) { hit.checkedAt = now; return hit.rows; }
    } else if (now - hit.at < ROWS_TTL_MS) return hit.rows;
  }
  let p = rowsPending.get(key);
  if (!p) {
    p = fetchRows(tenantId, storeKey).finally(() => rowsPending.delete(key));
    rowsPending.set(key, p);
  }
  return p;
}

async function fetchRows(tenantId: string, storeKey: string): Promise<Loaded["rows"]> {
  // The fingerprint is read BEFORE the rows: a write in between leaves it stale, so the next check reloads.
  const version = deps.db.version ? await deps.db.version(tenantId, storeKey).catch(() => null) : null;
  const raw = await deps.db.list(tenantId, storeKey);
  const rows = raw.map((r) => ({
    ...r,
    embedding: [],
    categories: Array.isArray(r.categories) ? r.categories : [],
    vec: Array.isArray(r.embedding) && r.embedding.length ? Float32Array.from(r.embedding) : null,
    titleStems: stemsOf(r.title),
    titleSounds: latinSounds(r.title),
    catStems: stemsOf((r.categories ?? []).join(" ")),
    docStems: stemsOf(r.docText),
  }));
  const at = Date.now();
  for (const [k, v] of rowsCache) if (at - v.usedAt > ROWS_IDLE_MS) rowsCache.delete(k);
  rowsCache.set(rk(tenantId, storeKey), { at, checkedAt: at, usedAt: at, version, rows });
  return rows;
}

/**
 * Start what a search will need while the store's own search runs (2026-12-07, prod: index read, query embedding
 * and store search ran one after another): the rows and the query's embedding, into their caches. Never throws;
 * the search itself reads them and reports a failure as before.
 */
export function prepareIndexSearch(tenantId: string, storeKey: string, query: string): void {
  void loadRows(tenantId, storeKey).catch(() => undefined);
  const q = String(query ?? "").trim();
  if (q) void queryVec(tenantId, q).catch(() => undefined);
}

/** The index's own facts of these products (title, categories, doc text), in the ids' order; never price or stock. */
export async function indexedFacts(tenantId: string, storeKey: string, ids: string[]): Promise<Array<{ productId: string; title: string; categories: string[]; docText: string }>> {
  let rows: Loaded["rows"];
  try { rows = await loadRows(tenantId, storeKey); } catch { return []; }
  const byId = new Map(rows.map((r) => [r.productId, r]));
  return ids.map((id) => byId.get(String(id))).filter((r): r is NonNullable<typeof r> => !!r).map((r) => ({ productId: r.productId, title: r.title, categories: r.categories ?? [], docText: r.docText }));
}

/** How many products the store's index holds (0 = not built yet, or the table is not there). Never throws. */
export async function indexedCount(tenantId: string, storeKey: string): Promise<number> {
  try { return (await loadRows(tenantId, storeKey)).length; } catch (err: any) {
    console.warn(`[product-index] read failed: ${err?.message ?? err}`);
    return 0;
  }
}

// ── Meaning ─────────────────────────────────────────────────────────────

function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0, na = 0, nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

const queries = new Map<string, Float32Array>();
/** One embedding call per query at a time: a search started by prepareIndexSearch is awaited, not repeated. */
const queriesPending = new Map<string, Promise<Float32Array | null>>();
async function queryVec(tenantId: string, q: string): Promise<Float32Array | null> {
  const key = normalize(q);
  const hit = queries.get(key);
  if (hit) return hit;
  let p = queriesPending.get(key);
  if (!p) {
    p = (async () => {
      const [v] = await deps.embed(tenantId, [q]);
      if (!v?.length) return null;
      const f = Float32Array.from(v);
      if (queries.size > 2000) queries.clear();
      queries.set(key, f);
      return f;
    })().finally(() => queriesPending.delete(key));
    queriesPending.set(key, p);
  }
  return p;
}

/** Rows by meaning: best first, above the floor and within the band of the best. */
function meaningRank(rows: Loaded["rows"], qv: Float32Array, k = MEANING_TOP_K): Array<{ productId: string; score: number }> {
  const scored = rows.filter((r) => r.vec).map((r) => ({ productId: r.productId, score: cosine(qv, r.vec!) })).sort((a, b) => b.score - a.score);
  const top = scored[0]?.score ?? 0;
  if (top < MIN_SCORE) return [];
  return scored.filter((x) => x.score >= MIN_SCORE && x.score >= top - BAND).slice(0, k);
}

// ── Keyword over the index ──────────────────────────────────────────────

/** Rows whose title, categories or doc hold the ask's words; a title word weighs most. */
function keywordRank(rows: Loaded["rows"], words: string[], raw: string[] = []): string[] {
  if (!words.length) return [];
  // A Hebrew word that sounds like a Latin title word is that title word (a transliterated name). Its sound is read
  // from the word as written too, not only its stem (2026-12-01: "ויויאן" stemmed as "and" + "ויאן", too short).
  const sounds = [...new Set([...hebrewSounds(raw), ...hebrewSounds(words)])];
  return rows
    .map((r) => {
      let s = 0;
      for (const w0 of words) {
        const f = w0.length >= 3 ? soundFold(w0) : w0;
        const has = (set: Set<string>) => set.has(w0) || set.has(f);
        s += has(r.titleStems) ? 3 : has(r.catStems) ? 2 : has(r.docStems) ? 1 : 0;
      }
      for (const k of sounds) if (r.titleSounds.has(k)) s += 3;
      return { id: r.productId, s };
    })
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s)
    .slice(0, 50)
    .map((x) => x.id);
}

/**
 * The customer named this product: the whole query is in the title, the whole title is in the query, or every word of
 * a title of two words or more is in the query, in any order and among other words (2026-12-08, dev demo: "כמה עולה
 * טייץ Brush כיווצים? יש עליו מבצע?" is "Brush טייץ כיווצים", not "Brush טייץ מתרחב כיווצים", whose "מתרחב" was
 * not asked). Compared by word stem.
 */
export function exactTitleHit(title: string, query: string): boolean {
  const t = normalize(title), q = normalize(query);
  if (!t || !q || q.length < 3) return false;
  if (` ${t} `.includes(` ${q} `) || (t.length >= 3 && ` ${q} `.includes(` ${t} `))) return true;
  // The title's words that the query's own cleaning would keep: a stop word or a one-letter word ("v", "עם") is never
  // required of the question (2026-12-08, dev demo: "Astra טייץ v עם פס סיליקון" lost to "Astra טייץ סיליקון").
  const titleWords = meaningfulWords(t);
  if (titleWords.length < 2) return false;
  const asked = new Set(q.split(" ").filter(Boolean).map(stem));
  return titleWords.every((w) => asked.has(stem(w)));
}

/** A text's words as the query cleaning keeps them: two letters or more, no stop word. */
const meaningfulWords = (text: string): string[] => normalize(text).split(" ").filter((w) => w.length >= 2 && !STOP.has(w));

/** How specific a title is (its meaningful words): of two exact hits, the one that names more of the query comes first. */
const titleWordCount = (title: string): number => meaningfulWords(title).length;

// ── Fusion ──────────────────────────────────────────────────────────────

export type Via = "keyword" | "meaning" | "both";
export interface Ranked { productId: string; via: Via; exact: boolean; score: number }

/**
 * Reciprocal-rank fusion of ranked id lists. Exact title hits first (in the
 * order the keyword lists gave them), then the fused order. Pure: the unit the
 * tests pin.
 */
export function fuseRankings(input: {
  keywordLists: string[][];
  meaning: string[];
  exactIds?: Iterable<string>;
  limit: number;
}): Ranked[] {
  const score = new Map<string, number>();
  const kw = new Set<string>();
  const firstSeen = new Map<string, number>();
  let seq = 0;
  const add = (list: string[], isKeyword: boolean) => list.forEach((id, i) => {
    if (!id) return;
    score.set(id, (score.get(id) ?? 0) + 1 / (RRF_K + i + 1));
    if (isKeyword) kw.add(id);
    if (!firstSeen.has(id)) firstSeen.set(id, seq++);
  });
  for (const l of input.keywordLists) add(l, true);
  const mean = new Set(input.meaning.filter(Boolean));
  add(input.meaning, false);
  const exact = new Set([...(input.exactIds ?? [])].filter((id) => score.has(id)));
  const order = (a: string, b: string) => (score.get(b)! - score.get(a)!) || (firstSeen.get(a)! - firstSeen.get(b)!);
  // In the caller's order (most specific title first), then as first seen.
  const exactInput = [...(input.exactIds ?? [])];
  const exactOrdered = [...exact].sort((a, b) => (exactInput.indexOf(a) - exactInput.indexOf(b)) || (firstSeen.get(a)! - firstSeen.get(b)!));
  const rest = [...score.keys()].filter((id) => !exact.has(id)).sort(order);
  return [...exactOrdered, ...rest].slice(0, Math.max(1, input.limit)).map((id) => ({
    productId: id,
    via: kw.has(id) && mean.has(id) ? "both" : kw.has(id) ? "keyword" : "meaning",
    exact: exact.has(id),
    score: score.get(id)!,
  }));
}

/**
 * Meaning-only additions as close as what the words confirmed (2026-11-30, Teva "מולבנים": the blanched almond and
 * hazelnut came first, then a kebab spice and a baby shampoo by meaning alone). When some meaning hits are also keyword
 * hits, a meaning-only hit must score within half the band of the best of them; with none, the band rules.
 */
export function keepMeaningNearKeyword(ranked: Array<{ productId: string; score: number }>, keywordIds: Set<string>, categoriesOf: (id: string) => string[] = () => []): string[] {
  const confirmed = ranked.filter((x) => keywordIds.has(x.productId));
  if (!confirmed.length) return ranked.map((x) => x.productId);
  // Near the best word-confirmed hit (half the band below it), and in a category one of them is in: a near score alone
  // let a spice in beside the nuts.
  const floor = Math.max(...confirmed.map((x) => x.score)) - BAND / 2;
  const cats = new Set([...keywordIds].flatMap((id) => categoriesOf(id)));
  return ranked.filter((x) => keywordIds.has(x.productId) || (x.score >= floor && (!cats.size || categoriesOf(x.productId).some((c) => cats.has(c))))).map((x) => x.productId);
}

export interface HybridOpts {
  tenantId: string;
  storeKey: string;
  query: string;
  /** The store's own search result ids, in its order. */
  keywordIds: string[];
  /** Titles of the store's own results, for the exact-hit check (index rows are used otherwise). */
  keywordTitles?: Record<string, string>;
  limit?: number;
}

/**
 * Keyword AND meaning, every time, fused. Null when the store has no index
 * (the caller keeps its old path) or the index could not be read. A failed
 * query embedding leaves the keyword lists alone.
 */
export async function hybridProductSearch(opts: HybridOpts): Promise<Ranked[] | null> {
  const q = String(opts.query ?? "").trim();
  if (!q) return null;
  let rows: Loaded["rows"];
  try { rows = await loadRows(opts.tenantId, opts.storeKey); } catch (err: any) {
    console.warn(`[product-index] read failed, plain search kept: ${err?.message ?? err}`);
    return null;
  }
  if (!rows.length) return null;
  const words = contentStems(q);
  const indexKw = keywordRank(rows, words, normalize(q).split(" ").filter((w) => w.length >= 2 && !STOP.has(w)));
  let meaning: string[] = [];
  try {
    const qv = await queryVec(opts.tenantId, q);
    if (qv) {
      const catsOf = new Map(rows.map((r) => [r.productId, (r.categories ?? []).map((c) => normalize(c))]));
      meaning = keepMeaningNearKeyword(meaningRank(rows, qv), new Set([...opts.keywordIds.map(String), ...indexKw]), (id) => catsOf.get(id) ?? []);
    }
  } catch (err: any) {
    console.warn(`[product-index] query embedding failed, keyword only: ${err?.message ?? err}`);
  }
  const titleOf = new Map(rows.map((r) => [r.productId, r.title]));
  for (const [id, t] of Object.entries(opts.keywordTitles ?? {})) titleOf.set(id, t);
  // A Hebrew word that sounds like the WHOLE Latin name ("ויויאן" = VIVIENNE) is the name asked for, as an exact hit is.
  const asked = new Set(hebrewSounds(normalize(q).split(" ")));
  const soundExact = (id: string): boolean => { const r = rows.find((x) => x.productId === id); return !!r && r.titleSounds.size > 0 && normalize(r.title).split(" ").every((w) => /^[a-z]{4,}$/.test(w) && asked.has(soundKey(w) ?? "")); };
  const exactIds = [...new Set([...opts.keywordIds.map(String), ...indexKw])]
    .filter((id) => exactTitleHit(titleOf.get(id) ?? "", q) || soundExact(id))
    .sort((a, b) => titleWordCount(titleOf.get(b) ?? "") - titleWordCount(titleOf.get(a) ?? ""));
  return fuseRankings({ keywordLists: [opts.keywordIds.map(String), indexKw], meaning, exactIds, limit: opts.limit ?? 10 });
}

/**
 * The ask names one of the store's categories and nothing else ("which X are in
 * stock", "X?"): every content word is a category word of some indexed product.
 */
export async function isCategoryAsk(tenantId: string, storeKey: string, query: string): Promise<boolean> {
  const words = contentStems(query);
  if (!words.length || words.length > 3) return false;
  const rows = await loadRows(tenantId, storeKey).catch(() => [] as Loaded["rows"]);
  if (!rows.length) return false;
  const cats = new Set<string>();
  for (const r of rows) for (const c of r.catStems) cats.add(c);
  return words.every((w) => cats.has(w));
}

/**
 * A category ask's candidates: the products in a category the ask names, then
 * the products closest in meaning; in-stock snapshot first, then by meaning.
 * Ids only: the caller reads them live and keeps those in stock.
 */
const ACCESSORY_CATEGORY = /(?:^|[\s/])(?:ציוד|אביזר|אביזרים|מזון|מזונות|תוספי|תוספים|equipment|accessor\w*|supplies|food|feed)(?=[\s/]|$)/iu;
export async function categoryCandidates(opts: { tenantId: string; storeKey: string; query: string; limit?: number }): Promise<Array<{ productId: string; via: "category" | "meaning" }>> {
  const limit = Math.max(1, opts.limit ?? 20);
  let rows: Loaded["rows"];
  try { rows = await loadRows(opts.tenantId, opts.storeKey); } catch { return []; }
  if (!rows.length) return [];
  const words = contentStems(opts.query);
  const score = new Map<string, number>();
  let meaningIds: string[] = [];
  // The products whose categories hold EVERY word of the ask, when there are any (2026-12-01, dev bridal store: "which
  // evening dresses are in stock" shared "dresses" with every wedding dress and listed them as evening dresses);
  // else those holding any of its words.
  const inAny = rows.filter((r) => words.length && words.some((w) => r.catStems.has(w)));
  const inAll = inAny.filter((r) => words.every((w) => r.catStems.has(w)));
  const narrowed = inAll.length > 0 && inAll.length < inAny.length;
  const inCat = narrowed ? inAll : inAny;
  const inCatIds = new Set(inCat.map((r) => r.productId));
  try {
    const qv = await queryVec(opts.tenantId, opts.query);
    if (qv) {
      for (const r of rows) if (r.vec) score.set(r.productId, cosine(qv, r.vec));
      // The ask named a whole category: its products are the answer, nothing else is offered as one of them.
      meaningIds = narrowed ? [] : meaningRank(rows, qv).map((x) => x.productId).filter((id) => !inCatIds.has(id));
    }
  } catch (err: any) {
    console.warn(`[product-index] query embedding failed, category words only: ${err?.message ?? err}`);
  }
  const byRow = new Map(rows.map((r) => [r.productId, r]));
  /**
   * What is FOR the category, not the category itself (2026-11-30, Amazonas: "which reptiles are in stock" listed a
   * hammock and tongs before the pythons; all sit in the same category): a title that names the category with the
   * "for" prefix (ל..., "for ..."), or a product in an equipment, accessories or food category.
   */
  const forIt = (id: string): boolean => {
    const r = byRow.get(id);
    if (!r) return false;
    const t = normalize(r.title).split(" ");
    if (words.some((w) => t.some((x) => /^ל[א-ת]{3,}$/.test(x) && stem(x.slice(1)) === w))) return true;
    if (/\bfor\b/.test(normalize(r.title)) && words.some((w) => r.titleStems.has(w))) return true;
    return (r.categories ?? []).some((c) => ACCESSORY_CATEGORY.test(String(c)));
  };
  const rank = (ids: string[]) => ids.sort((a, b) =>
    (Number(inStockSnap(byRow.get(b)?.stockSnapshot ?? null)) - Number(inStockSnap(byRow.get(a)?.stockSnapshot ?? null))) ||
    (Number(forIt(a)) - Number(forIt(b))) ||
    ((score.get(b) ?? 0) - (score.get(a) ?? 0)));
  return [
    ...rank(inCat.map((r) => r.productId)).map((productId) => ({ productId, via: "category" as const })),
    ...rank(meaningIds).map((productId) => ({ productId, via: "meaning" as const })),
  ].slice(0, limit);
}

// ── A category ask's overview ───────────────────────────────────────────

export interface OverviewItem { productId: string; title: string; price: string | null; stock: string | null }
export interface OverviewGroup { path: string[]; total: number; items: OverviewItem[] }
export interface CategoryOverview { anchors: string[]; groups: OverviewGroup[] }

/**
 * The most specific category of a product inside a set of products: among its categories whose products all sit in
 * `within`, the one nested in the most of its other categories (a sub-category of a sub-category), the larger one on a
 * tie (a sales or "popular" shelf is small and seldom nested). Null when none is inside `within`.
 */
function innermost(cats: string[], members: Map<string, Set<string>>, within: Set<string>, skip: Set<string>): string | null {
  const inside = (c: string) => { const m = members.get(c); return !!m && m.size > 0 && [...m].every((id) => within.has(id)); };
  const strictlyIn = (a: string, b: string) => { const A = members.get(a)!, B = members.get(b)!; return A.size < B.size && [...A].every((id) => B.has(id)); };
  let best: { c: string; depth: number; size: number } | null = null;
  for (const c of cats) {
    if (skip.has(c) || !inside(c)) continue;
    const depth = cats.filter((d) => d !== c && members.has(d) && strictlyIn(c, d)).length;
    const size = members.get(c)!.size;
    if (!best || depth > best.depth || (depth === best.depth && size > best.size)) best = { c, depth, size };
  }
  return best?.c ?? null;
}
/** The categories that hold a product's group, widest first, for its path ("חיות אקזוטיות > לטאות"). */
function groupPath(cats: string[], group: string, members: Map<string, Set<string>>, skip: Set<string>): string[] {
  const G = members.get(group)!;
  const holds = cats.filter((c) => c !== group && !skip.has(c) && members.has(c) && [...G].every((id) => members.get(c)!.has(id)) && members.get(c)!.size > G.size);
  return [...holds.sort((a, b) => members.get(b)!.size - members.get(a)!.size), group];
}

/**
 * "Which X are in stock" over the WHOLE category, from the index alone (2026-12-02, Amazonas: "איזה זוחלים יש כרגע
 * במלאי?" read the category's newest six live, a tarantula and a hermit crab among them, or nothing when the slow store
 * was late, and the answer changed every time). Every product of the category the ask names, grouped by its own
 * sub-category, so the model sees the shelf's structure (lizards, snakes, tortoises, spiders, equipment) and lists
 * only what really is the kind asked. Ids, titles and the index's snapshots: the caller reads price and stock live
 * when the store answers in time. Null when the ask names no category, or the category holds fewer than 3 products.
 */
export async function categoryOverview(opts: { tenantId: string; storeKey: string; query: string; perGroup?: number }): Promise<CategoryOverview | null> {
  const words = contentStems(opts.query);
  if (!words.length || words.length > 3) return null;
  let rows: Loaded["rows"];
  try { rows = await loadRows(opts.tenantId, opts.storeKey); } catch { return null; }
  if (!rows.length) return null;
  const members = new Map<string, Set<string>>();
  for (const r of rows) for (const c of r.categories ?? []) { if (!members.has(c)) members.set(c, new Set()); members.get(c)!.add(r.productId); }
  const catWords = new Map([...members.keys()].map((c) => [c, stemsOf(c)]));
  // Every word of the ask is a category word (else it names a product, not a shelf).
  if (!words.every((w) => [...catWords.values()].some((s) => s.has(w)))) return null;
  const all = [...members.keys()].filter((c) => words.every((w) => catWords.get(c)!.has(w)));
  const named = all.length ? all : [...members.keys()].filter((c) => words.some((w) => catWords.get(c)!.has(w)));
  // The widest of them: a shelf inside another named one ("ציוד לזוחלים" inside "זוחלים") is a group, not an anchor.
  const inside = (a: string, b: string) => { const A = members.get(a)!, B = members.get(b)!; return A.size <= B.size && a !== b && [...A].every((id) => B.has(id)) && (A.size < B.size || a > b); };
  const anchors = named.filter((a) => !named.some((b) => inside(a, b)));
  const within = new Set<string>(anchors.flatMap((c) => [...members.get(c)!]));
  if (within.size < 3) return null;
  const skip = new Set(anchors);
  const byGroup = new Map<string, { path: string[]; rows: Loaded["rows"] }>();
  for (const r of rows) {
    if (!within.has(r.productId)) continue;
    const cats = r.categories ?? [];
    const g = innermost(cats, members, within, skip);
    const key = g ?? anchors.find((a) => cats.includes(a)) ?? anchors[0];
    if (!byGroup.has(key)) byGroup.set(key, { path: g ? groupPath(cats, g, members, skip) : [key], rows: [] });
    byGroup.get(key)!.rows.push(r);
  }
  const per = Math.max(1, opts.perGroup ?? 12);
  const groups = [...byGroup.values()].map((g) => ({
    path: g.path,
    total: g.rows.length,
    items: g.rows.filter((r) => inStockSnap(r.stockSnapshot ?? null)).slice(0, per).map((r) => ({ productId: r.productId, title: r.title, price: r.priceSnapshot ?? null, stock: r.stockSnapshot ?? null })),
  })).sort((a, b) => b.items.length - a.items.length || b.total - a.total);
  return { anchors, groups };
}

/**
 * The products in stock on the same shelf as one that is not (2026-12-02, Amazonas: the snake bedding was out of
 * stock, and three reptile substrates in stock on its own shelf were never offered). Its innermost category's other
 * products, in-stock snapshot only; the caller reads them live. [] when it has no category or none is in stock.
 */
export async function inStockSiblings(opts: { tenantId: string; storeKey: string; productId: string; limit?: number }): Promise<Array<{ productId: string; title: string; category: string }>> {
  let rows: Loaded["rows"];
  try { rows = await loadRows(opts.tenantId, opts.storeKey); } catch { return []; }
  const me = rows.find((r) => r.productId === String(opts.productId));
  if (!me || !(me.categories ?? []).length) return [];
  const members = new Map<string, Set<string>>();
  for (const r of rows) for (const c of r.categories ?? []) { if (!members.has(c)) members.set(c, new Set()); members.get(c)!.add(r.productId); }
  const everyone = new Set(rows.map((r) => r.productId));
  const shelf = innermost(me.categories, members, everyone, new Set());
  if (!shelf) return [];
  const ids = members.get(shelf)!;
  return rows.filter((r) => ids.has(r.productId) && r.productId !== me.productId && inStockSnap(r.stockSnapshot ?? null))
    .slice(0, Math.max(1, opts.limit ?? 6)).map((r) => ({ productId: r.productId, title: r.title, category: shelf }));
}

/**
 * Products like this one (2026-12-03, Omer, async parity: "similar items" on a web chat product card): in stock by the
 * index's snapshot, never the product itself, ranked by the meaning of their doc text (cosine of the embeddings) with
 * a lift for sharing one of its categories; a product that shares no category must still be close in meaning
 * (MIN_SCORE). found=false: the product is not in this store's index. The live read of price and stock is the
 * caller's (the cards read the store).
 */
export const SIMILAR_MAX = 6;
const SAME_CATEGORY_LIFT = 0.2;
export async function similarProductIds(opts: { tenantId: string; storeKey: string; productId: string; limit?: number }): Promise<{ found: boolean; ids: string[] }> {
  let rows: Loaded["rows"];
  try { rows = await loadRows(opts.tenantId, opts.storeKey); } catch { return { found: false, ids: [] }; }
  const me = rows.find((r) => r.productId === String(opts.productId));
  if (!me) return { found: false, ids: [] };
  const mine = new Set(me.categories ?? []);
  const limit = Math.min(SIMILAR_MAX, Math.max(1, opts.limit ?? SIMILAR_MAX));
  const scored = rows
    .filter((r) => r.productId !== me.productId && inStockSnap(r.stockSnapshot ?? null))
    .map((r) => {
      const meaning = me.vec && r.vec ? cosine(me.vec, r.vec) : 0;
      const shares = (r.categories ?? []).some((c) => mine.has(c));
      return { id: r.productId, shares, meaning, score: meaning + (shares ? SAME_CATEGORY_LIFT : 0) };
    })
    .filter((x) => x.shares || x.meaning >= MIN_SCORE)
    .sort((a, b) => b.score - a.score);
  return { found: true, ids: scored.slice(0, limit).map((x) => x.id) };
}

// ── Query rewrite ───────────────────────────────────────────────────────

/** The store's own words: every category name, then the words of its titles (no digits, no stop words), deduped. */
export function storeVocabulary(rows: Array<{ title: string; categories?: string[] | null }>): string[] {
  const out = new Set<string>();
  for (const r of rows) for (const c of r.categories ?? []) { const n = normalize(c); if (n) out.add(n); }
  for (const r of rows) for (const w of normalize(r.title).split(" ")) if (w.length >= 2 && !/\d/.test(w) && !STOP.has(w)) out.add(w);
  return [...out].slice(0, VOCABULARY_MAX);
}

/**
 * Products found by the ask said again in the store's words: the terms (each kept only when every one of its words is
 * in the store's vocabulary, so a term never names what the store does not sell), and per term the products whose
 * title or category hold its words. Never throws: a failed or slow rewrite is no terms.
 */
export async function rewrittenMatches(opts: { tenantId: string; storeKey: string; query: string; perTerm?: number }): Promise<{ terms: string[]; hits: Array<{ productId: string; term: string }> }> {
  const none = { terms: [] as string[], hits: [] as Array<{ productId: string; term: string }> };
  const q = String(opts.query ?? "").trim();
  if (!q) return none;
  let rows: Loaded["rows"];
  try { rows = await loadRows(opts.tenantId, opts.storeKey); } catch { return none; }
  if (!rows.length) return none;
  const vocabulary = storeVocabulary(rows);
  const vocabWords = new Set(vocabulary.flatMap((v) => v.split(" ")));
  const key = `${opts.tenantId}|${opts.storeKey}|${normalize(q)}`;
  let entry = rewrites.get(key);
  if (!entry || Date.now() - entry.at > REWRITE_TTL_MS) {
    const asked = normalize(q);
    const fresh: { at: number; terms: string[] | null; pending: Promise<string[]> | null } = { at: Date.now(), terms: null, pending: null };
    fresh.pending = deps.rewrite(opts.tenantId, q, vocabulary)
      .then((raw) => [...new Set(raw.map(normalize))].filter((t) => t && t !== asked && t.split(" ").every((w) => vocabWords.has(w))).slice(0, REWRITE_MAX))
      .catch((err: any) => { console.warn(`[product-index] query rewrite failed: ${err?.message ?? err}`); return [] as string[]; })
      .then((kept) => { fresh.terms = kept; fresh.pending = null; return kept; });
    if (rewrites.size > 500) rewrites.clear();
    rewrites.set(key, fresh);
    entry = fresh;
  }
  const termsNow = entry.terms ?? (entry.pending
    ? await Promise.race([entry.pending, new Promise<null>((r) => setTimeout(() => r(null), rewriteWaitMs()).unref?.())])
    : []);
  if (termsNow === null) { console.log(`[product-index] query rewrite late (over ${rewriteWaitMs()} ms): this read goes on without it`); return none; }
  const per = Math.max(1, opts.perTerm ?? 3);
  const seen = new Set<string>();
  const hits: Array<{ productId: string; term: string }> = [];
  for (const term of termsNow) {
    const words = [...new Set(term.split(" ").map(stem))];
    rows
      .map((r) => ({ id: r.productId, s: words.filter((w) => r.titleStems.has(w)).length * 2 + words.filter((w) => r.catStems.has(w)).length }))
      .filter((x) => x.s > 0 && !seen.has(x.id))
      .sort((a, b) => b.s - a.s)
      .slice(0, per)
      .forEach((x) => { seen.add(x.id); hits.push({ productId: x.id, term }); });
  }
  return { terms: termsNow, hits };
}

// ── Sync ────────────────────────────────────────────────────────────────

export interface SyncResult { total: number; embedded: number; unchanged: number; snapshots: number; removed: number }

/**
 * Bring a store's index up to date with these products. Re-embeds only rows
 * whose doc text changed (docHash), refreshes the price/stock snapshot of the
 * others when it moved, and, when the listing is COMPLETE, removes the rows of
 * products no longer in it. An incomplete listing (a read cut short) never
 * deletes.
 */
export async function syncProductIndex(opts: { tenantId: string; storeKey: string; products: any[]; complete: boolean; currency?: string | null }): Promise<SyncResult> {
  const { tenantId, storeKey } = opts;
  const withCopy = deps.db === prismaIndexDb ? await copyColumnsReady() : true;
  const existing = new Map((await deps.db.hashes(tenantId, storeKey)).map((h) => [h.productId, h]));
  const seen = new Set<string>();
  const todo: IndexRow[] = [];
  /** Unchanged rows this read confirmed: their refreshed_at moves, nothing else. */
  const confirmed: string[] = [];
  const res: SyncResult = { total: 0, embedded: 0, unchanged: 0, snapshots: 0, removed: 0 };
  for (const p of opts.products) {
    const productId = productIdOf(p);
    if (!productId || seen.has(productId)) continue;
    seen.add(productId);
    const docText = productDoc(p);
    if (!docText) continue;
    const docHash = sha(docText);
    const priceSnapshot = priceOf(p), stockSnapshot = stockOf(p);
    const had = existing.get(productId);
    // A webhook brings no currency: the row's own is kept.
    const copy = withCopy ? (() => { const c = productCopy(p, opts.currency ?? had?.currency ?? null); return { ...c, copyHash: sha(JSON.stringify(c)) }; })() : undefined;
    if (had && had.docHash === docHash) {
      res.unchanged++;
      if (had.priceSnapshot !== priceSnapshot || had.stockSnapshot !== stockSnapshot || (copy && had.copyHash !== undefined && had.copyHash !== copy.copyHash)) {
        await deps.db.updateSnapshots(tenantId, storeKey, productId, priceSnapshot, stockSnapshot, copy);
        res.snapshots++;
      } else if (copy) {
        confirmed.push(productId);
      }
      continue;
    }
    todo.push({ productId, title: String(p?.name ?? p?.title ?? ""), categories: productCategories(p), docText, docHash, embedding: [], priceSnapshot, stockSnapshot, ...(copy ? { copy } : {}) });
  }
  for (let i = 0; i < todo.length; i += BATCH) {
    const part = todo.slice(i, i + BATCH);
    const vecs = await deps.embed(tenantId, part.map((x) => x.docText));
    for (let k = 0; k < part.length; k++) {
      if (!vecs[k]?.length) continue;
      await deps.db.upsert(tenantId, storeKey, { ...part[k], embedding: vecs[k] });
      res.embedded++;
    }
  }
  if (confirmed.length && deps.db.touch) await deps.db.touch(tenantId, storeKey, confirmed, new Date());
  if (opts.complete) {
    const gone = [...existing.keys()].filter((id) => !seen.has(id));
    res.removed = await deps.db.remove(tenantId, storeKey, gone);
    // The copy is complete now only when every product of the listing was written (an embedding that failed leaves
    // a product out) and the copy columns exist.
    if (withCopy && res.embedded === todo.length) await markCopyComplete(tenantId, storeKey).catch(() => undefined);
  }
  res.total = seen.size;
  // A store in use is read again now, off the turn, so its next search does not pay the reload.
  const wasLoaded = rowsCache.has(rk(tenantId, storeKey));
  rowsCache.delete(rk(tenantId, storeKey));
  if (wasLoaded) void loadRows(tenantId, storeKey).catch(() => undefined);
  console.log(`[product-index] sync store=${storeKey.slice(0, 60)} total=${res.total} embedded=${res.embedded} unchanged=${res.unchanged} snapshots=${res.snapshots} removed=${res.removed} complete=${opts.complete}`);
  return res;
}

/**
 * One product, as a product webhook would send it (created / updated /
 * deleted). A product no longer published or active is removed. The webhook
 * wiring itself is not built yet; this is its entry point.
 */
export async function upsertIndexedProduct(opts: { tenantId: string; storeKey: string; product: any; currency?: string | null }): Promise<"embedded" | "unchanged" | "removed" | "skipped"> {
  const id = productIdOf(opts.product);
  if (!id) return "skipped";
  const status = String(opts.product?.status ?? "publish").toLowerCase();
  if (!(status === "publish" || status === "active") || opts.product?.catalog_visibility === "hidden") {
    return (await removeIndexedProduct({ tenantId: opts.tenantId, storeKey: opts.storeKey, productId: id })) ? "removed" : "skipped";
  }
  const r = await syncProductIndex({ tenantId: opts.tenantId, storeKey: opts.storeKey, products: [opts.product], complete: false, currency: opts.currency ?? null });
  return r.embedded ? "embedded" : "unchanged";
}

/** The indexed products that hold this Shopify inventory item (an inventory_levels/update), in this store only. */
export async function productIdsByInventoryItem(tenantId: string, storeKey: string, inventoryItemId: string): Promise<string[]> {
  if (!/^\d{1,20}$/.test(String(inventoryItemId)) || !(await copyColumnsReady())) return [];
  const rows: any[] = await (prisma as any).$queryRawUnsafe(
    `SELECT product_id FROM product_index WHERE tenant_id = $1 AND store_key = $2 AND variants @> $3::jsonb LIMIT 5`,
    tenantId, storeKey, JSON.stringify([{ inventoryItemId: String(inventoryItemId) }]),
  );
  return rows.map((r) => String(r.product_id));
}

export async function removeIndexedProduct(opts: { tenantId: string; storeKey: string; productId: string }): Promise<number> {
  const n = await deps.db.remove(opts.tenantId, opts.storeKey, [String(opts.productId)]);
  rowsCache.delete(rk(opts.tenantId, opts.storeKey));
  return n;
}

// ── First build off the turn ────────────────────────────────────────────

const kicked = new Map<string, number>();
const KICK_COOLDOWN_MS = 60 * 60_000;
/**
 * A store with no index yet: build it in the background (once an hour per
 * process at most) from the adapter's full catalogue read. The customer's turn
 * never waits: it keeps the old search path this time.
 */
export function kickIndexBuild(tenantId: string, storeKey: string, read: () => Promise<{ products: any[]; complete: boolean } | null>): void {
  const key = rk(tenantId, storeKey);
  const at = kicked.get(key);
  if (at && Date.now() - at < KICK_COOLDOWN_MS) return;
  kicked.set(key, Date.now());
  void (async () => {
    const got = await read();
    if (!got?.products.length) return;
    await syncProductIndex({ tenantId, storeKey, products: got.products, complete: got.complete });
  })().catch((err: any) => console.warn(`[product-index] first build failed store=${storeKey.slice(0, 60)}: ${err?.message ?? err}`));
}

// ── Answers from the copy (2026-12-07, Omer) ────────────────────────────

/**
 * Whether this read is answered from the copy: PRODUCT_COPY_ANSWERS on for its tenant AND a read for the model or the
 * customer (accessScope "customer"). Internal reads, or reads that name no scope, get the store's whole product
 * (2026-12-08, dev demo: the cross-sell after add-to-cart read its anchor from the copy, which carries no linked
 * products and no category ids, and found nothing).
 */
export function copyAnswersFor(ctx: { tenantId?: unknown; accessScope?: unknown } | null | undefined): boolean {
  return !!ctx?.tenantId && ctx.accessScope === "customer" && productCopyAnswersOn(String(ctx.tenantId));
}

/** The variants worth showing: none for a product whose only variant is untitled (Shopify's "Default Title"). */
export function shownVariants(variants: CopyVariant[] | null | undefined): CopyVariant[] {
  const list = Array.isArray(variants) ? variants : [];
  return list.length === 1 && !list[0].title ? [] : list;
}

/**
 * The switch: the employee's product answers (price, stock, promotions) from the copy. PRODUCT_COPY_ANSWERS: "on" for
 * every tenant; a comma-separated list of tenant ids for those tenants only (a check on one tenant first); unset or
 * anything else, off.
 */
export function productCopyAnswersOn(tenantId?: string | null, env: NodeJS.ProcessEnv = process.env): boolean {
  const v = String(env.PRODUCT_COPY_ANSWERS ?? "").trim();
  if (/^(on|true|1|yes)$/i.test(v)) return true;
  if (!v || !tenantId) return false;
  return v.split(",").map((x) => x.trim()).filter(Boolean).includes(String(tenantId));
}
/** A row older than this (no sync and no webhook confirmed it) is read live instead: PRODUCT_COPY_FRESH_MS, 6 hours. */
export function copyFreshMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.PRODUCT_COPY_FRESH_MS);
  return Number.isFinite(n) && n > 0 ? n : 6 * 60 * 60_000;
}

const iso = (d: Date | string | null | undefined): string | null => (d == null ? null : d instanceof Date ? d.toISOString() : String(d));

// ─── A complete, fresh copy (2026-12-09) ─────────────────────
//
// A turn's product prefetch stops at the copy when the copy holds the WHOLE store and is fresh: a product it does not
// find is not in the store, so the live search chain (category check, searches, a full page) would only cost the turn
// its wait (Smoovee, prod 2026-12-09: a copy miss went on to 9.4 s of store reads, over the 8 s cap). The model's own
// search still reads the store. "Whole" = the last complete sync wrote every product; "fresh" = within copyFreshMs.

const COMPLETE_MEMO_MS = 60_000;
const completeMemo = new Map<string, { at: number; value: string | null }>();
const completeKey = (storeKey: string) => `productCopyComplete:${createHash("sha1").update(storeKey).digest("hex").slice(0, 16)}`;

/** Record that the store's copy was just written in full. */
export async function markCopyComplete(tenantId: string, storeKey: string, at = new Date()): Promise<void> {
  const value = at.toISOString();
  await deps.marks.write(tenantId, completeKey(storeKey), value);
  completeMemo.set(rk(tenantId, storeKey), { at: Date.now(), value });
}

/** Is the copy the whole store, synced within copyFreshMs? Unreadable: no (the live path stays). */
export async function copyCompleteAndFresh(tenantId: string, storeKey: string, now = Date.now()): Promise<boolean> {
  const k = rk(tenantId, storeKey);
  let hit = completeMemo.get(k);
  if (!hit || Date.now() - hit.at > COMPLETE_MEMO_MS) {
    const value = await deps.marks.read(tenantId, completeKey(storeKey)).catch(() => null);
    hit = { at: Date.now(), value };
    completeMemo.set(k, hit);
  }
  const at = Date.parse(String(hit.value ?? ""));
  return Number.isFinite(at) && now - at <= copyFreshMs();
}

/** A row the copy can answer for: the copy was written, and confirmed within copyFreshMs. */
export function copyIsFresh(row: Pick<IndexRow, "copyHash" | "refreshedAt">, now = Date.now()): boolean {
  if (!row.copyHash || !row.refreshedAt) return false;
  const at = Date.parse(iso(row.refreshedAt) ?? "");
  return Number.isFinite(at) && now - at <= copyFreshMs();
}

/** A Woo-shaped product from the copy: the price said now (a sale only inside its window), stock, image, link. */
export function copyAsWooProduct(r: IndexRow, now = Date.now()): any {
  const n = priceNow({ price: r.priceSnapshot, regularPrice: r.regularPrice ?? null, salePrice: r.salePrice ?? null, saleFrom: iso(r.saleFrom), saleTo: iso(r.saleTo) }, now);
  const variants = shownVariants(r.variants);
  return {
    id: /^\d+$/.test(r.productId) ? Number(r.productId) : r.productId,
    name: r.title,
    // Only published, visible products are in the copy (upsertIndexedProduct removes the rest): the card builder
    // reads these two.
    status: "publish",
    catalog_visibility: "visible",
    permalink: r.permalink ?? null,
    type: variants.length ? "variable" : "simple",
    price: n.price ?? r.priceSnapshot,
    regular_price: n.regularPrice ?? "",
    sale_price: n.onSale ? n.price : "",
    on_sale: n.onSale,
    ...(n.saleEnds ? { date_on_sale_to_gmt: n.saleEnds.replace(/\.\d{3}Z$/, "") } : {}),
    stock_status: r.stockSnapshot ?? null,
    images: r.imageUrl ? [{ src: r.imageUrl }] : [],
    categories: (r.categories ?? []).map((name) => ({ name })),
    short_description: String(r.docText ?? "").slice(0, 600),
    ...(variants.length ? {
      variations_detail: variants.map((v) => {
        const vn = priceNow(v, now);
        return { id: v.id, title: v.title, price: vn.price, regular_price: vn.regularPrice, on_sale: vn.onSale, ...(vn.saleEnds ? { sale_ends: vn.saleEnds } : {}), in_stock: v.inStock, ...(v.qty != null ? { stock_quantity: v.qty } : {}) };
      }),
    } : {}),
    ...(r.currency ? { currency: r.currency } : {}),
    from_copy: true,
    copy_refreshed_at: iso(r.refreshedAt),
  };
}

/** A Shopify-shaped product (as mapGraphQLProduct) from the copy. Shopify's sale is a compare-at price, no window. */
export function copyAsShopifyProduct(r: IndexRow, now = Date.now()): any {
  const variants = shownVariants(r.variants).map((v) => {
    const vn = priceNow(v, now);
    return { id: v.id, title: v.title, price: vn.price, compare_at_price: vn.onSale ? vn.regularPrice : null, available: v.inStock === true, inventory_quantity: v.qty };
  });
  const handle = (() => { try { return r.permalink ? decodeURIComponent(new URL(r.permalink).pathname.split("/products/")[1]?.split("/")[0] ?? "") || null : null; } catch { return null; } })();
  return {
    id: r.productId,
    title: r.title,
    handle,
    status: "active",
    online_store_url: r.permalink ?? null,
    tags: r.categories ?? [],
    image: r.imageUrl ? { src: r.imageUrl } : null,
    images: r.imageUrl ? [{ src: r.imageUrl }] : [],
    variants,
    ...(r.currency ? { currency: r.currency } : {}),
    from_copy: true,
    copy_refreshed_at: iso(r.refreshedAt),
  };
}

/**
 * These products from the copy, in the ids' order, for the ones it can answer for; the rest are `stale` (no row, no
 * copy, older than copyFreshMs, or a Shopify product with no page): the caller reads those live.
 */
export async function copiedProducts(opts: { tenantId: string; storeKey: string; ids: string[]; platform: "woo" | "shopify"; now?: number }): Promise<{ products: Map<string, any>; stale: string[] }> {
  const products = new Map<string, any>();
  let rows: Loaded["rows"] = [];
  try { rows = await loadRows(opts.tenantId, opts.storeKey); } catch { return { products, stale: opts.ids.map(String) }; }
  const byId = new Map(rows.map((r) => [r.productId, r]));
  const now = opts.now ?? Date.now();
  const stale: string[] = [];
  for (const id of opts.ids.map(String)) {
    const r = byId.get(id);
    if (!r || !copyIsFresh(r, now) || (opts.platform === "shopify" && !r.permalink)) { stale.push(id); continue; }
    products.set(id, opts.platform === "woo" ? copyAsWooProduct(r, now) : copyAsShopifyProduct(r, now));
  }
  return { products, stale };
}

/**
 * The store's products on sale now, from the copy (the promotions source, PRODUCT_COPY_ANSWERS): a product counts when
 * its own sale or any variant's is inside its window. Fresh rows only; null when the copy holds no fresh row for this
 * store (the caller reads live).
 */
export async function copiedOnSale(opts: { tenantId: string; storeKey: string; limit: number; platform: "woo" | "shopify"; now?: number }): Promise<any[] | null> {
  let rows: Loaded["rows"] = [];
  try { rows = await loadRows(opts.tenantId, opts.storeKey); } catch { return null; }
  const now = opts.now ?? Date.now();
  const fresh = rows.filter((r) => copyIsFresh(r, now) && (opts.platform === "woo" || r.permalink));
  if (!fresh.length) return null;
  const saleOf = (r: IndexRow): number => {
    const own = priceNow({ price: r.priceSnapshot, regularPrice: r.regularPrice ?? null, salePrice: r.salePrice ?? null, saleFrom: iso(r.saleFrom), saleTo: iso(r.saleTo) }, now);
    const offs = [own, ...shownVariants(r.variants).map((v) => priceNow(v, now))]
      .filter((n) => n.onSale && Number(n.regularPrice) > 0)
      .map((n) => 1 - Number(n.price) / Number(n.regularPrice));
    return offs.length ? Math.max(...offs) : 0;
  };
  const inStock = (r: IndexRow) => r.stockSnapshot !== "outofstock";
  return fresh
    .map((r) => ({ r, off: saleOf(r) }))
    .filter((x) => x.off > 0 && inStock(x.r))
    .sort((a, b) => b.off - a.off || a.r.title.localeCompare(b.r.title))
    .slice(0, Math.max(1, opts.limit))
    .map((x) => (opts.platform === "woo" ? copyAsWooProduct(x.r, now) : copyAsShopifyProduct(x.r, now)));
}
