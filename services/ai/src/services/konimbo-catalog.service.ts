/**
 * The Konimbo store's catalogue, kept locally (2026-11-27, Omer's batch item C).
 *
 * Konimbo allows 100 calls per 10 minutes and pages of 20 items, so a turn never reads the store to search: a
 * 2,000-item store is 100 pages, the whole budget. The catalogue lives in Redis (one hash per tenant, item id ->
 * compact JSON), filled by a full sync in chunks (KONIMBO_SYNC_PAGES pages a tick, the next-page link kept as the
 * cursor), then kept fresh by an incremental sync (updated_at_min since the last one) and by the store's
 * item_inventory_updated webhook (one item re-read). Searches run on it in-process. Never throws to a turn.
 */
import { getRedis, prisma } from "@chatcenter/shared";

export const KONIMBO_SYNC_EVERY_MS = 10 * 60_000;
export const KONIMBO_SYNC_PAGES = 30;

const catKey = (tenantId: string) => `konimbo:cat:${tenantId}`;
const stateKey = (tenantId: string) => `konimbo:catstate:${tenantId}`;

export interface KonimboItem {
  id: string; title: string; price: number | null; original_price: number | null; on_sale: boolean;
  in_stock: boolean | null; quantity: number | null; sku: string | null; category: string | null;
  image: string | null; url: string | null; visible: boolean;
}

/** An item as the model and the cards read it: small, with its product page link when the store URL is known. */
export function compactItem(raw: any, storeUrl?: string | null): KonimboItem | null {
  if (!raw || raw.id == null || !raw.title) return null;
  const num = (v: unknown) => (v == null || v === "" || Number.isNaN(Number(v)) ? null : Number(v));
  const price = num(raw.price);
  const original = num(raw.origin_price);
  const variantFree = Array.isArray(raw.inventory) ? raw.inventory.reduce((n: number, v: any) => n + (Number(v?.free) || 0), 0) : null;
  const quantity = num(raw.quantity) ?? (variantFree != null && Array.isArray(raw.inventory) && raw.inventory.length ? variantFree : null);
  const base = String(storeUrl ?? "").trim().replace(/\/+$/, "");
  const slug = String(raw.slug ?? "").trim().replace(/^\/+/, "");
  return {
    id: String(raw.id), title: String(raw.title).slice(0, 200), price, original_price: original,
    on_sale: price != null && original != null && original > price,
    in_stock: quantity == null ? null : quantity > 0, quantity,
    sku: raw.code ? String(raw.code) : null, category: raw.store_category_title ? String(raw.store_category_title) : null,
    image: Array.isArray(raw.images) && raw.images[0]?.url ? String(raw.images[0].url) : null,
    url: /^https?:\/\//i.test(base) && slug ? `${base}/${slug}` : null,
    visible: raw.visible !== false && !raw.destroy_at,
  };
}

/** Store items (raw API objects) in the tenant's catalogue; deleted or hidden ones are removed. */
export async function upsertKonimboItems(tenantId: string, rawItems: any[], redis: any = getRedis()): Promise<number> {
  let n = 0;
  for (const raw of rawItems ?? []) {
    const it = compactItem(raw);
    if (!it) continue;
    if (!it.visible) await redis.hdel(catKey(tenantId), it.id);
    else await redis.hset(catKey(tenantId), it.id, JSON.stringify({ ...it, slug: raw.slug ?? null }));
    n++;
  }
  return n;
}

