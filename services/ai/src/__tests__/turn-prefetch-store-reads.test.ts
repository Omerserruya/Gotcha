/**
 * A turn's product reads stay inside the turn's wait (2026-12-09, Smoovee prod: a copy miss went on to a live category
 * check and three store searches, 9.4 s against the 8 s cap):
 *  (a) the reply engine's prefetch (purpose "prefetch") stops at a complete, fresh product copy that finds nothing;
 *      the model's own search, and a copy that is partial or old, still read the store;
 *  (b) a turn never waits on the store's live categories read: with nothing cached it goes on without a category and
 *      the read fills the cache in the background for the next turn.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../services/ai.service", () => ({ generateEmbeddings: vi.fn(async () => []), generateResponse: vi.fn(), getMicroModel: () => "m" }));
vi.mock("@chatcenter/shared", async (importOriginal) => {
  const actual: any = await importOriginal();
  return { ...actual, assertPublicUrl: vi.fn(async () => undefined), getRedis: () => ({ get: async () => null, set: async () => "OK" }) };
});

import Woo from "../services/connectors/woocommerce.adapter";
import { _setProductIndexDeps, markCopyComplete, copyCompleteAndFresh, syncProductIndex } from "../services/product-index.service";

const marks = new Map<string, string>();
const fakeMarks = { read: async (t: string, k: string) => marks.get(`${t}|${k}`) ?? null, write: async (t: string, k: string, v: string) => { marks.set(`${t}|${k}`, v); } };
const row = (o: any = {}) => ({
  productId: "11", title: "Walnut stand", categories: ["Stands"], docText: "Walnut stand", docHash: "h", embedding: [], priceSnapshot: "100", stockSnapshot: "instock",
  regularPrice: "100", salePrice: null, saleFrom: null, saleTo: null, currency: "ILS", imageUrl: null, variants: [], permalink: null,
  copyHash: "c", refreshedAt: new Date(), ...o,
});
let rows: any[] = [];
let calls: string[] = [];
let hangCategories = false;

const search = (store: string, query: string, ctx: any = {}) =>
  Woo.execute({ toolName: "list_products", args: { query, per_page: 6 }, credentials: { consumerKey: "ck", consumerSecret: "cs" }, config: { storeUrl: store }, ctx: { tenantId: "t1", accessScope: "customer", ...ctx } } as any);

beforeEach(() => {
  calls = []; marks.clear(); hangCategories = false;
  rows = [row()];
  _setProductIndexDeps({ db: { list: async () => rows, hashes: async () => [], upsert: async () => {}, updateSnapshots: async () => {}, remove: async () => 0, touch: async () => {} } as any, marks: fakeMarks });
  vi.stubGlobal("fetch", vi.fn((url: string) => {
    calls.push(String(url));
    if (String(url).includes("/products/categories") && hangCategories) return new Promise(() => {});
    const body = String(url).includes("/products/categories") ? [{ id: 5, name: "Stands", count: 3 }] : [];
    return Promise.resolve({ ok: true, status: 200, headers: new Headers(), json: async () => body, text: async () => JSON.stringify(body) });
  }));
});
afterEach(() => { vi.unstubAllGlobals(); _setProductIndexDeps(); delete process.env.PRODUCT_COPY_ANSWERS; delete process.env.PRODUCT_INDEX_SEARCH; });

const storeSearches = () => calls.filter((u) => /\/products\?/.test(u) && /search=/.test(u));

describe("(a) the prefetch stops at a complete, fresh copy", () => {
  beforeEach(() => { process.env.PRODUCT_COPY_ANSWERS = "on"; process.env.PRODUCT_INDEX_SEARCH = "on"; });

  it("complete and fresh: a copy miss is the answer, no store search", async () => {
    const store = "https://a1.example.com";
    await markCopyComplete("t1", (await import("../services/connectors/woocommerce.adapter")).wooIndexStoreKey(store, null));
    const out: any = await search(store, "the price yesterday was 134", { purpose: "prefetch" });
    expect(out).toEqual([]);
    expect(storeSearches()).toEqual([]);
  });

  it("the model's own search (no purpose) still reads the store", async () => {
    const store = "https://a2.example.com";
    await markCopyComplete("t1", (await import("../services/connectors/woocommerce.adapter")).wooIndexStoreKey(store, null));
    await search(store, "the price yesterday was 134");
    expect(storeSearches().length).toBeGreaterThan(0);
  });

  it("never completed, or completed longer ago than the copy's fresh window: the store is read", async () => {
    const { wooIndexStoreKey } = await import("../services/connectors/woocommerce.adapter");
    const s1 = "https://a3.example.com";
    await search(s1, "the price yesterday was 134", { purpose: "prefetch" });
    expect(storeSearches().length).toBeGreaterThan(0);
    calls = [];
    const s2 = "https://a4.example.com";
    await markCopyComplete("t1", wooIndexStoreKey(s2, null), new Date(Date.now() - 7 * 3600_000));
    await search(s2, "the price yesterday was 134", { purpose: "prefetch" });
    expect(storeSearches().length).toBeGreaterThan(0);
  });
});

describe("the complete mark", () => {
  it("a complete sync that wrote every product marks it; a partial one does not", async () => {
    await syncProductIndex({ tenantId: "t9", storeKey: "s-part", products: [{ id: 1, name: "A" }], complete: false });
    expect(await copyCompleteAndFresh("t9", "s-part")).toBe(false);
    // The embedding mock returns no vectors: a product left unwritten keeps the copy incomplete.
    await syncProductIndex({ tenantId: "t9", storeKey: "s-miss", products: [{ id: 1, name: "A" }], complete: true });
    expect(await copyCompleteAndFresh("t9", "s-miss")).toBe(false);
    _setProductIndexDeps({ db: { list: async () => [], hashes: async () => [], upsert: async () => {}, updateSnapshots: async () => {}, remove: async () => 0 } as any, embed: async (_t: string, docs: string[]) => docs.map(() => [1, 0]), marks: fakeMarks } as any);
    await syncProductIndex({ tenantId: "t9", storeKey: "s-full", products: [{ id: 1, name: "A" }], complete: true });
    expect(await copyCompleteAndFresh("t9", "s-full")).toBe(true);
  });
});

describe("(b) a turn never waits on the live categories read", () => {
  it("nothing cached and the read hangs: the turn's search still answers", async () => {
    hangCategories = true;
    const out = await Promise.race([search("https://b1.example.com", "walnut stands"), new Promise((r) => setTimeout(() => r("TIMED_OUT"), 3000))]);
    expect(out).not.toBe("TIMED_OUT");
  });

  it("the background read fills the cache, and the next turn uses it", async () => {
    const store = "https://b2.example.com";
    await search(store, "walnut stands");
    await new Promise((r) => setTimeout(r, 20));
    expect(calls.some((u) => u.includes("/products/categories"))).toBe(true);
    calls = [];
    await search(store, "walnut stands");
    expect(calls.some((u) => u.includes("/products/categories"))).toBe(false);
  });
});
