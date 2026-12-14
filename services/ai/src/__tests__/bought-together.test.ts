/** Bought together (Instagram plan item 1, 2026-12-14): pairs from orders, aggregates only, and their use. */
import { describe, it, expect, vi } from "vitest";

vi.mock("@chatcenter/shared", () => ({ prisma: {}, createWorker: vi.fn() }));
vi.mock("../services/connectors/integration-framework", () => ({ executeAdapterTool: vi.fn(async () => { throw new Error("tests pass read"); }) }));

import { countPairs, refreshStorePairs, boughtTogether, wooOrders, shopifyOrders, runBoughtTogetherTick, boughtTogetherOn, boughtTogetherTenant, withShare, btLookupSize, BT_MAX_PARTNERS, BT_WINDOW_DAYS } from "../services/bought-together.service";

const NOW = Date.parse("2026-12-14T10:00:00Z");
const many = (n: number, ids: string[]) => Array.from({ length: n }, () => ids);

describe("countPairs", () => {
  it("★ the top partner is kept with its share and lift; a rare pair below the minimum count is not", () => {
    const orders = [...many(6, ["hoodie", "beanie"]), ...many(4, ["hoodie"]), ...many(2, ["hoodie", "socks"]), ...many(8, ["tee"])];
    const { pairs, ordersSeen } = countPairs(orders);
    expect(ordersSeen).toBe(20);
    expect(pairs.find((p) => p.productId === "hoodie" && p.partnerId === "beanie")).toMatchObject({ together: 6, anchorOrders: 12, confidence: 0.5, lift: round(0.5 / (6 / 20)) });
    expect(pairs.find((p) => p.productId === "beanie" && p.partnerId === "hoodie")).toMatchObject({ confidence: 1 });
    expect(pairs.some((p) => p.partnerId === "socks" || p.productId === "socks")).toBe(false);
    expect(pairs.some((p) => p.productId === "tee")).toBe(false);
  });
  it("a product twice in one order counts once; junk ids are dropped; low confidence is dropped", () => {
    expect(countPairs([["a", "a", "b"], ["a", "b"], ["a", "b", ""], ["<x>"]]).pairs.map((p) => [p.productId, p.partnerId, p.together])).toEqual([["a", "b", 3], ["b", "a", 3]]);
    const lowConf = [...many(3, ["a", "b"]), ...many(40, ["a"]), ...many(3, ["b"])];
    expect(countPairs(lowConf).pairs.map((p) => p.productId)).toEqual(["b"]);
  });
  it("at most BT_MAX_PARTNERS partners per product, the best first", () => {
    const orders = Array.from({ length: 15 }, (_, i) => many(3 + i, ["hub", `p${i}`])).flat();
    const hub = countPairs(orders, { together: 3, confidence: 0 }).pairs.filter((p) => p.productId === "hub");
    expect(hub).toHaveLength(BT_MAX_PARTNERS);
    expect(hub[0].partnerId).toBe("p14");
  });
});
const round = (n: number) => Math.round(n * 1000) / 1000;

describe("reading the orders", () => {
  it("Woo: completed and processing, the window, pages of 100, product ids from line items", async () => {
    const calls: any[] = [];
    const read = vi.fn(async (_t: string, tool: string, args: any) => {
      calls.push([tool, args.status, args.page]);
      if (args.status === "completed" && args.page === 1) return { ok: true, result: Array.from({ length: 100 }, () => ({ line_items: [{ product_id: 1 }, { product_id: 2 }] })) };
      if (args.status === "completed" && args.page === 2) return { ok: true, result: [{ line_items: [{ product_id: 3 }, { product_id: 0 }] }] };
      return { ok: true, result: [] };
    });
    const orders = await wooOrders("T", NOW, read);
    expect(orders).toHaveLength(101);
    expect(orders[100]).toEqual(["3"]);
    expect(calls).toEqual([["woocommerce.list_orders", "completed", 1], ["woocommerce.list_orders", "completed", 2], ["woocommerce.list_orders", "processing", 1]]);
    expect(read.mock.calls[0][2].after).toBe(new Date(NOW - BT_WINDOW_DAYS * 86400000).toISOString());
  });
  it("Shopify: paid orders in 10-day slices over the window", async () => {
    const read = vi.fn(async () => ({ ok: true, result: [{ line_items: [{ product_id: 11 }, { product_id: 12 }] }] }));
    const orders = await shopifyOrders("T", NOW, read);
    expect(read).toHaveBeenCalledTimes(6);
    expect(orders).toHaveLength(6);
    expect((read.mock.calls[0] as any)[2]).toMatchObject({ financial_status: "paid", limit: 250, created_to: new Date(NOW).toISOString() });
  });
});