const norm = (s: string) => s.toLowerCase().replace(/["'״׳`]/g, "").replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();
/** Hebrew prefixes (ו, ה, ב, ל, מ, ש, כ) off a word, for matching "התורמוס" to "תורמוס". */
const stem = (w: string) => (w.length > 3 ? w.replace(/^[והבלמשכ]{1,2}(?=[֐-׿]{3,})/, "") : w);

/** Search the local catalogue: every query word (or its stem) in the title, SKU or category; best matches first. */
export async function searchKonimboCatalog(
  tenantId: string,
  query: string,
  opts: { minPrice?: number; maxPrice?: number; inStockOnly?: boolean; storeUrl?: string | null; limit?: number } = {},
  redis: any = getRedis(),
): Promise<KonimboItem[]> {
  const all = await Promise.race([redis.hvals(catKey(tenantId)), new Promise<string[]>((r) => setTimeout(() => r([]), 1500))]).catch(() => [] as string[]);
  const words = norm(query).split(" ").filter((w) => w.length >= 2).map(stem);
  if (!words.length) return [];
  const scored: Array<{ it: KonimboItem; score: number }> = [];
  for (const row of all as string[]) {
    let it: any;
    try { it = JSON.parse(row); } catch { continue; }
    if (opts.minPrice != null && (it.price == null || it.price < opts.minPrice)) continue;
    if (opts.maxPrice != null && (it.price == null || it.price > opts.maxPrice)) continue;
    if (opts.inStockOnly && it.in_stock === false) continue;
    const hay = norm(`${it.title} ${it.sku ?? ""} ${it.category ?? ""}`).split(" ").map(stem);
    const hits = words.filter((w) => hay.some((h) => h === w || h.startsWith(w) || (w.length >= 4 && h.includes(w)))).length;
    if (!hits) continue;
    // All words matched ranks first; then more matched words; in-stock before out of stock.
    scored.push({ it, score: (hits === words.length ? 100 : 0) + hits * 10 + (it.in_stock === false ? 0 : 1) });
  }
  scored.sort((a, b) => b.score - a.score);
  const base = String(opts.storeUrl ?? "").trim().replace(/\/+$/, "");
  return scored.slice(0, opts.limit ?? 20).map(({ it }) => {
    const { slug, ...rest } = it as any;
    return { ...rest, url: rest.url ?? (/^https?:\/\//i.test(base) && slug ? `${base}/${String(slug).replace(/^\/+/, "")}` : null) };
  });
}

type Request = (method: "GET", path: string, token: string, o?: any) => Promise<{ data: any; next: string | null }>;

/**
 * One sync tick for a tenant: a full sync continues from its cursor (KONIMBO_SYNC_PAGES pages); once complete, an
 * incremental one reads the items updated since the last. Returns what it did. Never throws.
 */
export async function syncKonimboCatalog(tenantId: string, token: string, deps: { request: Request; redis?: any; now?: Date; pages?: number }): Promise<{ mode: "full" | "incremental"; pages: number; items: number; done: boolean; error?: string }> {
  const redis = deps.redis ?? getRedis();
  const now = deps.now ?? new Date();
  const state = JSON.parse((await redis.get(stateKey(tenantId)).catch(() => null)) ?? "{}");
  const mode: "full" | "incremental" = state.fullDoneAt ? "incremental" : "full";
  let path: string = mode === "full" ? state.cursor ?? "/items" : "/items";
  const query: Record<string, string> | undefined = mode === "incremental" ? { updated_at_min: String(state.lastSyncAt ?? state.fullDoneAt) } : mode === "full" && !state.cursor ? { visible: "true" } : undefined;
  let pages = 0, items = 0;
  try {
    for (let first = true; pages < (deps.pages ?? KONIMBO_SYNC_PAGES); first = false) {
      const { data, next } = await deps.request("GET", path, token, first && query ? { query } : {});
      pages++;
      const list = Array.isArray(data) ? data : Array.isArray(data?.items) ? data.items : [];
      items += await upsertKonimboItems(tenantId, list, redis);
      if (!next) {
        const done = { ...state, cursor: null, lastSyncAt: now.toISOString(), fullDoneAt: state.fullDoneAt ?? now.toISOString() };
        await redis.set(stateKey(tenantId), JSON.stringify(done));
        return { mode, pages, items, done: true };
      }
      path = next;
    }
    // Out of pages for this tick: the full sync goes on from here next time.
    if (mode === "full") await redis.set(stateKey(tenantId), JSON.stringify({ ...state, cursor: path }));
    return { mode, pages, items, done: false };
  } catch (e: any) {
    if (mode === "full" && path) await redis.set(stateKey(tenantId), JSON.stringify({ ...state, cursor: path })).catch(() => undefined);
    return { mode, pages, items, done: false, error: String(e?.message ?? e).slice(0, 200) };
  }
}

/** The tenants with a CONNECTED Konimbo store. */
export async function konimboTenants(): Promise<string[]> {
  const rows = await prisma.tenantIntegration.findMany({ where: { status: "CONNECTED", integration: { slug: "konimbo" } }, select: { tenantId: true } }).catch(() => [] as any[]);
  return [...new Set((rows as any[]).map((r) => r.tenantId))];
}

/** Forget a tenant's catalogue (on disconnect). */
export async function dropKonimboCatalog(tenantId: string, redis: any = getRedis()): Promise<void> {
  await redis.del(catKey(tenantId), stateKey(tenantId)).catch(() => undefined);
}
