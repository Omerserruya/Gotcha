/** The product copy (2026-12-07, Omer: the employee answers price, stock and promotions from the copy). */
import { describe, it, expect, vi, afterEach } from "vitest";

vi.mock("../services/ai.service", () => ({ generateEmbeddings: vi.fn(async () => []) }));

import { productCopy, priceNow, syncProductIndex, _setProductIndexDeps, type IndexDb, type IndexRow } from "../services/product-index.service";

afterEach(() => _setProductIndexDeps());

const wooSimple = {
  id: 11, name: "Linen shirt", type: "simple", status: "publish", stock_status: "instock", stock_quantity: 4,
  price: "80", regular_price: "100", sale_price: "80",
  date_on_sale_from_gmt: "2026-12-01T00:00:00", date_on_sale_to_gmt: "2026-12-10T00:00:00",
  images: [{ src: "https://s.example/a.jpg" }],
};
const wooVariable = {
  id: 12, name: "Dress", type: "variable", status: "publish", stock_status: "instock", price: "200", regular_price: "", sale_price: "",
  variations: [121, 122],
  _variations: [
    { id: 121, attributes: [{ option: "S" }, { option: "Red" }], price: "150", regular_price: "200", sale_price: "150", date_on_sale_from_gmt: null, date_on_sale_to_gmt: "2026-11-30T00:00:00", stock_status: "instock", stock_quantity: 2 },
    { id: 122, attributes: [{ option: "M" }, { option: "Red" }], price: "220", regular_price: "220", sale_price: "", stock_status: "outofstock", stock_quantity: 0 },
  ],
};
const shopify = {
  id: 7, title: "Cap", status: "active", image: { src: "https://cdn.example/cap.jpg" },
  variants: [
    { id: 71, title: "Blue", price: "90.00", compare_at_price: "120.00", inventory_quantity: 3, inventory_policy: "deny", inventory_item_id: 9001 },
    { id: 72, title: "Black", price: "100.00", compare_at_price: null, inventory_quantity: 0, inventory_policy: "deny", inventory_item_id: 9002 },
  ],
};

describe("productCopy", () => {
  it("a Woo simple product: regular and sale price, the sale window from the GMT dates, image, currency", () => {
    expect(productCopy(wooSimple, "ILS")).toEqual({
      regularPrice: "100", salePrice: "80", saleFrom: "2026-12-01T00:00:00.000Z", saleTo: "2026-12-10T00:00:00.000Z",
      currency: "ILS", imageUrl: "https://s.example/a.jpg", variants: [], permalink: null,
    });
  });

  it("a Woo variable product: each variation with its own prices, window and stock; the product's prices are the cheapest variation's, its sale included", () => {
    const c = productCopy(wooVariable, "ILS");
    expect(c.regularPrice).toBe("200");
    expect(c.salePrice).toBe("150");
    expect(c.saleTo).toBe("2026-11-30T00:00:00.000Z");
    expect(c.variants).toEqual([
      { id: "121", title: "S / Red", price: "150", regularPrice: "200", salePrice: "150", saleFrom: null, saleTo: "2026-11-30T00:00:00.000Z", inStock: true, qty: 2 },
      { id: "122", title: "M / Red", price: "220", regularPrice: "220", salePrice: null, saleFrom: null, saleTo: null, inStock: false, qty: 0 },
    ]);
  });

  it("Shopify: a compare-at price above the price is the regular price; stock and the inventory item per variant", () => {
    const c = productCopy(shopify, "USD");
    expect(c).toMatchObject({ regularPrice: "120.00", salePrice: "90.00", saleFrom: null, saleTo: null, currency: "USD", imageUrl: "https://cdn.example/cap.jpg" });
    expect(c.variants).toEqual([
      { id: "71", title: "Blue", price: "90.00", regularPrice: "120.00", salePrice: "90.00", saleFrom: null, saleTo: null, inStock: true, qty: 3, inventoryItemId: "9001" },
      { id: "72", title: "Black", price: "100.00", regularPrice: "100.00", salePrice: null, saleFrom: null, saleTo: null, inStock: false, qty: 0, inventoryItemId: "9002" },
    ]);
  });
});

