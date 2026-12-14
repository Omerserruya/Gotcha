/**
 * Bought together (Instagram plan item 1, 2026-12-14). Which products this store's customers buy in the same order.
 *
 * - A daily job per tenant with an indexed store (product_index storeKey: a Woo store URL or "shopify:<shop>") reads its
 *   paid orders of the last BT_WINDOW_DAYS through the existing adapter tools (woocommerce.list_orders, shopify
 *   search_orders), at most BT_MAX_ORDERS, and recounts the pairs.
 * - Kept: aggregates only (product_pairs). No order ids, customers, amounts or single order dates. A pair is kept when it
 *   was bought together in at least BT_MIN_TOGETHER orders and its confidence is at least BT_MIN_CONFIDENCE. A tenant's
 *   rows are replaced in one transaction.
 * - Used by complementary_products after what the merchant linked and before the inferred kinds; the result says its
 *   source and share, so the reply can say "most customers who took this also took...".
 * - No model call. Off unless BOUGHT_TOGETHER=on; BOUGHT_TOGETHER_TENANTS limits it (dev: GOTCHA Demo only).
 */
import { prisma } from "@chatcenter/shared";
import { executeAdapterTool } from "./connectors/integration-framework";

export const BT_WINDOW_DAYS = 60;
export const BT_MAX_ORDERS = 3000;
export const BT_MIN_TOGETHER = 3;
export const BT_MIN_CONFIDENCE = 0.1;
/** Partners kept per product (the best by confidence, then lift). */
export const BT_MAX_PARTNERS = 10;
const SHOPIFY_SLICE_DAYS = 10;
const DAY = 24 * 3600 * 1000;

export interface PairRow { productId: string; partnerId: string; together: number; anchorOrders: number; confidence: number; lift: number }

/**
 * Off unless BOUGHT_TOGETHER=on (Backend-Team review: the job reads real orders). BOUGHT_TOGETHER_TENANTS (comma
 * separated ids), when set, limits it to those tenants: on dev, only GOTCHA Demo's demo store.
 */
export function boughtTogetherOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env.BOUGHT_TOGETHER ?? "off").trim().toLowerCase() === "on";
}
export function boughtTogetherTenant(tenantId: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const only = String(env.BOUGHT_TOGETHER_TENANTS ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  return !only.length || only.includes(tenantId);
}

/** How many pairs a lookup asks for (both stores): the wanted count, the ones the caller will skip, and two spare. */
export const btLookupSize = (limit: number, skipped = 0) => limit + skipped + 2;

/** A product marked with its share of the anchor's orders, in whole percent; never a 0 %. */
export function withShare<T extends Record<string, unknown>>(p: T, confidence: number | undefined): T & { bought_together_share?: number } {
  const pct = Math.round((confidence ?? 0) * 100);
  return pct >= 1 ? { ...p, bought_together_share: pct } : p;
}

/**
 * The pairs in a set of orders (each order: its product ids). An order counts a product once however many units; a
 * single-product order counts toward its product's orders and the total, never toward a pair.
 */
export function countPairs(orders: string[][], min = { together: BT_MIN_TOGETHER, confidence: BT_MIN_CONFIDENCE }): { pairs: PairRow[]; ordersSeen: number } {
  const per = new Map<string, number>();
  const both = new Map<string, number>();
  let seen = 0;
  for (const raw of orders) {
    const ids = [...new Set(raw.map((x) => String(x ?? "").trim()).filter((x) => /^[\w:-]{1,64}$/.test(x)))].sort();
    if (!ids.length) continue;
    seen++;
    for (const a of ids) per.set(a, (per.get(a) ?? 0) + 1);
    for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) {
      const k = `${ids[i]}\u0000${ids[j]}`;
      both.set(k, (both.get(k) ?? 0) + 1);
    }
  }
  const out: PairRow[] = [];
  for (const [k, n] of both) {
    if (n < min.together) continue;
    const [a, b] = k.split("\u0000");
    for (const [x, y] of [[a, b], [b, a]]) {
      const ax = per.get(x)!, ay = per.get(y)!;
      const confidence = n / ax;
      if (confidence < min.confidence) continue;
      out.push({ productId: x, partnerId: y, together: n, anchorOrders: ax, confidence: round(confidence), lift: round(confidence / (ay / seen)) });
    }
  }
  const byProduct = new Map<string, PairRow[]>();
  for (const r of out) (byProduct.get(r.productId) ?? byProduct.set(r.productId, []).get(r.productId)!).push(r);
  const kept = [...byProduct.values()].flatMap((rows) => rows.sort((p, q) => q.confidence - p.confidence || q.lift - p.lift || q.together - p.together).slice(0, BT_MAX_PARTNERS));
  return { pairs: kept, ordersSeen: seen };
}

