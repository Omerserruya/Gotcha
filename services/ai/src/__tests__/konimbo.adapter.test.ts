/**
 * Konimbo (store) adapter, catalogue and events (2026-11-27, Omer's batch item C). The store's API is a fetch double
 * and Redis an in-memory double; nothing leaves the process.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const mem = vi.hoisted(() => {
  const kv = new Map<string, string>(); const hashes = new Map<string, Map<string, string>>();
  return {
    kv, hashes,
    redis: {
      incr: async (k: string) => { const n = Number(kv.get(k) ?? 0) + 1; kv.set(k, String(n)); return n; },
      expire: async () => 1,
      get: async (k: string) => kv.get(k) ?? null,
      set: async (k: string, v: string) => { kv.set(k, v); return "OK"; },
      del: async (...ks: string[]) => { for (const k of ks) { kv.delete(k); hashes.delete(k); } return 1; },
      hset: async (k: string, f: string, v: string) => { if (!hashes.has(k)) hashes.set(k, new Map()); hashes.get(k)!.set(f, v); return 1; },
      hdel: async (k: string, f: string) => { hashes.get(k)?.delete(f); return 1; },
      hvals: async (k: string) => [...(hashes.get(k)?.values() ?? [])],
    },
  };
});
vi.mock("@chatcenter/shared", async (orig) => ({ ...((await orig()) as any), getRedis: () => mem.redis }));

import { KonimboAdapter, konimboRequest, takeKonimboCall, compactOrder, testKonimboConnection, KONIMBO_CALL_BUDGET } from "../services/connectors/konimbo.adapter";
import { compactItem, upsertKonimboItems, searchKonimboCatalog, syncKonimboCatalog } from "../services/konimbo-catalog.service";
import { handleKonimboEvent, konimboKeyHash } from "../services/konimbo-events.service";
import { konimboOrderSignals } from "../services/commerce-measure/attribution";
import { protectedToolsFor, checkResultAllowed } from "../services/connectors/customer-access-guard";

const res = (status: number, body: any, headers: Record<string, string> = {}) => ({ ok: status < 400, status, headers: { get: (h: string) => headers[h.toLowerCase()] ?? null }, text: async () => (body == null ? "" : JSON.stringify(body)) }) as any;
const ITEM = { id: 454825, title: "קמח תורמוס מתוק", price: 29, origin_price: 35, quantity: 12, code: "LUP-1", store_category_title: "קמחים", slug: "item/454825", images: [{ url: "https://cdn.example/l.jpg" }], visible: true };
const run = (toolName: string, args: any, f: any, config: any = { storeUrl: "https://shop.example" }) => {
  (KonimboAdapter as any).__fetch = f; (KonimboAdapter as any).__redis = mem.redis;
  return KonimboAdapter.execute({ ctx: { tenantId: "t1", tenantIntegrationId: "ti1", conversationId: "c1" }, toolName, args, credentials: { apiToken: "TOKEN-1" }, config });
};

beforeEach(() => { mem.kv.clear(); mem.hashes.clear(); });

describe("★ Konimbo requests", () => {
  it("GET carries the token as the query; PUT in the body; the token never in an error", async () => {
    const f = vi.fn(async () => res(200, { id: 1 }));
    await konimboRequest("GET", "/items/1", "TOKEN-1", { fetch: f as any, redis: mem.redis });
    expect(String((f.mock.calls[0] as any)[0])).toBe("https://api.konimbo.co.il/v1/items/1?token=TOKEN-1");
    await konimboRequest("PUT", "/orders/9", "TOKEN-1", { fetch: f as any, redis: mem.redis, body: { order: { statuses: [] } } });
    expect(JSON.parse((f.mock.calls[1] as any)[1].body)).toEqual({ token: "TOKEN-1", order: { statuses: [] } });
    const bad = vi.fn(async () => res(422, { error: "bad ?token=TOKEN-1" }));
    await expect(konimboRequest("GET", "/items/1", "TOKEN-1", { fetch: bad as any, redis: mem.redis })).rejects.toThrow(/konimbo_422/);
    await expect(konimboRequest("GET", "/items/1", "TOKEN-1", { fetch: bad as any, redis: mem.redis })).rejects.not.toThrow(/TOKEN-1/);
  });
  it("401 at the store's limit is a rate limit, not a bad token; our own budget refuses before the store's", async () => {
    const limited = vi.fn(async () => res(401, null, { "x-rate-limit-current": "100", "x-rate-limit-maximum": "100" }));
    await expect(konimboRequest("GET", "/items", "T", { fetch: limited as any, redis: mem.redis })).rejects.toThrow(/konimbo_429/);
    for (let i = 1; i < KONIMBO_CALL_BUDGET; i++) await takeKonimboCall("T2", mem.redis);
    expect(await takeKonimboCall("T2", mem.redis)).toBe(true);
    expect(await takeKonimboCall("T2", mem.redis)).toBe(false);
  });
  it("only Konimbo's API: a next link elsewhere is refused", async () => {
    await expect(konimboRequest("GET", "https://evil.example/x", "T", { fetch: vi.fn() as any, redis: mem.redis })).rejects.toThrow(/konimbo_400/);
  });
});

describe("★ the local catalogue", () => {
  it("compactItem: price, sale, stock from quantity or variants, the product page link", () => {
    expect(compactItem(ITEM, "https://shop.example/")).toMatchObject({ id: "454825", price: 29, original_price: 35, on_sale: true, in_stock: true, url: "https://shop.example/item/454825" });
    expect(compactItem({ id: 2, title: "x", inventory: [{ free: 0 }, { free: 0 }] })).toMatchObject({ in_stock: false, quantity: 0 });
    expect(compactItem({ id: 3, title: "y" })).toMatchObject({ in_stock: null, url: null });
    expect(compactItem({ title: "no id" })).toBeNull();
  });
  it("★ search: Hebrew prefixes, all words first, price and stock filters, hidden items removed", async () => {
    await upsertKonimboItems("t1", [ITEM, { id: 2, title: "קמח כוסמין", price: 18, quantity: 0, visible: true }, { id: 3, title: "תורמוס כבוש", price: 12, quantity: 5 }], mem.redis);
    const r = await searchKonimboCatalog("t1", "יש לכם קמח התורמוס?", { storeUrl: "https://shop.example" }, mem.redis);
    expect(r[0].title).toBe("קמח תורמוס מתוק");
    expect(r[0].url).toBe("https://shop.example/item/454825");
    expect((await searchKonimboCatalog("t1", "קמח", { inStockOnly: true }, mem.redis)).map((x) => x.id)).toEqual(["454825"]);
    expect((await searchKonimboCatalog("t1", "תורמוס", { maxPrice: 20 }, mem.redis)).map((x) => x.id)).toEqual(["3"]);
    await upsertKonimboItems("t1", [{ ...ITEM, visible: false }], mem.redis);
    expect((await searchKonimboCatalog("t1", "תורמוס מתוק", {}, mem.redis)).map((x) => x.id)).not.toContain("454825");
    expect(await searchKonimboCatalog("t2", "קמח", {}, mem.redis)).toEqual([]);
  });
  it("★ sync: a full sync in chunks from its cursor, then incremental by updated_at_min", async () => {
    const pages: Record<string, any> = { "/items": { data: [ITEM], next: "https://api.konimbo.co.il/v1/items?page=2" }, "https://api.konimbo.co.il/v1/items?page=2": { data: [{ id: 2, title: "קמח כוסמין" }], next: null } };
    const request = vi.fn(async (_m: string, path: string, _t: string, o: any) => (o?.query?.updated_at_min ? { data: [{ id: 9, title: "חדש" }], next: null } : pages[path]));
    const a = await syncKonimboCatalog("t1", "T", { request: request as any, redis: mem.redis, pages: 1, now: new Date("2026-11-27T10:00:00Z") });
    expect(a).toMatchObject({ mode: "full", pages: 1, done: false });
    const b = await syncKonimboCatalog("t1", "T", { request: request as any, redis: mem.redis, pages: 1, now: new Date("2026-11-27T10:10:00Z") });
    expect(b).toMatchObject({ mode: "full", done: true });
    expect((request.mock.calls[1] as any)[1]).toBe("https://api.konimbo.co.il/v1/items?page=2");
    const c = await syncKonimboCatalog("t1", "T", { request: request as any, redis: mem.redis, now: new Date("2026-11-27T10:20:00Z") });
    expect(c).toMatchObject({ mode: "incremental", done: true });
    expect((request.mock.calls[2] as any)[3].query.updated_at_min).toBe("2026-11-27T10:10:00.000Z");
    expect((await searchKonimboCatalog("t1", "חדש", {}, mem.redis)).length).toBe(1);
  });
});

describe("★ Konimbo tools", () => {
  it("search_items reads the catalogue, not the store", async () => {
    await upsertKonimboItems("t1", [ITEM], mem.redis);
    const f = vi.fn();
    expect(await run("konimbo.search_items", { query: "קמח תורמוס" }, f)).toMatchObject({ count: 1, items: [{ title: "קמח תורמוס מתוק", price: 29 }] });
    expect(f).not.toHaveBeenCalled();
  });
  it("get_order: the order with its owner's phone and email on top, for the guard", async () => {
    const f = vi.fn(async () => res(200, { id: 77, status_option_title: "נשלח", total_price: 120, name: "דנה", phone: "050-1234567", email: "d@x.co", items: [{ title: "קמח", quantity: 2, price: 29 }], statuses: [{ status_option_title: "התקבל", created_at: "2026-11-25" }] }));
    expect(await run("konimbo.get_order", { order_id: "77" }, f)).toMatchObject({ id: 77, status: "נשלח", phone: "050-1234567", email: "d@x.co", items: [{ title: "קמח" }] });
  });
  it("★ the guard: get_order and add_order_status are the customer's own only", () => {
    expect(protectedToolsFor("konimbo")?.has("get_order")).toBe(true);
    expect(protectedToolsFor("konimbo")?.has("add_order_status")).toBe(true);
    const me = { phoneSuffixes: new Set(["501234567"]), emails: new Set<string>(), customerIds: new Set<string>(), conversationId: "c1", channelSenderId: "972501234567" };
    expect(checkResultAllowed(me, "get_order", compactOrder({ id: 1, phone: "050-1234567", email: "d@x.co" }), "woocommerce").allowed).toBe(true);
    expect(checkResultAllowed(me, "get_order", compactOrder({ id: 2, phone: "052-7654321", email: "other@x.co" }), "woocommerce").allowed).toBe(false);
  });
  it("add_order_status: the statuses body; the same arguments again return the first result", async () => {
    const f = vi.fn(async () => res(200, { id: 77, status_option_title: "בוטל" }));
    const args = { order_id: "77", status: "בוטל", comment: "לבקשת הלקוחה" };
    expect(await run("konimbo.add_order_status", args, f)).toMatchObject({ updated: true });
    await run("konimbo.add_order_status", args, f);
    expect(f).toHaveBeenCalledTimes(1);
    expect(JSON.parse((f.mock.calls[0] as any)[1].body).order.statuses[0]).toMatchObject({ status_option_title: "בוטל", comment: "לבקשת הלקוחה" });
    const t = Object.fromEntries(KonimboAdapter.tools().map((x) => [x.name, x]));
    expect(t["konimbo.add_order_status"]).toMatchObject({ category: "ACTION", riskLevel: "HIGH" });
  });
  it("the connect probe: one read; a bad token is invalid_token", async () => {
    expect(await testKonimboConnection({ apiToken: "T" }, vi.fn(async () => res(200, [])) as any, mem.redis)).toEqual({ ok: true });
    expect(await testKonimboConnection({ apiToken: "T" }, vi.fn(async () => res(401, null)) as any, mem.redis)).toEqual({ ok: false, error: "invalid_token" });
  });
});

describe("★ Konimbo events", () => {
  it("order_created is measured as an order from its phone and email", async () => {
    const attribute = vi.fn(async () => "recorded" as any);
    expect(await handleKonimboEvent("t1", "order_created", { order: { id: 5, total_price: 99, phone: "0501234567", email: "d@x.co", created_at: "2026-11-27T09:00:00Z" } }, { attribute })).toBe("order:recorded");
    expect(konimboOrderSignals({ id: 5, total_price: 99, phone: "0501234567", email: "d@x.co", created_at: "2026-11-27T09:00:00Z" })).toMatchObject({ orderId: "5", total: 99, currency: "ILS", phone: "0501234567", email: "d@x.co" });
  });
  it("the key hash is stable and never the secret itself", () => {
    expect(konimboKeyHash("abc")).toBe(konimboKeyHash("abc"));
    expect(konimboKeyHash("abc")).not.toContain("abc");
  });
});

describe("★ one connect check for both routes (2026-11-27)", () => {
  it("validate(): a bad token is CREDENTIALS_INVALID, an unreachable store CONNECTION_FAILED, never raw text", async () => {
    (KonimboAdapter as any).__redis = mem.redis;
    (KonimboAdapter as any).__fetch = vi.fn(async () => res(401, null));
    expect(await KonimboAdapter.validate!({ ctx: { tenantId: "t1", tenantIntegrationId: "" }, credentials: { apiToken: "T" }, config: {} })).toEqual({ ok: false, code: "CREDENTIALS_INVALID", error: "The API token is not right." });
    (KonimboAdapter as any).__fetch = vi.fn(async () => { throw new Error("ECONNRESET"); });
    expect(await KonimboAdapter.validate!({ ctx: { tenantId: "t1", tenantIntegrationId: "" }, credentials: { apiToken: "T" }, config: {} })).toMatchObject({ ok: false, code: "CONNECTION_FAILED" });
  });
  it("connectPreflight: Konimbo with no public base is refused (503, a code), with one it goes on; other systems untouched", async () => {
    const { connectPreflight } = await import("../services/connect-lifecycle.service");
    const keep = { a: process.env.APP_PUBLIC_URL, w: process.env.WEBHOOK_PUBLIC_URL, f: process.env.FRONTEND_URL };
    delete process.env.APP_PUBLIC_URL; delete process.env.WEBHOOK_PUBLIC_URL; delete process.env.FRONTEND_URL;
    expect(await connectPreflight("konimbo")).toMatchObject({ status: 503, body: { code: "KONIMBO_WEBHOOK_BASE_MISSING" } });
    expect(await connectPreflight("baldar")).toBeNull();
    process.env.FRONTEND_URL = "https://app.example";
    expect(await connectPreflight("konimbo")).toBeNull();
    Object.assign(process.env, { ...(keep.a ? { APP_PUBLIC_URL: keep.a } : {}), ...(keep.w ? { WEBHOOK_PUBLIC_URL: keep.w } : {}), ...(keep.f ? { FRONTEND_URL: keep.f } : {}) });
    if (!keep.f) delete process.env.FRONTEND_URL;
  });
});