describe("★ priceNow: a sale counts only inside its window", () => {
  const sale = { price: "80", regularPrice: "100", salePrice: "80", saleFrom: "2026-12-01T00:00:00.000Z", saleTo: "2026-12-10T00:00:00.000Z" };
  it("before, during and after", () => {
    expect(priceNow(sale, Date.parse("2026-11-30T23:59:00Z"))).toEqual({ price: "100", regularPrice: "100", onSale: false, saleEnds: null });
    expect(priceNow(sale, Date.parse("2026-12-05T12:00:00Z"))).toEqual({ price: "80", regularPrice: "100", onSale: true, saleEnds: "2026-12-10T00:00:00.000Z" });
    expect(priceNow(sale, Date.parse("2026-12-10T00:00:00Z")).onSale).toBe(false);
  });
  it("open ends count; a 'sale' not below the regular price is not a sale; no regular price falls back to price", () => {
    expect(priceNow({ ...sale, saleFrom: null, saleTo: null }).onSale).toBe(true);
    expect(priceNow({ ...sale, salePrice: "100", saleFrom: null, saleTo: null }).onSale).toBe(false);
    expect(priceNow({ price: "50", regularPrice: null, salePrice: null, saleFrom: null, saleTo: null })).toEqual({ price: "50", regularPrice: "50", onSale: false, saleEnds: null });
  });
  it("an ended variation sale shows its regular price", () => {
    const v = productCopy(wooVariable).variants[0];
    expect(priceNow(v, Date.parse("2026-12-07T00:00:00Z"))).toMatchObject({ price: "200", onSale: false });
  });
});

describe("the sync writes the copy", () => {
  function db() {
    const rows = new Map<string, any>();
    const d: IndexDb & { rows: Map<string, any> } = {
      rows,
      list: vi.fn(async () => [...rows.values()]),
      hashes: vi.fn(async () => [...rows.values()].map((r) => ({ productId: r.productId, docHash: r.docHash, priceSnapshot: r.priceSnapshot, stockSnapshot: r.stockSnapshot, copyHash: r.copy?.copyHash ?? null }))),
      upsert: vi.fn(async (_t, _s, r: IndexRow) => { rows.set(r.productId, { ...r }); }),
      updateSnapshots: vi.fn(async (_t, _s, id, price, stock, copy) => { const r = rows.get(id); r.priceSnapshot = price; r.stockSnapshot = stock; if (copy) r.copy = copy; }),
      touch: vi.fn(async () => undefined),
      remove: vi.fn(async () => 0),
    };
    return d;
  }

  it("a new product carries its copy; an unchanged one is only touched; a sale change rewrites the copy, not the embedding", async () => {
    const d = db();
    const embed = vi.fn(async (_t: string, inputs: string[]) => inputs.map(() => [1, 0]));
    _setProductIndexDeps({ db: d, embed });
    await syncProductIndex({ tenantId: "t", storeKey: "s", products: [wooSimple], complete: true, currency: "ILS" });
    expect(d.rows.get("11").copy).toMatchObject({ regularPrice: "100", salePrice: "80", currency: "ILS", copyHash: expect.any(String) });

    await syncProductIndex({ tenantId: "t", storeKey: "s", products: [wooSimple], complete: true, currency: "ILS" });
    expect(d.touch).toHaveBeenCalledWith("t", "s", ["11"], expect.any(Date));
    expect(d.updateSnapshots).not.toHaveBeenCalled();

    const later = { ...wooSimple, date_on_sale_to_gmt: "2026-12-20T00:00:00" };
    const r = await syncProductIndex({ tenantId: "t", storeKey: "s", products: [later], complete: true, currency: "ILS" });
    expect(r).toMatchObject({ embedded: 0, snapshots: 1 });
    expect(d.rows.get("11").copy.saleTo).toBe("2026-12-20T00:00:00.000Z");
    expect(embed).toHaveBeenCalledTimes(1);
  });

  it("★ tenant isolation: each write names its own tenant and store", async () => {
    const d = db();
    _setProductIndexDeps({ db: d, embed: async (_t, inputs) => inputs.map(() => [1, 0]) });
    await syncProductIndex({ tenantId: "tA", storeKey: "sA", products: [wooSimple], complete: false });
    for (const c of (d.upsert as any).mock.calls) expect(c.slice(0, 2)).toEqual(["tA", "sA"]);
    expect((d.hashes as any).mock.calls[0]).toEqual(["tA", "sA"]);
  });
});

import { galleryOf } from "../services/product-index.service";
describe("★ the gallery (A2, 2026-12-14): other sides of the item, for describing it", () => {
  it("Woo and Shopify images after the main one: https only, no repeats, at most 4; none adds no field", () => {
    const p = { images: [{ src: "https://s/a.jpg" }, { src: "https://s/b.jpg" }, { src: "https://s/b.jpg" }, { src: "http://s/c.jpg" }, { url: "https://s/d.jpg" }, { src: "https://s/e.jpg" }, { src: "https://s/f.jpg" }, { src: "https://s/g.jpg" }] };
    expect(galleryOf(p, "https://s/a.jpg")).toEqual(["https://s/b.jpg", "https://s/d.jpg", "https://s/e.jpg", "https://s/f.jpg"]);
    expect(productCopy({ stock_status: "instock", images: p.images.slice(0, 2) }).images).toEqual(["https://s/b.jpg"]);
    expect("images" in productCopy({ stock_status: "instock", images: [{ src: "https://s/a.jpg" }] })).toBe(false);
  });
});