describe("refreshStorePairs / boughtTogether", () => {
  const db = () => {
    const rows: any[] = [{ tenantId: "T", storeKey: "s", productId: "old", partnerId: "x" }];
    const index = [{ tenantId: "T", storeKey: "s", productId: "beanie" }, { tenantId: "T", storeKey: "s", productId: "scarf" }];
    return {
      rows,
      $transaction: async (ops: any[]) => Promise.all(ops),
      productPair: {
        deleteMany: async (a: any) => { for (let i = rows.length - 1; i >= 0; i--) if (rows[i].tenantId === a.where.tenantId && rows[i].storeKey === a.where.storeKey) rows.splice(i, 1); },
        createMany: async (a: any) => { rows.push(...a.data); },
        findMany: async (a: any) => rows.filter((r) => r.tenantId === a.where.tenantId && r.productId === a.where.productId && (!a.where.storeKey || r.storeKey === a.where.storeKey)).sort((p, q) => q.confidence - p.confidence),
      },
      productIndex: { findMany: async (a: any) => index.filter((r) => r.tenantId === a.where.tenantId && a.where.productId.in.includes(r.productId)) },
    };
  };
  it("replaces the store's rows with aggregates only; a deleted product is never offered", async () => {
    const d = db();
    const orders = [...many(5, ["hoodie", "beanie"]), ...many(4, ["hoodie", "gone"]), ...many(3, ["hoodie", "scarf"])];
    const read = async (_t: string, _tool: string, a: any) => ({ ok: true, result: a.status === "completed" && a.page === 1 ? orders.map((ids) => ({ id: 99, billing: { email: "x@y.z" }, total: "100", line_items: ids.map((product_id) => ({ product_id })) })) : [] });
    expect(await refreshStorePairs("T", "s", { db: d, read, now: () => NOW })).toEqual({ ordersSeen: 12, pairs: 6 });
    expect(d.rows.some((r) => r.productId === "old")).toBe(false);
    expect(Object.keys(d.rows[0]).sort()).toEqual(["anchorOrders", "computedAt", "confidence", "lift", "ordersSeen", "partnerId", "productId", "storeKey", "tenantId", "together"]);
    const partners = await boughtTogether("T", "s", "hoodie", 3, d);
    expect(partners.map((p) => p.partnerId)).toEqual(["beanie", "scarf"]);
  });
  it("a failing store read never throws and keeps the old rows", async () => {
    const d = db();
    const r = await refreshStorePairs("T", "s", { db: d, read: async () => { throw new Error("401"); }, now: () => NOW });
    expect(r).toEqual({ error: "401" });
    expect(d.rows).toHaveLength(1);
  });
});

