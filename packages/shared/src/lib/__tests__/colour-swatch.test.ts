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
  it("rose gold is one colour, though the Hebrew reads like two (2026-12-15)", () => {
    for (const v of ["זהב ורוד", "רוז גולד", "Rose Gold", "rose-gold", "RoseGold", "זהב ורוד בהיר"]) expect(dictionaryHex(v)).toBe("#B76E79");
    expect(dictionaryHex("זהב")).toBe("#C9A44C");
    expect(dictionaryHex("ורוד")).toBe("#F2A6C0");
    for (const v of ["זהב וכסף", "שחור ורוד", "gold and pink", "זהב/ורוד"]) expect(dictionaryHex(v)).toBeNull();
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

describe("★ a variant's own picture (2026-12-09: a chosen colour switches the card's picture)", () => {
  const STORE = "https://demo-store.example.com";
  it("woo: https only, omitted when it is the main picture or absent; carried to the visitor", () => {
    const parent = { id: 50, slug: "tee", name: "Tee", status: "publish", catalog_visibility: "visible", type: "variable", price: "99", permalink: `${STORE}/product/tee/`,
      images: [{ src: `${STORE}/main.jpg` }], attributes: [{ name: "צבע", variation: true }] };
    const v = (id: number, src?: string) => ({ id, status: "publish", price: "99", stock_status: "instock", attributes: [{ name: "צבע", option: "שחור" }], ...(src ? { image: { src } } : {}) });
    const c = buildWooProductCard(parent, [v(1, `${STORE}/black.jpg`), v(2, `${STORE}/main.jpg`), v(3, "http://x.example.com/a.jpg"), v(4)], { storeUrl: STORE, currency: "ILS" })!;
    expect(c.variants.map((x) => x.imageUrl ?? null)).toEqual([`${STORE}/black.jpg`, null, null, null]);
    const meta = { commerce: { kind: "woo_commerce", storeUrl: STORE, channelAccountId: "ca", products: [c], addToCartEnabled: true, source: "ai" } };
    expect((projectWooCommerce(meta, { storeUrl: STORE, channelAccountId: "ca" })!.products[0] as any).variants[0]).toMatchObject({ imageUrl: `${STORE}/black.jpg` });
  });
  it("shopify: the variant's image on Shopify's CDN only, not the main one", () => {
    const s = buildProductSnapshot({ shopDomain: "x.myshopify.com", currency: "ILS", product: {
      id: 9, handle: "tee", title: "Tee", image: { src: "https://cdn.shopify.com/main.jpg" }, options: [{ name: "Color" }],
      variants: [
        { id: 1, title: "Black", price: "10", option1: "Black", image_url: "https://cdn.shopify.com/black.jpg" },
        { id: 2, title: "White", price: "10", option1: "White", image_url: "https://cdn.shopify.com/main.jpg" },
        { id: 3, title: "Red", price: "10", option1: "Red", image_url: "https://evil.example.com/pixel.gif" },
      ],
    } })!;
    expect(s.variants.map((x) => x.imageUrl ?? null)).toEqual(["https://cdn.shopify.com/black.jpg", null, null]);
  });
});