const round = (n: number) => Math.round(n * 1000) / 1000;

export type ReadTool = (tenantId: string, tool: string, args: Record<string, unknown>) => Promise<{ ok: boolean; result?: any }>;
const defaultRead: ReadTool = (tenantId, tool, args) => executeAdapterTool({ tenantId, toolFunctionName: tool, args, accessScope: "internal" }) as any;

const itemsOf = (o: any): string[] => (Array.isArray(o?.line_items) ? o.line_items : []).map((li: any) => li?.product_id).filter((x: any) => x != null && String(x) !== "0").map(String);

/** A Woo store's paid orders of the window, newest first, up to the cap. */
export async function wooOrders(tenantId: string, now: number, read: ReadTool = defaultRead): Promise<string[][]> {
  const after = new Date(now - BT_WINDOW_DAYS * DAY).toISOString();
  const out: string[][] = [];
  for (const status of ["completed", "processing"]) {
    for (let page = 1; out.length < BT_MAX_ORDERS && page <= Math.ceil(BT_MAX_ORDERS / 100); page++) {
      const r = await read(tenantId, "woocommerce.list_orders", { status, after, per_page: 100, page });
      const rows = r.ok && Array.isArray(r.result) ? r.result : [];
      for (const o of rows) out.push(itemsOf(o));
      if (rows.length < 100) break;
    }
  }
  return out.slice(0, BT_MAX_ORDERS);
}

/** A Shopify store's paid orders of the window, read in slices (its tool returns at most 250 per period). */
export async function shopifyOrders(tenantId: string, now: number, read: ReadTool = defaultRead): Promise<string[][]> {
  const out: string[][] = [];
  for (let end = now; end > now - BT_WINDOW_DAYS * DAY && out.length < BT_MAX_ORDERS; end -= SHOPIFY_SLICE_DAYS * DAY) {
    const start = Math.max(now - BT_WINDOW_DAYS * DAY, end - SHOPIFY_SLICE_DAYS * DAY);
    const r = await read(tenantId, "shopify.search_orders", { created_from: new Date(start).toISOString(), created_to: new Date(end).toISOString(), financial_status: "paid", limit: 250 });
    for (const o of r.ok && Array.isArray(r.result) ? r.result : []) out.push(itemsOf(o));
  }
  return out.slice(0, BT_MAX_ORDERS);
}

export interface BtDeps { db?: any; read?: ReadTool; now?: () => number; store?: (tenantId: string) => Promise<string | null> }
const defaultStore = async (tenantId: string) => (await (await import("./product-index-screen.service")).tenantStore(tenantId))?.storeKey ?? null;

/** Recount one store's pairs and replace its rows. Never throws. */
export async function refreshStorePairs(tenantId: string, storeKey: string, deps: BtDeps = {}): Promise<{ ordersSeen: number; pairs: number } | { error: string }> {
  const db = deps.db ?? prisma;
  const now = (deps.now ?? Date.now)();
  try {
    const orders = storeKey.startsWith("shopify:") ? await shopifyOrders(tenantId, now, deps.read) : await wooOrders(tenantId, now, deps.read);
    const { pairs, ordersSeen } = countPairs(orders);
    const at = new Date(now);
    await db.$transaction([
      db.productPair.deleteMany({ where: { tenantId, storeKey } }),
      db.productPair.createMany({ data: pairs.map((p) => ({ tenantId, storeKey, ...p, ordersSeen, computedAt: at })) }),
    ]);
    return { ordersSeen, pairs: pairs.length };
  } catch (err: any) {
    return { error: String(err?.message ?? err).slice(0, 160) };
  }
}

