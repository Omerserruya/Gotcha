/** ★ Card task c (2026-12-09): the colour dot beside a variant chip. */
import { describe, it, expect } from "vitest";
import { swatchHex, dictionaryHex, normalHex, colourOptionIndex } from "../colour-swatch";

describe("★ colour swatch", () => {
  it("plain names, either gender, with a shade word", () => {
    expect(dictionaryHex("שחור")).toBe("#111111");
    expect(dictionaryHex("שחורה")).toBe("#111111");
    expect(dictionaryHex("Navy")).toBe("#1B2541");
    expect(dictionaryHex("כחול כהה")).toBe("#1E5AA8");
    expect(dictionaryHex("Off-White")).toBe("#F5F2EA");
    expect(dictionaryHex("בז׳")).toBe("#D9C6A5");
  });
  it("never two colours, a pattern or a marketing name", () => {
    for (const v of ["שחור/לבן", "black & white", "שחור ולבן", "פסים", "Midnight Dream", ""]) expect(dictionaryHex(v)).toBeNull();
  });
  it("the store's override first, then its own swatch, then the dictionary", () => {
    expect(swatchHex("שחור", { "שחור ": "#222" }, { שחור: "#333333" })).toBe("#222222");
    expect(swatchHex("Midnight Dream", null, { "midnight dream": "#101830" })).toBe("#101830");
    expect(swatchHex("שחור", { שחור: "not a colour" }, null)).toBe("#111111");
  });
  it("hex forms and the colour option", () => {
    expect(normalHex("abc")).toBe("#AABBCC");
    expect(normalHex("#12ab9F")).toBe("#12AB9F");
    expect(normalHex("red")).toBeNull();
    expect(colourOptionIndex(["מידה", "צבע"])).toBe(1);
    expect(colourOptionIndex(["Size"])).toBe(-1);
  });
});

import { buildWooProductCard, projectWooCommerce } from "../woo-commerce-cards";
import { buildProductSnapshot } from "../shopify-live-chat";

describe("★ swatches on the cards", () => {
  const STORE = "https://demo-store.example.com";
  const parent = { id: 50, slug: "tee", name: "Tee", status: "publish", catalog_visibility: "visible", type: "variable", price: "99", permalink: `${STORE}/product/tee/`,
    attributes: [{ id: 3, name: "צבע", variation: true }, { id: 0, name: "מידה", variation: true }] };
  const vr = (id: number, colour: string) => ({ id, status: "publish", price: "99", regular_price: "99", stock_status: "instock", purchasable: true,
    attributes: [{ name: "מידה", option: "M" }, { name: "צבע", option: colour }] });
  it("woo: the colour attribute by name, override > store > dictionary; unknown gets none", () => {
    const c = buildWooProductCard(parent, [vr(1, "שחור"), vr(2, "Midnight"), vr(3, "פסים"), vr(4, "לבן")], {
      storeUrl: STORE, currency: "ILS", swatchOverride: { לבן: "#FAFAFA", שחור: 42 as any }, swatchStore: { Midnight: "#101830" },
    })!;
    expect(c.variants.map((v) => v.swatch?.hex ?? null)).toEqual(["#111111", "#101830", null, "#FAFAFA"]);
    const meta = { commerce: { kind: "woo_commerce", storeUrl: STORE, channelAccountId: "ca", products: [c], addToCartEnabled: true, source: "ai" } };
    expect(projectWooCommerce(meta, { storeUrl: STORE, channelAccountId: "ca" })!.products[0].variants).toEqual(expect.arrayContaining([expect.objectContaining({ swatch: { hex: "#111111" } })]));
  });
  it("woo: a malformed override map never breaks the card", () => {
    const c = buildWooProductCard(parent, [vr(1, "שחור")], { storeUrl: STORE, currency: "ILS", swatchOverride: "nonsense" as any, swatchStore: null })!;
    expect(c.variants[0].swatch).toEqual({ hex: "#111111" });
  });
  it("shopify: the store's optionValues swatch first, else the dictionary; no colour option, no swatch", () => {
    const s = buildProductSnapshot({ shopDomain: "x.myshopify.com", currency: "ILS", product: {
      id: 9, handle: "tee", title: "Tee",
      options: [{ name: "Size" }, { name: "Color", values: [{ name: "Ocean", swatch: { color: "#0077be" } }, { name: "Black", swatch: null }] }],
      variants: [{ id: 1, title: "M / Ocean", price: "10", option1: "M", option2: "Ocean" }, { id: 2, title: "M / Black", price: "10", option1: "M", option2: "Black" }],
    } })!;
    expect(s.variants.map((v) => v.swatch?.hex ?? null)).toEqual(["#0077BE", "#111111"]);
    const n = buildProductSnapshot({ shopDomain: "x.myshopify.com", currency: "ILS", product: { id: 9, handle: "tee", title: "Tee", options: [{ name: "Size" }], variants: [{ id: 1, title: "Black", option1: "Black" }] } })!;
    expect(n.variants[0].swatch).toBeUndefined();
  });
});
