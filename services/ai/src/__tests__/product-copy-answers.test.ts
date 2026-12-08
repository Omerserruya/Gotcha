/** Answers from the product copy (2026-12-07, Omer): price, stock and promotions from product_index, live only when stale. */
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";

vi.mock("../services/ai.service", () => ({ generateEmbeddings: vi.fn(async () => []) }));

import { copyAnswersFor, copiedProducts, copyAsWooProduct, copyAsShopifyProduct, copyIsFresh, productCopyAnswersOn, copyFreshMs, productCopy, _setProductIndexDeps, type IndexRow } from "../services/product-index.service";

const NOW = Date.parse("2026-12-07T12:00:00Z");
const fresh = new Date(NOW - 60 * 60_000);
const row = (o: Partial<IndexRow>): IndexRow => ({
  productId: "11", title: "Linen shirt", categories: ["Shirts"], docText: "Linen shirt", docHash: "h", embedding: [],
  priceSnapshot: "100", stockSnapshot: "instock", regularPrice: "100", salePrice: "80",
  saleFrom: "2026-12-01T00:00:00.000Z", saleTo: "2026-12-10T00:00:00.000Z", currency: "ILS",
  imageUrl: "https://s.example/a.jpg", variants: [], permalink: "https://store.example/product/linen", copyHash: "c", refreshedAt: fresh, ...o,
} as IndexRow);

let rows: Record<string, IndexRow[]> = {};
beforeEach(() => {
  rows = {};
  _setProductIndexDeps({ db: { list: async (t: string, s: string) => rows[`${t}|${s}`] ?? [], hashes: async () => [], upsert: async () => {}, updateSnapshots: async () => {}, remove: async () => 0 } as any });
});
afterEach(() => { _setProductIndexDeps(); delete process.env.PRODUCT_COPY_ANSWERS; delete process.env.PRODUCT_COPY_FRESH_MS; });

describe("switches", () => {
  it("PRODUCT_COPY_ANSWERS is off by default; the freshness bound is 6 hours unless set", () => {
    expect(productCopyAnswersOn("t1", {})).toBe(false);
    expect(productCopyAnswersOn("t1", { PRODUCT_COPY_ANSWERS: "on" })).toBe(true);
    // A list of tenant ids: those tenants only (a check on the demo tenant first).
    expect(productCopyAnswersOn("t1", { PRODUCT_COPY_ANSWERS: "t9, t1" })).toBe(true);
    expect(productCopyAnswersOn("t2", { PRODUCT_COPY_ANSWERS: "t9, t1" })).toBe(false);
    expect(productCopyAnswersOn(null, { PRODUCT_COPY_ANSWERS: "t1" })).toBe(false);
    expect(copyFreshMs({})).toBe(6 * 3600_000);
    expect(copyFreshMs({ PRODUCT_COPY_FRESH_MS: "60000" })).toBe(60_000);
  });
  it("a row is fresh only with a copy confirmed within the bound", () => {
    expect(copyIsFresh(row({}), NOW)).toBe(true);
    expect(copyIsFresh(row({ refreshedAt: new Date(NOW - 7 * 3600_000) }), NOW)).toBe(false);
    expect(copyIsFresh(row({ copyHash: null }), NOW)).toBe(false);
    expect(copyIsFresh(row({ refreshedAt: null }), NOW)).toBe(false);
  });
});

describe("★ the sale counts only inside its dates", () => {
  it("inside the window: the sale price, the regular price beside it, when it ends", () => {
    const p = copyAsWooProduct(row({}), NOW);
    expect(p).toMatchObject({ id: 11, name: "Linen shirt", price: "80", regular_price: "100", sale_price: "80", on_sale: true, date_on_sale_to_gmt: "2026-12-10T00:00:00", stock_status: "instock", permalink: "https://store.example/product/linen", currency: "ILS", from_copy: true });
    expect(p.images).toEqual([{ src: "https://s.example/a.jpg" }]);
    // The widget's card builder keeps only published, visible products.
    expect(p).toMatchObject({ status: "publish", catalog_visibility: "visible" });
  });
  it("before it starts and after it ends: the regular price, no sale", () => {
    for (const now of [Date.parse("2026-11-30T23:00:00Z"), Date.parse("2026-12-10T00:00:01Z")]) {
      expect(copyAsWooProduct(row({}), now)).toMatchObject({ price: "100", sale_price: "", on_sale: false });
    }
  });
  it("an open-ended sale holds; a 'sale' at or above the regular price is no sale", () => {
    expect(copyAsWooProduct(row({ saleFrom: null, saleTo: null }), NOW)).toMatchObject({ price: "80", on_sale: true });
    expect(copyAsWooProduct(row({ salePrice: "100" }), NOW)).toMatchObject({ price: "100", on_sale: false });
  });
});

