/** The studio's products screen (2026-12-07): tenant-only list and keyword search, and a per-tenant rate-limited sync. */
import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

const H = vi.hoisted(() => {
  const store = new Map<string, { v: string; exp: number | null }>();
  const clock = { now: 1_000_000 };
  const live = (k: string) => { const e = store.get(k); if (!e) return null; if (e.exp !== null && e.exp <= clock.now) { store.delete(k); return null; } return e; };
  const redis = {
    get: vi.fn(async (k: string) => live(k)?.v ?? null),
    set: vi.fn(async (k: string, v: string, ...a: any[]) => {
      const nx = a.includes("NX");
      if (nx && live(k)) return null;
      const ex = a.indexOf("EX");
      store.set(k, { v, exp: ex >= 0 ? clock.now + Number(a[ex + 1]) * 1000 : null });
      return "OK";
    }),
    del: vi.fn(async (k: string) => (store.delete(k) ? 1 : 0)),
    ttl: vi.fn(async (k: string) => { const e = live(k); return !e ? -2 : e.exp === null ? -1 : Math.ceil((e.exp - clock.now) / 1000); }),
  };
  return {
    store, clock, redis,
    rows: [] as any[],
    conns: {} as Record<string, Record<string, any>>,
    sync: vi.fn(),
  };
});

