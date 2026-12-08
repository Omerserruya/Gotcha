/**
 * The studio's products screen ("מוצרים", 2026-12-07) on top of the product index (product-index.service):
 * a tenant's indexed products listed and searched by keyword, and a sync of this tenant's store on request.
 *
 *   - The list reads product_index rows of the tenant's connected store only (tenant id and store key in
 *     the query). The search is keywords over title, categories and tags: no embedding, no AI cost.
 *   - A sync on request runs the same per-store sync as the 4-hour tick (syncAllProductIndexes) for this
 *     tenant only, in the background. One at a time per tenant, and at most one start per 10 minutes.
 *     Its state is kept in Redis and read back by the list, so the screen polls GET.
 *
 * Where the copy columns exist (2026-12-07) each item also carries the copy: regular price, the sale price only while
 * its window is open (priceNow), when it ends, the image, the row's currency (else the connection's), and up to 50
 * variants. Before that migration those fields are null and variants empty.
 */
import { prisma, getRedis, SHOPIFY_OPERATION } from "@chatcenter/shared";
import { loadConnection } from "./connectors/integration-framework";
import { normalize, stem, priceNow, copyColumnsReady, type CopyVariant } from "./product-index.service";
import { syncAllProductIndexes, type IndexSyncDeps } from "./product-index-sync.service";

export const PRODUCTS_PAGE_SIZE = 50;
export const SYNC_MIN_GAP_SECONDS = 10 * 60;
/** A lock older than this is a process that died mid-sync; the lock expires on its own. */
const SYNC_LOCK_SECONDS = 60 * 60;
const STORE_SLUGS = ["shopify", "woocommerce"] as const;
type StoreSlug = (typeof STORE_SLUGS)[number];

export interface ScreenRow {
  productId: string;
  title: string;
  categories: string[];
  priceSnapshot: string | null;
  stockSnapshot: string | null;
  updatedAt: Date;
  regularPrice?: string | null;
  salePrice?: string | null;
  saleFrom?: Date | string | null;
  saleTo?: Date | string | null;
  currency?: string | null;
  imageUrl?: string | null;
  variants?: CopyVariant[] | null;
}

export const SCREEN_VARIANTS_MAX = 50;
const isoOf = (d: Date | string | null | undefined): string | null => (d == null ? null : d instanceof Date ? d.toISOString() : String(d));

/** The copy fields of one screen item, a sale only while its window is open. */
export function screenCopy(r: ScreenRow, fallbackCurrency: string | null, now = Date.now()) {
  const n = priceNow({ price: r.priceSnapshot, regularPrice: r.regularPrice ?? null, salePrice: r.salePrice ?? null, saleFrom: isoOf(r.saleFrom), saleTo: isoOf(r.saleTo) }, now);
  const hasCopy = r.regularPrice != null || r.salePrice != null;
  return {
    regularPrice: hasCopy ? n.regularPrice : null,
    salePrice: n.onSale ? n.price : null,
    saleTo: n.onSale ? n.saleEnds : null,
    imageUrl: r.imageUrl ?? null,
    currency: r.currency ?? fallbackCurrency,
    variants: (Array.isArray(r.variants) ? r.variants : []).slice(0, SCREEN_VARIANTS_MAX).map((v) => {
      const vn = priceNow(v, now);
      return { title: v.title ?? null, price: vn.regularPrice, salePrice: vn.onSale ? vn.price : null, inStock: v.inStock ?? null, qty: v.qty ?? null };
    }),
  };
}

export interface TenantStore { slug: StoreSlug; storeKey: string; currency: string | null }

export interface ScreenDeps {
  load?: typeof loadConnection;
  rows?: (tenantId: string, storeKey: string) => Promise<ScreenRow[]>;
  sync?: IndexSyncDeps;
}

const lockKey = (t: string) => `product_index_sync:lock:${t}`;
const gapKey = (t: string) => `product_index_sync:gap:${t}`;
const statusKey = (t: string) => `product_index_sync:status:${t}`;