describe("★ variants", () => {
  const variants = [
    { id: "121", title: "S / Red", price: "150", regularPrice: "200", salePrice: "150", saleFrom: null, saleTo: "2026-12-05T00:00:00.000Z", inStock: true, qty: 2 },
    { id: "122", title: "M / Red", price: "180", regularPrice: "200", salePrice: "180", saleFrom: null, saleTo: null, inStock: true, qty: 5 },
    { id: "123", title: "L / Red", price: "220", regularPrice: "220", salePrice: null, saleFrom: null, saleTo: null, inStock: false, qty: 0 },
  ];
  it("Woo: each variation priced by its own window and stock", () => {
    const p = copyAsWooProduct(row({ productId: "12", regularPrice: null, salePrice: null, saleFrom: null, saleTo: null, variants }), NOW);
    expect(p.type).toBe("variable");
    expect(p.variations_detail).toEqual([
      { id: "121", title: "S / Red", price: "200", regular_price: "200", on_sale: false, in_stock: true, stock_quantity: 2 },
      { id: "122", title: "M / Red", price: "180", regular_price: "200", on_sale: true, in_stock: true, stock_quantity: 5 },
      { id: "123", title: "L / Red", price: "220", regular_price: "220", on_sale: false, in_stock: false, stock_quantity: 0 },
    ]);
  });
  it("Woo variable product (dev demo store): the product's prices are its cheapest variation's, the sale included", () => {
    const c = productCopy({ id: 2145, type: "variable", regular_price: "", sale_price: "", price: "153", _variations: [
      { id: 2208, attributes: [{ option: "XXL" }], price: "153.00", regular_price: "180.00", sale_price: "153.00", stock_status: "instock" },
      { id: 2209, attributes: [{ option: "S" }], price: "180.00", regular_price: "180.00", sale_price: "", stock_status: "instock" },
    ] }, "ILS");
    expect(c).toMatchObject({ regularPrice: "180.00", salePrice: "153.00" });
  });
  it("Shopify: a compare-at price is the sale; availability per variant; the handle from the page", () => {
    const p = copyAsShopifyProduct(row({ productId: "7", title: "Cap", permalink: "https://shop.example/products/blue-cap", variants: [
      { id: "71", title: "Blue", price: "90.00", regularPrice: "120.00", salePrice: "90.00", saleFrom: null, saleTo: null, inStock: true, qty: 3 },
      { id: "72", title: "Black", price: "100.00", regularPrice: "100.00", salePrice: null, saleFrom: null, saleTo: null, inStock: false, qty: 0 },
    ] }), NOW);
    expect(p).toMatchObject({ id: "7", title: "Cap", handle: "blue-cap", online_store_url: "https://shop.example/products/blue-cap", from_copy: true });
    expect(p.variants).toEqual([
      { id: "71", title: "Blue", price: "90.00", compare_at_price: "120.00", available: true, inventory_quantity: 3 },
      { id: "72", title: "Black", price: "100.00", compare_at_price: null, available: false, inventory_quantity: 0 },
    ]);
  });
});

describe("copiedProducts: the copy answers what it can, the rest is read live", () => {
  it("fresh rows answer in the ids' order; missing and stale rows go live", async () => {
    rows["t1|https://store.example"] = [row({ productId: "1" }), row({ productId: "2", refreshedAt: new Date(NOW - 8 * 3600_000) }), row({ productId: "3" })];
    const r = await copiedProducts({ tenantId: "t1", storeKey: "https://store.example", ids: ["3", "2", "1", "9"], platform: "woo", now: NOW });
    expect([...r.products.keys()]).toEqual(["3", "1"]);
    expect(r.stale).toEqual(["2", "9"]);
  });
  it("★ tenant isolation: another tenant's rows for the same store never answer", async () => {
    rows["t2|https://store.example"] = [row({ productId: "1" })];
    const r = await copiedProducts({ tenantId: "t1b", storeKey: "https://store.example", ids: ["1"], platform: "woo", now: NOW });
    expect(r.products.size).toBe(0);
    expect(r.stale).toEqual(["1"]);
  });
  it("a Shopify product without its page goes live (the card needs the link)", async () => {
    rows["t3|shopify:a.myshopify.com"] = [row({ productId: "7", permalink: null }), row({ productId: "8", permalink: "https://a.example/products/x" })];
    const r = await copiedProducts({ tenantId: "t3", storeKey: "shopify:a.myshopify.com", ids: ["7", "8"], platform: "shopify", now: NOW });
    expect(r.stale).toEqual(["7"]);
    expect(r.products.get("8")).toMatchObject({ handle: "x" });
  });
});

describe("Shopify's \"Default Title\" variant (a product with no options)", () => {
  it("is kept untitled at write time (its inventory item still maps stock events), and never shown", () => {
    const c = productCopy({ id: 9, title: "Mug", status: "active", variants: [{ id: 91, title: "Default Title", price: "40.00", compare_at_price: "50.00", inventory_quantity: 2, inventory_item_id: 777 }] }, "ILS");
    expect(c.variants).toEqual([expect.objectContaining({ id: "91", title: null, inventoryItemId: "777" })]);
    expect(c).toMatchObject({ regularPrice: "50.00", salePrice: "40.00" });
    const r = row({ productId: "9", title: "Mug", permalink: "https://a.example/products/mug", variants: c.variants });
    expect(copyAsShopifyProduct(r, NOW).variants).toEqual([]);
    expect(copyAsWooProduct(r, NOW).type).toBe("simple");
    expect(JSON.stringify(copyAsShopifyProduct(r, NOW))).not.toContain("Default Title");
  });
  it("a product with options keeps a variant that happens to be titled so", () => {
    const c = productCopy({ id: 8, title: "Cap", status: "active", variants: [{ id: 81, title: "Default Title", price: "1" }, { id: 82, title: "Red", price: "1" }] }, null);
    expect(c.variants.map((v) => v.title)).toEqual(["Default Title", "Red"]);
  });
});

describe("copyAnswersFor: the copy answers only the model's and the customer's reads", () => {
  it("customer with the switch on: yes; internal, unset, or the switch off: no (Woo and Shopify share it)", () => {
    process.env.PRODUCT_COPY_ANSWERS = "t1";
    expect(copyAnswersFor({ tenantId: "t1", accessScope: "customer" })).toBe(true);
    expect(copyAnswersFor({ tenantId: "t1", accessScope: "internal" })).toBe(false);
    expect(copyAnswersFor({ tenantId: "t1" })).toBe(false);
    expect(copyAnswersFor({ tenantId: "t2", accessScope: "customer" })).toBe(false);
    expect(copyAnswersFor(null)).toBe(false);
  });
});