vi.mock("@chatcenter/shared", () => ({
  prisma: {
    productIndex: {
      findMany: vi.fn(async ({ where }: any) => H.rows.filter((r) => r.tenantId === where.tenantId && r.storeKey === where.storeKey)),
    },
  },
  getRedis: () => H.redis,
  SHOPIFY_OPERATION: { CATALOG: "catalog" },
  authenticate: (req: any, _res: any, next: any) => { req.user = { userId: "u1", role: req.headers["x-role"] || "ADMIN" }; next(); },
  resolveTenant: (req: any, _res: any, next: any) => { req.tenantId = req.headers["x-tenant"] || "tA"; next(); },
  requireOnboardingOrActiveTenant: () => (_req: any, _res: any, next: any) => next(),
  requirePermissionOrRole: (perm: string) => (req: any, res: any, next: any) =>
    req.headers["x-deny"] === perm ? res.status(403).json({ error: "Forbidden" }) : next(),
}));
vi.mock("../services/connectors/integration-framework", () => ({
  loadConnection: vi.fn(async ({ tenantId, slug }: any) => H.conns[`${tenantId}|${slug}`] ?? null),
}));
vi.mock("../services/connectors/woocommerce.adapter", () => ({
  wooIndexStoreKey: (u: string, lang: string | null) => (lang ? `${u}|${lang}` : u),
  productLanguage: (_a: any, c: any) => c?.lang ?? null,
}));
vi.mock("../services/product-index-sync.service", () => ({ syncAllProductIndexes: (...a: any[]) => H.sync(...a) }));
vi.mock("../services/product-index.service", async (orig) => ({
  priceNow: ((await orig()) as any).priceNow,
  shownVariants: ((await orig()) as any).shownVariants,
  copyColumnsReady: async () => true,
  normalize: (t: unknown) => String(t ?? "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim(),
  stem: (w: string) => (w.length > 3 && /s$/.test(w) ? w.slice(0, -1) : w),
}));

import router from "../routes/products-index";
import { startTenantProductSync, matchesQuery, PRODUCTS_PAGE_SIZE } from "../services/product-index-screen.service";

const app = () => { const a = express(); a.use(express.json()); a.use("/api/products", router); return a; };
const row = (tenantId: string, storeKey: string, productId: string, title: string, extra: any = {}) =>
  ({ tenantId, storeKey, productId, title, categories: [], priceSnapshot: "347", stockSnapshot: "instock", updatedAt: new Date("2026-12-01T10:00:00Z"), ...extra });

beforeEach(() => {
  H.store.clear();
  H.clock.now = 1_000_000;
  H.rows = [];
  H.conns = {
    "tA|shopify": { config: { shopDomain: "a.myshopify.com", currency: "ILS" }, credentials: {} },
    "tB|woocommerce": { config: { storeUrl: "https://b.example", lang: "he" }, credentials: {} },
  };
  H.sync.mockReset();
  H.sync.mockResolvedValue([{ tenantId: "tA", slug: "shopify", result: { total: 2, embedded: 1, unchanged: 1, snapshots: 0, removed: 0 } }]);
});

describe("GET /api/products/index", () => {
  it("★ lists only the caller's tenant's store, never another tenant's rows", async () => {
    H.rows = [
      row("tA", "shopify:a.myshopify.com", "1", "Blue dress", { categories: ["Dresses", "summer"] }),
      row("tB", "https://b.example|he", "9", "Blue dress of B"),
      row("tB", "shopify:a.myshopify.com", "8", "Same key, other tenant"),
    ];
    const a = await request(app()).get("/api/products/index").set("x-tenant", "tA");
    expect(a.status).toBe(200);
    expect(a.headers["cache-control"]).toBe("private, no-store");
    expect(a.body).toMatchObject({
      total: 1,
      store: { slug: "shopify" },
      lastSyncedAt: "2026-12-01T10:00:00.000Z",
      sync: { state: "idle", startedAt: null, finishedAt: null },
      items: [{ id: "1", title: "Blue dress", price: "347", regularPrice: null, salePrice: null, saleTo: null, imageUrl: null, currency: "ILS", variants: [], inStock: true, categories: ["Dresses", "summer"], updatedAt: "2026-12-01T10:00:00.000Z" }],
      nextCursor: null,
    });
    const b = await request(app()).get("/api/products/index").set("x-tenant", "tB");
    expect(b.body.items.map((i: any) => i.id)).toEqual(["9"]);
    expect(b.body.items[0].currency).toBeNull();
  });

  it("★ an empty catalogue, and no store at all, are both an empty list", async () => {
    const empty = await request(app()).get("/api/products/index").set("x-tenant", "tA");
    expect(empty.status).toBe(200);
    expect(empty.body).toEqual({ total: 0, lastSyncedAt: null, store: { slug: "shopify" }, sync: { state: "idle", startedAt: null, finishedAt: null }, items: [], nextCursor: null });
    const none = await request(app()).get("/api/products/index").set("x-tenant", "tC");
    expect(none.body).toMatchObject({ total: 0, store: null, items: [], nextCursor: null });
  });

  it("searches by title, category or tag with keywords; every word must match", async () => {
    H.rows = [
      row("tA", "shopify:a.myshopify.com", "1", "Blue dress", { categories: ["Dresses"] }),
      row("tA", "shopify:a.myshopify.com", "2", "Red scarf", { categories: ["Accessories", "sale"], stockSnapshot: "outofstock" }),
      row("tA", "shopify:a.myshopify.com", "3", "שמלת ערב", { categories: ["שמלות"], stockSnapshot: null }),
    ];
    const q = async (s: string) => (await request(app()).get("/api/products/index").query({ q: s })).body;
    expect((await q("dress")).items.map((i: any) => i.id)).toEqual(["1"]);
    expect((await q("sale")).items.map((i: any) => i.id)).toEqual(["2"]);
    expect((await q("scarves")).items).toEqual([]);
    expect((await q("red sale")).items.map((i: any) => i.id)).toEqual(["2"]);
    expect((await q("red dress")).items).toEqual([]);
    const he = await q("שמלת");
    expect(he.items.map((i: any) => i.id)).toEqual(["3"]);
    expect(he.items[0].inStock).toBeNull();
    expect((await q("scarf")).items[0].inStock).toBe(false);
    expect(matchesQuery({ title: "Blue dresses", categories: [] }, "  ")).toBe(true);
  });

  it("pages by cursor, 50 at a time, in title order", async () => {
    H.rows = Array.from({ length: 120 }, (_, i) => row("tA", "shopify:a.myshopify.com", String(i), `P ${String(i).padStart(3, "0")}`));
    const p1 = (await request(app()).get("/api/products/index")).body;
    expect(p1.total).toBe(120);
    expect(p1.items).toHaveLength(PRODUCTS_PAGE_SIZE);
    expect(p1.items[0].title).toBe("P 000");
    const p3 = (await request(app()).get("/api/products/index").query({ cursor: (await request(app()).get("/api/products/index").query({ cursor: p1.nextCursor })).body.nextCursor })).body;
    expect(p3.items.map((i: any) => i.title)).toEqual(Array.from({ length: 20 }, (_, i) => `P ${String(100 + i)}`));
    expect(p3.nextCursor).toBeNull();
    expect((await request(app()).get("/api/products/index").query({ cursor: "garbage!" })).body.items[0].title).toBe("P 000");
  });

  it("a missing table reads as an empty catalogue", async () => {
    const { prisma } = await import("@chatcenter/shared");
    (prisma as any).productIndex.findMany.mockRejectedValueOnce(new Error('relation "product_index" does not exist'));
    const res = await request(app()).get("/api/products/index");
    expect(res.status).toBe(200);
    expect(res.body.items).toEqual([]);
  });

  it("needs the read permission", async () => {
    expect((await request(app()).get("/api/products/index").set("x-deny", "ai:knowledge:read")).status).toBe(403);
  });
});

describe("POST /api/products/index/sync", () => {
  it("★ starts a sync of this tenant's store only, then reports it on GET", async () => {
    const res = await request(app()).post("/api/products/index/sync").set("x-tenant", "tA");
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ started: true });
    await new Promise((r) => setTimeout(r, 10));
    const stores = await H.sync.mock.calls[0][0].stores();
    expect(stores).toEqual([{ tenantId: "tA", slug: "shopify" }]);
    const after = (await request(app()).get("/api/products/index").set("x-tenant", "tA")).body;
    expect(after.sync.state).toBe("idle");
    expect(after.sync.finishedAt).toBeTruthy();
    expect(after.lastSyncedAt).toBe(after.sync.finishedAt);
  });

  it("★ one at a time: a second start while one runs is 429 running", async () => {
    let release!: () => void;
    H.sync.mockImplementation(() => new Promise((r) => { release = () => r([{ tenantId: "tA", slug: "shopify", result: { total: 0 } }]); }));
    const first = await startTenantProductSync("tA");
    expect(first.started).toBe(true);
    expect((await request(app()).get("/api/products/index")).body.sync.state).toBe("running");
    const second = await request(app()).post("/api/products/index/sync");
    expect(second.status).toBe(429);
    expect(second.body).toEqual({ error: "rate_limited", reason: "running", retryAfter: 60 });
    release();
    await first.done;
  });

  it("★ at most one start per 10 minutes per tenant, with retryAfter; another tenant is not held", async () => {
    await (await startTenantProductSync("tA")).done;
    H.clock.now += 4 * 60_000;
    const soon = await request(app()).post("/api/products/index/sync").set("x-tenant", "tA");
    expect(soon.status).toBe(429);
    expect(soon.body).toEqual({ error: "rate_limited", reason: "too_soon", retryAfter: 360 });
    expect(soon.headers["retry-after"]).toBe("360");
    // The refused start left no lock behind.
    expect(H.store.has("product_index_sync:lock:tA")).toBe(false);
    H.sync.mockResolvedValue([{ tenantId: "tB", slug: "woocommerce", result: { total: 0 } }]);
    expect((await request(app()).post("/api/products/index/sync").set("x-tenant", "tB")).status).toBe(202);
    H.clock.now += 6 * 60_000 + 1000;
    H.sync.mockResolvedValue([{ tenantId: "tA", slug: "shopify", result: { total: 0 } }]);
    expect((await request(app()).post("/api/products/index/sync").set("x-tenant", "tA")).status).toBe(202);
  });

  it("a failed sync shows as failed and frees the lock", async () => {
    H.sync.mockResolvedValue([{ tenantId: "tA", slug: "shopify", result: null }]);
    await (await startTenantProductSync("tA")).done;
    const s = (await request(app()).get("/api/products/index")).body;
    expect(s.sync).toMatchObject({ state: "failed", error: "sync_failed" });
    expect(H.store.has("product_index_sync:lock:tA")).toBe(false);
  });

  it("no store connected is 409 no_store; the manage permission is required", async () => {
    expect((await request(app()).post("/api/products/index/sync").set("x-tenant", "tC")).body).toEqual({ error: "no_store" });
    expect((await request(app()).post("/api/products/index/sync").set("x-deny", "ai:knowledge:write")).status).toBe(403);
    expect(H.sync).not.toHaveBeenCalled();
  });
});