/** The index key of the tenant's connected store, as the sync writes it (Shopify first). Null when none. */
export async function tenantStore(tenantId: string, deps: ScreenDeps = {}): Promise<TenantStore | null> {
  const load = deps.load ?? loadConnection;
  for (const slug of STORE_SLUGS) {
    const conn = await load({ tenantId, slug, ...(slug === "shopify" ? { capability: SHOPIFY_OPERATION.CATALOG } : {}) }).catch(() => null);
    if (!conn) continue;
    const config = conn.config ?? {};
    const creds = conn.credentials ?? {};
    const currency = typeof config.currency === "string" && /^[A-Z]{3}$/.test(config.currency) ? config.currency : null;
    if (slug === "shopify") {
      const shop = config.shopDomain || creds.shopDomain;
      if (shop) return { slug, storeKey: `shopify:${shop}`, currency };
      continue;
    }
    const storeUrl = String(config.storeUrl || creds.storeUrl || creds.store_url || "").replace(/\/$/, "");
    if (!storeUrl) continue;
    const { wooIndexStoreKey, productLanguage } = await import("./connectors/woocommerce.adapter");
    return { slug, storeKey: wooIndexStoreKey(storeUrl, productLanguage({}, config)), currency };
  }
  return null;
}

const defaultRows = async (tenantId: string, storeKey: string): Promise<ScreenRow[]> => {
  const where = { tenantId, storeKey };
  const copy = (await copyColumnsReady()) ? { regularPrice: true, salePrice: true, saleFrom: true, saleTo: true, currency: true, imageUrl: true, variants: true } : {};
  const select = { productId: true, title: true, categories: true, priceSnapshot: true, stockSnapshot: true, updatedAt: true, ...copy };
  return (prisma as any).productIndex.findMany({ where, select });
};

const stems = (text: string): string[] => normalize(text).split(" ").filter(Boolean).map(stem);

/** Every word of the query is in the title or a category/tag, as a word stem or inside a word. */
export function matchesQuery(row: Pick<ScreenRow, "title" | "categories">, q: string): boolean {
  const words = stems(q);
  if (!words.length) return true;
  const hay = normalize(`${row.title} ${(row.categories ?? []).join(" ")}`);
  const hayStems = new Set(hay.split(" ").filter(Boolean).map(stem));
  return words.every((w) => hayStems.has(w) || hay.includes(w));
}

const encodeCursor = (n: number) => Buffer.from(String(n)).toString("base64url");
function decodeCursor(c: unknown): number {
  if (typeof c !== "string" || !c) return 0;
  const n = Number(Buffer.from(c, "base64url").toString("utf8"));
  return Number.isInteger(n) && n > 0 ? n : 0;
}

export interface SyncState { state: "idle" | "running" | "failed"; startedAt: string | null; finishedAt: string | null; error?: string }

async function readSyncState(tenantId: string): Promise<SyncState & { lastSyncedAt: string | null }> {
  const raw = await getRedis().get(statusKey(tenantId)).catch(() => null);
  let s: any = null;
  try { s = raw ? JSON.parse(raw) : null; } catch { s = null; }
  return {
    state: s?.state === "running" || s?.state === "failed" ? s.state : "idle",
    startedAt: s?.startedAt ?? null,
    finishedAt: s?.finishedAt ?? null,
    ...(s?.error ? { error: String(s.error) } : {}),
    lastSyncedAt: s?.lastSyncedAt ?? null,
  };
}

