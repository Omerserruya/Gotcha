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
import { createHash } from "crypto";
import { prisma } from "@chatcenter/shared";
import { executeAdapterTool } from "./connectors/integration-framework";

export const BT_WINDOW_DAYS = 60;
export const BT_MAX_ORDERS = 3000;
/**
 * Privacy floor (2026-12-15, Omer via Supervisor): a pair is kept only when at least 5 orders had both, and a store with
 * fewer than BT_MIN_STORE_ORDERS paid orders in the window keeps no pairs at all: on a small store a pair could point to
 * the few people who bought it.
 */
export const BT_MIN_TOGETHER = 5;
export const BT_MIN_STORE_ORDERS = 50;
export const BT_MIN_CONFIDENCE = 0.1;
/** Partners kept per product (the best by confidence, then lift). */
export const BT_MAX_PARTNERS = 10;
const SHOPIFY_SLICE_DAYS = 10;
const SHOPIFY_PAGE = 250;
const SHOPIFY_MIN_SLICE_MS = 3600 * 1000;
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
export async function wooOrders(tenantId: string, now: number, read: ReadTool = defaultRead): Promise<string[][] & { capped?: boolean }> {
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
  const kept: string[][] & { capped?: boolean } = out.slice(0, BT_MAX_ORDERS);
  if (out.length >= BT_MAX_ORDERS) kept.capped = true;
  return kept;
}

/**
 * A Shopify store's paid orders of the window. Shopify gives at most SHOPIFY_PAGE (250) orders a page, and our
 * search_orders tool reads one page (the API itself pages further), so a slice that comes back full is split in two
 * until it is not, down to SHOPIFY_MIN_SLICE_MS. The real limit is then BT_MAX_ORDERS, our choice; `capped` says it
 * was reached (the newest orders are read first). Without read_all_orders Shopify shows 60 days, our window anyway.
 */
export async function shopifyOrders(tenantId: string, now: number, read: ReadTool = defaultRead): Promise<string[][] & { capped?: boolean }> {
  const out: string[][] & { capped?: boolean } = [];
  const slice = async (from: number, to: number): Promise<void> => {
    if (out.length >= BT_MAX_ORDERS) { out.capped = true; return; }
    const r = await read(tenantId, "shopify.search_orders", { created_from: new Date(from).toISOString(), created_to: new Date(to).toISOString(), financial_status: "paid", limit: SHOPIFY_PAGE });
    const rows = r.ok && Array.isArray(r.result) ? r.result : [];
    if (rows.length >= SHOPIFY_PAGE && to - from > SHOPIFY_MIN_SLICE_MS) {
      const mid = Math.floor((from + to) / 2);
      await slice(mid, to);
      await slice(from, mid);
      return;
    }
    if (rows.length >= SHOPIFY_PAGE) out.capped = true; // a full hour: more orders than one read can see
    for (const o of rows) { if (out.length >= BT_MAX_ORDERS) { out.capped = true; break; } out.push(itemsOf(o)); }
  };
  for (let end = now; end > now - BT_WINDOW_DAYS * DAY && out.length < BT_MAX_ORDERS; end -= SHOPIFY_SLICE_DAYS * DAY) {
    await slice(Math.max(now - BT_WINDOW_DAYS * DAY, end - SHOPIFY_SLICE_DAYS * DAY), end);
  }
  if (out.length >= BT_MAX_ORDERS) out.capped = true;
  return out;
}

export interface BtDeps { db?: any; read?: ReadTool; now?: () => number; store?: (tenantId: string) => Promise<string | null>; minStoreOrders?: number }
const defaultStore = async (tenantId: string) => (await (await import("./product-index-screen.service")).tenantStore(tenantId))?.storeKey ?? null;