describe("★ the screen shows the copy (2026-12-07)", () => {
  it("regular price, the sale only inside its window, image, the row's currency, variants (50 at most)", async () => {
    const { screenCopy } = await import("../services/product-index-screen.service");
    const now = Date.parse("2026-12-07T12:00:00Z");
    const variants = Array.from({ length: 60 }, (_, i) => ({ id: String(i), title: `V${i}`, price: "90", regularPrice: "120", salePrice: i === 0 ? "90" : null, saleFrom: null, saleTo: i === 0 ? "2026-12-31T00:00:00.000Z" : null, inStock: i % 2 === 0, qty: i }));
    const base = { productId: "1", title: "Dress", categories: [], priceSnapshot: "90", stockSnapshot: "instock", updatedAt: new Date(now), regularPrice: "120", salePrice: "90", saleFrom: null, saleTo: "2026-12-10T00:00:00.000Z", currency: "USD", imageUrl: "https://s.example/d.jpg", variants };
    const c = screenCopy(base as any, "ILS", now);
    expect(c).toMatchObject({ regularPrice: "120", salePrice: "90", saleTo: "2026-12-10T00:00:00.000Z", imageUrl: "https://s.example/d.jpg", currency: "USD" });
    expect(c.variants).toHaveLength(50);
    expect(c.variants[0]).toEqual({ title: "V0", price: "120", salePrice: "90", inStock: true, qty: 0 });
    expect(c.variants[1]).toEqual({ title: "V1", price: "120", salePrice: null, inStock: false, qty: 1 });
    const after = screenCopy(base as any, "ILS", Date.parse("2026-12-11T00:00:00Z"));
    expect(after).toMatchObject({ regularPrice: "120", salePrice: null, saleTo: null });
    expect(screenCopy({ ...base, currency: null } as any, "ILS", now).currency).toBe("ILS");
  });
});