describe("switches and the daily tick", () => {
  it("★ off unless BOUGHT_TOGETHER=on; BOUGHT_TOGETHER_TENANTS limits it", () => {
    expect(boughtTogetherOn({} as any)).toBe(false);
    expect(boughtTogetherOn({ BOUGHT_TOGETHER: "yes" } as any)).toBe(false);
    expect(boughtTogetherOn({ BOUGHT_TOGETHER: "on" } as any)).toBe(true);
    expect(boughtTogetherTenant("demo", { BOUGHT_TOGETHER_TENANTS: "demo, other" } as any)).toBe(true);
    expect(boughtTogetherTenant("real", { BOUGHT_TOGETHER_TENANTS: "demo" } as any)).toBe(false);
    expect(boughtTogetherTenant("any", {} as any)).toBe(true);
  });
  it("the tick reads nothing when off, and recounts only each listed tenant's store connected now", async () => {
    const read = vi.fn(async () => ({ ok: true, result: [] }));
    const db = { productIndex: { groupBy: async () => [{ tenantId: "demo" }, { tenantId: "real" }] }, $transaction: async (o: any[]) => Promise.all(o), productPair: { deleteMany: vi.fn(async () => ({})), createMany: vi.fn(async () => ({})) } };
    const store = vi.fn(async (t: string) => (t === "demo" ? "https://demo.example" : "https://real.example"));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const env = { ...process.env };
    try {
      delete process.env.BOUGHT_TOGETHER;
      await runBoughtTogetherTick({ db, read, store, now: () => NOW });
      expect(read).not.toHaveBeenCalled();
      process.env.BOUGHT_TOGETHER = "on"; process.env.BOUGHT_TOGETHER_TENANTS = "demo";
      await runBoughtTogetherTick({ db, read, store, now: () => NOW });
      expect(store.mock.calls.map((c) => c[0])).toEqual(["demo"]);
      expect((db.productPair.deleteMany.mock.calls[0] as any)[0].where).toEqual({ tenantId: "demo", storeKey: "https://demo.example" });
    } finally { process.env = env; log.mockRestore(); }
  });
  it("one lookup size for both stores; a share is whole percent and never 0", () => {
    expect(btLookupSize(3)).toBe(5);
    expect(btLookupSize(3, 2)).toBe(7);
    expect(withShare({ id: 1 }, 0.624)).toEqual({ id: 1, bought_together_share: 62 });
    expect(withShare({ id: 1 }, 0.004)).toEqual({ id: 1 });
    expect(withShare({ id: 1 }, undefined)).toEqual({ id: 1 });
  });
});

describe("the products screen (F4.1)", () => {
  it("partners of the store connected now, with titles and pictures from the index; none without a store", async () => {
    const { boughtTogetherForScreen } = await import("../services/bought-together.service");
    const pairs = [
      { tenantId: "T", storeKey: "s", productId: "1", partnerId: "4", together: 6, anchorOrders: 10, confidence: 0.6, lift: 2 },
      { tenantId: "T", storeKey: "s", productId: "1", partnerId: "9", together: 3, anchorOrders: 10, confidence: 0.3, lift: 1 },
      { tenantId: "T", storeKey: "old", productId: "1", partnerId: "5", together: 9, anchorOrders: 10, confidence: 0.9, lift: 3 },
    ];
    const index = [{ tenantId: "T", storeKey: "s", productId: "4", title: "Beanie", imageUrl: "https://x/b.jpg" }];
    const db = {
      productPair: { findMany: async (a: any) => pairs.filter((r) => r.tenantId === a.where.tenantId && r.storeKey === a.where.storeKey && r.productId === a.where.productId) },
      productIndex: { findMany: async (a: any) => index.filter((r) => r.tenantId === a.where.tenantId && a.where.productId.in.includes(r.productId) && (!a.where.storeKey || r.storeKey === a.where.storeKey)) },
    };
    expect(await boughtTogetherForScreen("T", "1", { db, store: async () => "s" })).toEqual({
      source: "bought_together", windowDays: 60, partners: [{ productId: "4", title: "Beanie", imageUrl: "https://x/b.jpg", confidencePct: 60, orderCount: 6 }],
    });
    expect((await boughtTogetherForScreen("T", "1", { db, store: async () => null })).partners).toEqual([]);
  });
});
