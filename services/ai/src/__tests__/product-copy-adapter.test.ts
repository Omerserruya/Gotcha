/** The Woo adapter answering get_product from the copy (PRODUCT_COPY_ANSWERS), and the store when the copy cannot. */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../services/ai.service", () => ({ generateEmbeddings: vi.fn(async () => []) }));
vi.mock("@chatcenter/shared", async (importOriginal) => {
  const actual: any = await importOriginal();
  return { ...actual, assertPublicUrl: vi.fn(async () => undefined), getRedis: () => ({ get: async () => null, set: async () => "OK" }) };
});

import Woo from "../services/connectors/woocommerce.adapter";
import { _setProductIndexDeps } from "../services/product-index.service";

const calls: string[] = [];
const row = (o: any = {}) => ({
  productId: "11", title: "Linen shirt", categories: [], docText: "", docHash: "h", embedding: [], priceSnapshot: "100", stockSnapshot: "instock",
  regularPrice: "100", salePrice: "80", saleFrom: null, saleTo: null, currency: "ILS", imageUrl: null, variants: [], permalink: "https://shop.example.com/p/linen",
  copyHash: "c", refreshedAt: new Date(), ...o,
});
let rows: any[] = [];
const run = (args: any, tenantId = "t1") =>
  Woo.execute({ toolName: "get_product", args, credentials: { consumerKey: "ck", consumerSecret: "cs" }, config: { storeUrl: "https://shop.example.com" }, ctx: { tenantId } } as any);

beforeEach(() => {
  calls.length = 0;
  _setProductIndexDeps({ db: { list: async () => rows, hashes: async () => [], upsert: async () => {}, updateSnapshots: async () => {}, remove: async () => 0 } as any });
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    calls.push(url);
    return { ok: true, status: 200, headers: new Headers(), json: async () => ({ id: 11, name: "Linen shirt (live)", price: "100", status: "publish", categories: [] }), text: async () => "" };
  }));
});
afterEach(() => { vi.unstubAllGlobals(); _setProductIndexDeps(); delete process.env.PRODUCT_COPY_ANSWERS; });

describe("get_product from the copy", () => {
  it("on, fresh row: the copy's price with the sale, no store read", async () => {
    process.env.PRODUCT_COPY_ANSWERS = "on";
    rows = [row()];
    const p: any = await run({ product_id: 11 });
    expect(p).toMatchObject({ id: 11, price: "80", regular_price: "100", on_sale: true, from_copy: true, permalink: "https://shop.example.com/p/linen" });
    expect(calls).toEqual([]);
  });
  it("on, stale row: read from the store", async () => {
    process.env.PRODUCT_COPY_ANSWERS = "on";
    rows = [row({ productId: "11", refreshedAt: new Date(Date.now() - 7 * 3600_000) })];
    const p: any = await run({ product_id: 11 }, "t2");
    expect(p.name).toBe("Linen shirt (live)");
    expect(calls.some((u) => u.includes("/products/11"))).toBe(true);
  });
  it("a tenant list: only the listed tenant answers from the copy", async () => {
    process.env.PRODUCT_COPY_ANSWERS = "t-demo";
    rows = [row()];
    expect(((await run({ product_id: 11 }, "t-demo")) as any).from_copy).toBe(true);
    expect(calls).toEqual([]);
    expect(((await run({ product_id: 11 }, "t-other")) as any).from_copy).toBeUndefined();
  });
  it("off (the default): the store, as before", async () => {
    rows = [row()];
    const p: any = await run({ product_id: 11 }, "t3");
    expect(p.from_copy).toBeUndefined();
    expect(calls.some((u) => u.includes("/products/11"))).toBe(true);
  });
});

describe("the promotions source (list_products on_sale) from the copy", () => {
  const list = (tenantId: string) =>
    Woo.execute({ toolName: "list_products", args: { on_sale: true, per_page: 6 }, credentials: { consumerKey: "ck", consumerSecret: "cs" }, config: { storeUrl: "https://shop.example.com" }, ctx: { tenantId } } as any);
  const day = 86_400_000;
  it("on: products on sale now (own or a variant's), biggest cut first; ended sales and sold-out left out; no store read", async () => {
    process.env.PRODUCT_COPY_ANSWERS = "t-sale";
    rows = [
      row({ productId: "1", title: "A", regularPrice: "100", salePrice: "90" }),
      row({ productId: "2", title: "B", regularPrice: "100", salePrice: "50" }),
      row({ productId: "3", title: "C", regularPrice: "100", salePrice: "70", saleTo: new Date(Date.now() - day).toISOString() }),
      row({ productId: "4", title: "D", regularPrice: "200", salePrice: null, variants: [
        { id: "41", title: "S", price: "200", regularPrice: "200", salePrice: "140", saleFrom: null, saleTo: null, inStock: true, qty: 1 },
        { id: "42", title: "M", price: "200", regularPrice: "200", salePrice: null, saleFrom: null, saleTo: null, inStock: true, qty: 1 },
      ] }),
      row({ productId: "5", title: "E", regularPrice: "100", salePrice: "10", stockSnapshot: "outofstock" }),
      row({ productId: "6", title: "F", regularPrice: "100", salePrice: null }),
    ];
    const out: any = await list("t-sale");
    expect(out.map((p: any) => p.id)).toEqual([2, 4, 1]);
    expect(out[0]).toMatchObject({ price: "50", regular_price: "100", on_sale: true, from_copy: true });
    expect(calls).toEqual([]);
  });
  it("off for this tenant: the store's on-sale list, as before", async () => {
    process.env.PRODUCT_COPY_ANSWERS = "t-sale";
    rows = [row({ productId: "2", regularPrice: "100", salePrice: "50" })];
    await list("t-not-listed");
    expect(calls.some((u) => u.includes("on_sale=true"))).toBe(true);
  });
});