export async function listIndexedProducts(opts: { tenantId: string; q?: unknown; cursor?: unknown }, deps: ScreenDeps = {}) {
  const store = await tenantStore(opts.tenantId, deps);
  const { lastSyncedAt, ...sync } = await readSyncState(opts.tenantId);
  if (!store) return { total: 0, lastSyncedAt, store: null, sync, items: [], nextCursor: null };
  let rows: ScreenRow[] = [];
  try { rows = await (deps.rows ?? defaultRows)(opts.tenantId, store.storeKey); } catch (err: any) {
    // The table is missing where its migration is not applied: an empty catalogue, not an error.
    console.warn(`[products-screen] read failed tenant=${opts.tenantId}: ${err?.message ?? err}`);
  }
  const q = typeof opts.q === "string" ? opts.q.trim().slice(0, 200) : "";
  const hits = (q ? rows.filter((r) => matchesQuery(r, q)) : rows).sort((a, b) => a.title.localeCompare(b.title) || a.productId.localeCompare(b.productId));
  const from = decodeCursor(opts.cursor);
  const page = hits.slice(from, from + PRODUCTS_PAGE_SIZE);
  const newest = rows.reduce<Date | null>((m, r) => (r.updatedAt && (!m || r.updatedAt > m) ? r.updatedAt : m), null);
  return {
    total: hits.length,
    lastSyncedAt: lastSyncedAt ?? newest?.toISOString() ?? null,
    store: { slug: store.slug },
    sync,
    items: page.map((r) => ({
      id: r.productId,
      title: r.title,
      price: r.priceSnapshot,
      ...screenCopy(r, store.currency),
      inStock: r.stockSnapshot === "instock" || r.stockSnapshot === "onbackorder" ? true : r.stockSnapshot ? false : null,
      categories: r.categories ?? [],
      updatedAt: r.updatedAt?.toISOString?.() ?? null,
    })),
    nextCursor: from + PRODUCTS_PAGE_SIZE < hits.length ? encodeCursor(from + PRODUCTS_PAGE_SIZE) : null,
  };
}

export type StartResult =
  | { started: true }
  | { started: false; error: "no_store" }
  | { started: false; error: "rate_limited"; reason: "running" | "too_soon"; retryAfter: number };

/**
 * Start a sync of this tenant's store in the background. The lock (one at a time) is taken first, then the
 * 10-minute gap; both are atomic SET NX, so two clicks cannot both start one.
 */
export async function startTenantProductSync(tenantId: string, deps: ScreenDeps = {}): Promise<StartResult & { done?: Promise<void> }> {
  const store = await tenantStore(tenantId, deps);
  if (!store) return { started: false, error: "no_store" };
  const redis = getRedis();
  const startedAt = new Date().toISOString();
  if (!(await redis.set(lockKey(tenantId), startedAt, "EX", SYNC_LOCK_SECONDS, "NX"))) {
    return { started: false, error: "rate_limited", reason: "running", retryAfter: 60 };
  }
  if (!(await redis.set(gapKey(tenantId), startedAt, "EX", SYNC_MIN_GAP_SECONDS, "NX"))) {
    await redis.del(lockKey(tenantId));
    const ttl = Number(await redis.ttl(gapKey(tenantId)).catch(() => -1));
    return { started: false, error: "rate_limited", reason: "too_soon", retryAfter: ttl > 0 ? ttl : SYNC_MIN_GAP_SECONDS };
  }
  const prev = await readSyncState(tenantId);
  const write = (s: Record<string, unknown>) => redis.set(statusKey(tenantId), JSON.stringify(s)).catch(() => undefined);
  await write({ state: "running", startedAt, finishedAt: null, lastSyncedAt: prev.lastSyncedAt });
  const done = (async () => {
    try {
      const [r] = await syncAllProductIndexes({ ...(deps.sync ?? {}), stores: async () => [{ tenantId, slug: store.slug }] });
      const finishedAt = new Date().toISOString();
      if (r?.result) await write({ state: "idle", startedAt, finishedAt, lastSyncedAt: finishedAt });
      else await write({ state: "failed", startedAt, finishedAt, error: "sync_failed", lastSyncedAt: prev.lastSyncedAt });
    } catch (err: any) {
      console.warn(`[products-screen] sync tenant=${tenantId} failed: ${err?.message ?? err}`);
      await write({ state: "failed", startedAt, finishedAt: new Date().toISOString(), error: "sync_failed", lastSyncedAt: prev.lastSyncedAt });
    } finally {
      await redis.del(lockKey(tenantId)).catch(() => undefined);
    }
  })();
  return { started: true, done };
}