/** A product's partners, best first; only products still in the index (a deleted product is never offered). */
export async function boughtTogether(tenantId: string, storeKey: string | null, productId: string, limit = 3, db: any = prisma): Promise<PairRow[]> {
  const rows: any[] = await db.productPair.findMany({
    where: { tenantId, productId: String(productId), ...(storeKey ? { storeKey } : {}) },
    orderBy: [{ confidence: "desc" }, { lift: "desc" }],
    take: limit * 3,
  }).catch(() => []);
  if (!rows.length) return [];
  const live: any[] = await db.productIndex.findMany({
    where: { tenantId, productId: { in: rows.map((r) => String(r.partnerId)) }, ...(storeKey ? { storeKey } : {}) },
    select: { productId: true },
  }).catch(() => []);
  const ok = new Set(live.map((r) => String(r.productId)));
  return rows.filter((r) => ok.has(String(r.partnerId))).slice(0, limit)
    .map((r) => ({ productId: String(r.productId), partnerId: String(r.partnerId), together: r.together, anchorOrders: r.anchorOrders, confidence: r.confidence, lift: r.lift }));
}

/** One tick: every indexed store, one log line each. */
export async function runBoughtTogetherTick(deps: BtDeps = {}): Promise<void> {
  if (!boughtTogetherOn()) return;
  const db = deps.db ?? prisma;
  const indexed: Array<{ tenantId: string }> = await db.productIndex.groupBy({ by: ["tenantId"] }).catch(() => []);
  for (const { tenantId } of indexed) {
    if (!boughtTogetherTenant(tenantId)) continue;
    // Only the store connected now: an earlier store's index rows are never recounted with this store's orders.
    const store = await (deps.store ?? defaultStore)(tenantId).catch(() => null);
    if (!store) continue;
    const r = await refreshStorePairs(tenantId, store, deps);
    console.log(`[bought-together] tenant=${tenantId} ${"error" in r ? `failed: ${r.error}` : `orders=${r.ordersSeen} pairs=${r.pairs}`}`);
  }
}

const QUEUE = "bought-together";
const CRON = process.env.BOUGHT_TOGETHER_CRON || "40 2 * * *";

let started = false;
/** The daily repeatable (02:40). Spans tenants (createWorker gives cross-tenant access); one tick at a time. */
export async function startBoughtTogetherScheduler(): Promise<void> {
  if (started || !boughtTogetherOn()) return;
  started = true;
  const { Queue } = await import("bullmq");
  const { createWorker } = await import("@chatcenter/shared");
  const queue = new Queue(QUEUE, { connection: { url: process.env.REDIS_URL || "redis://localhost:6379" } });
  await queue
    .add("tick", { type: "bought_together_tick" }, { repeat: { pattern: CRON }, jobId: "bought-together-tick", removeOnComplete: { count: 10 }, removeOnFail: { count: 20 } })
    .catch((err) => console.error("[bought-together] failed to schedule tick:", err?.message));
  createWorker(QUEUE, async () => { await runBoughtTogetherTick(); }, 1);
  console.log(`[bought-together] scheduler started (cron="${CRON}")`);
}

export interface ScreenPartner { productId: string; title: string; imageUrl: string | null; confidencePct: number; orderCount: number }

/**
 * The products screen (F4.1): a product's partners in the store connected now, by the store's own product id (the id
 * the index list shows). Titles and pictures from the index; a partner no longer indexed is left out.
 */
export async function boughtTogetherForScreen(
  tenantId: string,
  productId: string,
  deps: { db?: any; store?: (tenantId: string) => Promise<string | null> } = {},
): Promise<{ source: "bought_together"; windowDays: number; partners: ScreenPartner[] }> {
  const db = deps.db ?? prisma;
  const empty = { source: "bought_together" as const, windowDays: BT_WINDOW_DAYS, partners: [] as ScreenPartner[] };
  const storeKey = await (deps.store ?? defaultStore)(tenantId).catch(() => null);
  if (!storeKey) return empty;
  const rows = await boughtTogether(tenantId, storeKey, productId, 5, db);
  if (!rows.length) return empty;
  const idx: any[] = await db.productIndex.findMany({
    where: { tenantId, storeKey, productId: { in: rows.map((r) => r.partnerId) } },
    select: { productId: true, title: true, imageUrl: true },
  }).catch(() => []);
  const byId = new Map(idx.map((r) => [String(r.productId), r]));
  return {
    ...empty,
    partners: rows.filter((r) => byId.has(r.partnerId)).map((r) => ({
      productId: r.partnerId, title: String(byId.get(r.partnerId).title ?? ""), imageUrl: byId.get(r.partnerId).imageUrl ?? null,
      confidencePct: Math.max(1, Math.round(r.confidence * 100)), orderCount: r.together,
    })),
  };
}