/** Recount one store's pairs and replace its rows. Never throws. */
export async function refreshStorePairs(tenantId: string, storeKey: string, deps: BtDeps = {}): Promise<{ ordersSeen: number; pairs: number; kindPairs: number; capped: boolean; skipped?: "few_orders" } | { error: string }> {
  const db = deps.db ?? prisma;
  const now = (deps.now ?? Date.now)();
  try {
    const orders = storeKey.startsWith("shopify:") ? await shopifyOrders(tenantId, now, deps.read) : await wooOrders(tenantId, now, deps.read);
    const { pairs, ordersSeen } = countPairs(orders);
    // Too few orders to say anything without pointing at people: the store's old rows go too, and nothing is written.
    if (ordersSeen < (deps.minStoreOrders ?? BT_MIN_STORE_ORDERS)) {
      await db.productPair.deleteMany({ where: { tenantId, storeKey } });
      return { ordersSeen, pairs: 0, kindPairs: 0, capped: !!orders.capped, skipped: "few_orders" };
    }
    // The same orders at the level of the products' groups (categories, type, tags in the index), for a product with no
    // pairs of its own yet (a new one): stored in the same table under group keys (KIND_PREFIX).
    const groups = await groupsOfStore(db, tenantId, storeKey);
    const kinds = countGroupPairs(orders, groups);
    const at = new Date(now);
    await db.$transaction([
      db.productPair.deleteMany({ where: { tenantId, storeKey } }),
      db.productPair.createMany({ data: [...pairs, ...kinds].map((p) => ({ tenantId, storeKey, ...p, ordersSeen, computedAt: at })) }),
    ]);
    return { ordersSeen, pairs: pairs.length, kindPairs: kinds.length, capped: !!orders.capped };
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
    console.log(`[bought-together] tenant=${tenantId} ${"error" in r ? `failed: ${r.error}` : `orders=${r.ordersSeen}${(r as any).skipped ? ` skipped=${(r as any).skipped} (under ${BT_MIN_STORE_ORDERS} paid orders)` : ""} pairs=${r.pairs} kind_pairs=${r.kindPairs}${r.capped ? ` capped_at=${BT_MAX_ORDERS} (only the newest orders of the window were read)` : ""}`}`);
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

// ── Kinds: the fallback for a product with no pairs of its own (Supervisor 12-14, the plan's second step) ──────────
//
// A group is any of a product's categories in the index (Woo categories, Shopify type, tags). Within an order, a pair
// of groups counts only ACROSS two different products (a product's own groups always come together). Kept with at
// least BT_MIN_TOGETHER orders, confidence BT_MIN_CONFIDENCE and lift KIND_MIN_LIFT (a group that comes with everything,
// such as an audience, is no signal). Stored under KIND_PREFIX + a short hash of the group's name.

export const KIND_PREFIX = "k:";
export const KIND_MIN_LIFT = 1.5;
const KIND_GROUPS_MAX = 12;
const KIND_ORDER_PRODUCTS_MAX = 20;
const KIND_INDEX_MAX = 5000;

export const kindKey = (group: string) => KIND_PREFIX + createHash("sha1").update(group.trim().toLowerCase()).digest("hex").slice(0, 16);

async function groupsOfStore(db: any, tenantId: string, storeKey: string): Promise<Map<string, string[]>> {
  const rows: any[] = await Promise.resolve(db.productIndex?.findMany?.({ where: { tenantId, storeKey }, select: { productId: true, categories: true }, take: KIND_INDEX_MAX }) ?? []).catch(() => []);
  return new Map(rows.map((r) => [String(r.productId), (Array.isArray(r.categories) ? r.categories : []).slice(0, KIND_GROUPS_MAX).map((c: string) => kindKey(c))]));
}

export function countGroupPairs(orders: string[][], groupsOf: Map<string, string[]>, min = { together: BT_MIN_TOGETHER, confidence: BT_MIN_CONFIDENCE, lift: KIND_MIN_LIFT }): PairRow[] {
  const per = new Map<string, number>();
  const both = new Map<string, number>();
  let seen = 0;
  for (const raw of orders) {
    const ids = [...new Set(raw.map(String))].filter((id) => groupsOf.get(id)?.length).slice(0, KIND_ORDER_PRODUCTS_MAX);
    if (!ids.length) continue;
    seen++;
    const inOrder = new Set(ids.flatMap((id) => groupsOf.get(id)!));
    for (const g of inOrder) per.set(g, (per.get(g) ?? 0) + 1);
    const cross = new Set<string>();
    for (const a of ids) for (const b of ids) {
      if (a === b) continue;
      const gb = new Set(groupsOf.get(b)!);
      for (const x of groupsOf.get(a)!) for (const y of gb) if (x !== y && !groupsOf.get(a)!.includes(y)) cross.add(`${x}\u0000${y}`);
    }
    for (const k of cross) both.set(k, (both.get(k) ?? 0) + 1);
  }
  const out: PairRow[] = [];
  for (const [k, n] of both) {
    if (n < min.together) continue;
    const [x, y] = k.split("\u0000");
    const confidence = n / per.get(x)!;
    const lift = confidence / (per.get(y)! / seen);
    if (confidence < min.confidence || lift < min.lift) continue;
    out.push({ productId: x, partnerId: y, together: n, anchorOrders: per.get(x)!, confidence: round(confidence), lift: round(lift) });
  }
  const byGroup = new Map<string, PairRow[]>();
  for (const r of out) (byGroup.get(r.productId) ?? byGroup.set(r.productId, []).get(r.productId)!).push(r);
  return [...byGroup.values()].flatMap((rows) => rows.sort((p, q) => q.lift - p.lift || q.together - p.together).slice(0, BT_MAX_PARTNERS));
}

/**
 * Products of the kinds this store's customers buy with the anchor's kinds, for a product with no pairs of its own.
 * A candidate in one of the anchor's telling groups (one with kind pairs) is a substitute and never offered; the best partner
 * group decides the order. Ids only; the caller reads stock and marks them "bought_together_kind".
 */
export async function kindPartners(tenantId: string, storeKey: string, productId: string, limit = 3, db: any = prisma): Promise<string[]> {
  const rows: any[] = await db.productIndex.findMany({ where: { tenantId, storeKey }, select: { productId: true, categories: true }, take: KIND_INDEX_MAX }).catch(() => []);
  const groups = new Map(rows.map((r) => [String(r.productId), new Set<string>((Array.isArray(r.categories) ? r.categories : []).slice(0, KIND_GROUPS_MAX).map((c: string) => kindKey(c)))]));
  const mine = groups.get(String(productId));
  if (!mine?.size) return [];
  const pairs: any[] = await db.productPair.findMany({ where: { tenantId, storeKey, productId: { in: [...mine] } }, orderBy: [{ lift: "desc" }], take: 50 }).catch(() => []);
  const score = new Map<string, number>();
  for (const p of pairs) if (!mine.has(p.partnerId)) score.set(p.partnerId, Math.max(score.get(p.partnerId) ?? 0, Number(p.lift) || 0));
  if (!score.size) return [];
  // The anchor's telling groups: those with kind pairs of their own (a group on everything, such as an audience, has none).
  const telling = new Set(pairs.map((p) => String(p.productId)));
  const ranked: Array<{ id: string; s: number }> = [];
  for (const [id, g] of groups) {
    if (id === String(productId) || !g.size) continue;
    if ([...g].some((x) => telling.has(x))) continue; // the same kind as the anchor: a substitute, not a partner
    const s = Math.max(0, ...[...g].map((x) => score.get(x) ?? 0));
    if (s > 0) ranked.push({ id, s });
  }
  return ranked.sort((a, b) => b.s - a.s).slice(0, limit).map((r) => r.id);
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
