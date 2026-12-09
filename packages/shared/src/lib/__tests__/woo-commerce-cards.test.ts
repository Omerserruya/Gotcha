/**
 * ★ W9 phase b: WooCommerce product cards for the website widget.
 *   - a card only for what the store sells on its own page (published, not
 *     hidden, simple or variable); the link only on the store's host
 *   - the visitor gets the same shape as a Shopify card, only from this
 *     store and this widget
 *   - products are opt-in on the widget, and served only while the store is connected
 */
import { describe, it, expect } from "vitest";
import { buildWooProductCard, projectWooCommerce, summarizeWooCards, wooCartLine } from "../woo-commerce-cards";
import { normalizeWebchatConfig, publicWebchatConfig } from "../webchat-widget";

const STORE = "https://demo-store.example.com";
const simple = (o: any = {}) => ({
  id: 41, slug: "oak-lamp", name: "Oak Lamp", status: "publish", catalog_visibility: "visible", type: "simple",
  price: "129.90", regular_price: "149.90", sale_price: "129.90", stock_status: "instock", purchasable: true,
  permalink: `${STORE}/product/oak-lamp/`, images: [{ src: `${STORE}/wp-content/uploads/oak.jpg` }], ...o,
});
const variable = (o: any = {}) => simple({ id: 50, slug: "tee", name: "Tee", type: "variable", price: "99", regular_price: "", sale_price: "",
  attributes: [{ name: "Size", variation: true, options: ["S", "M"] }, { name: "Material", variation: false }], ...o });
const variation = (id: number, size: string, o: any = {}) => ({ id, status: "publish", price: "99", regular_price: "99", sale_price: "", stock_status: "instock", purchasable: true, attributes: [{ name: "Size", option: size }], ...o });

describe("★ buildWooProductCard", () => {
  it("a simple product: itself as its one purchasable variant, on sale with the old price", () => {
    expect(buildWooProductCard(simple(), null, { storeUrl: STORE, currency: "ILS", reason: "matches your budget" })).toEqual({
      productId: "41", handle: "oak-lamp", title: "Oak Lamp", imageUrl: `${STORE}/wp-content/uploads/oak.jpg`,
      productUrl: `${STORE}/product/oak-lamp/`, currency: "ILS", price: "129.90", compareAtPrice: "149.90", available: true,
      published: true, selectedVariantId: "41", optionNames: [], reason: "matches your budget",
      variants: [{ variantId: "41", title: "Oak Lamp", price: "129.90", compareAtPrice: "149.90", available: true, options: [], requiresSellingPlan: false }],
    });
  });

  it("a variable product: its variations, the option names that vary, no preselected variant", () => {
    const c = buildWooProductCard(variable(), [variation(51, "S"), variation(52, "M", { stock_status: "outofstock" }), variation(53, "L", { status: "private" })], { storeUrl: STORE, currency: "ILS" })!;
    expect(c.optionNames).toEqual(["Size"]);
    expect(c.selectedVariantId).toBeNull();
    expect(c.variants.map((v) => [v.variantId, v.title, v.available])).toEqual([["51", "S", true], ["52", "M", false]]);
    expect(c.available).toBe(true);
    expect(buildWooProductCard(variable(), [variation(52, "M", { stock_status: "outofstock" })], { storeUrl: STORE, currency: null })!.available).toBe(false);
  });

  it("★ nothing the store would not sell on its own page; a link off the store is replaced", () => {
    for (const o of [{ status: "draft" }, { catalog_visibility: "hidden" }, { type: "external" }, { type: "grouped" }, { id: null }]) {
      expect(buildWooProductCard(simple(o), null, { storeUrl: STORE, currency: "ILS" })).toBeNull();
    }
    const c = buildWooProductCard(simple({ permalink: "https://evil.example.com/x", images: [{ src: "http://insecure.example.com/a.jpg" }] }), null, { storeUrl: STORE, currency: "ILS" })!;
    expect(c.productUrl).toBe(`${STORE}/?p=41`);
    expect(c.imageUrl).toBeNull();
    expect(buildWooProductCard(simple({ stock_status: "outofstock" }), null, { storeUrl: STORE, currency: "ILS" })!.available).toBe(false);
  });
});

describe("★ price on request: in stock but not sold through a cart (2026-11-23, bridal and luxury stores)", () => {
  // WooCommerce sends purchasable:false for a product with no price.
  const onRequest = (o: any = {}) => simple({ price: "", regular_price: "", sale_price: "", purchasable: false, ...o });
  it("in stock: no stock label (available) and no Add to Cart (requiresSellingPlan), no price", () => {
    const c = buildWooProductCard(onRequest(), null, { storeUrl: STORE, currency: "ILS" })!;
    expect(c.available).toBe(true);
    expect(c.price).toBeNull();
    expect(c.variants).toEqual([{ variantId: "41", title: "Oak Lamp", price: null, compareAtPrice: null, available: true, options: [], requiresSellingPlan: true }]);
  });
  it("out of stock stays out of stock, cartable or not", () => {
    expect(buildWooProductCard(onRequest({ stock_status: "outofstock" }), null, { storeUrl: STORE, currency: "ILS" })!.available).toBe(false);
    expect(buildWooProductCard(simple({ stock_status: "outofstock" }), null, { storeUrl: STORE, currency: "ILS" })!.variants[0]).toMatchObject({ available: false, requiresSellingPlan: false });
  });
  it("an ordinary product is unchanged: in stock and cartable", () => {
    expect(buildWooProductCard(simple(), null, { storeUrl: STORE, currency: "ILS" })!.variants[0]).toMatchObject({ available: true, requiresSellingPlan: false });
  });
  it("a variable product: each variation on its own", () => {
    const c = buildWooProductCard(variable(), [variation(51, "S", { price: "", purchasable: false }), variation(52, "M", { stock_status: "outofstock" }), variation(53, "L")], { storeUrl: STORE, currency: null })!;
    expect(c.variants.map((v) => [v.variantId, v.available, v.requiresSellingPlan])).toEqual([["51", true, true], ["52", false, false], ["53", true, false]]);
    expect(c.available).toBe(true);
  });
  it("the visitor's card carries it, and an old stored card (always false) stays cartable", () => {
    const card = buildWooProductCard(onRequest(), null, { storeUrl: STORE, currency: "ILS" })!;
    const meta = { commerce: { kind: "woo_commerce", storeUrl: STORE, channelAccountId: "ca1", products: [card], addToCartEnabled: true, source: "ai" } };
    const out = projectWooCommerce(meta, { storeUrl: STORE, channelAccountId: "ca1" })!;
    expect(out.products[0]).toMatchObject({ available: true, price: null, variants: [{ available: true, requiresSellingPlan: true }] });
    const old = { commerce: { ...meta.commerce, products: [{ ...card, variants: [{ ...card.variants[0], requiresSellingPlan: false }] }] } };
    expect((projectWooCommerce(old, { storeUrl: STORE, channelAccountId: "ca1" })!.products[0] as any).variants[0].requiresSellingPlan).toBe(false);
  });
  it("the cart link still refuses it on the server", () => {
    expect(wooCartLine({ storeUrl: STORE, product: onRequest(), variation: null, variantId: null, quantity: 1 })).toEqual({ ok: false, reason: "not_for_sale" });
  });
});

describe("★ projectWooCommerce", () => {
  const card = buildWooProductCard(simple(), null, { storeUrl: STORE, currency: "ILS" })!;
  const meta = { source: "ai_bot", commerce: { kind: "woo_commerce", storeUrl: STORE, channelAccountId: "ca_web", products: [card], addToCartEnabled: true, source: "ai" } };

  it("this store and this widget: the card in the widget's shape", () => {
    const v = projectWooCommerce(meta, { storeUrl: STORE + "/", channelAccountId: "ca_web" })!;
    expect(v.addToCartEnabled).toBe(true);
    expect(v.products[0]).toMatchObject({ productId: "41", title: "Oak Lamp", price: "129.90", published: true, selectedVariantId: "41" });
  });

  it("★ another store, another widget, no connected store, a Shopify payload, nothing: null", () => {
    expect(projectWooCommerce(meta, { storeUrl: "https://other.example.com", channelAccountId: "ca_web" })).toBeNull();
    expect(projectWooCommerce(meta, { storeUrl: STORE, channelAccountId: "ca_other" })).toBeNull();
    expect(projectWooCommerce(meta, { storeUrl: null, channelAccountId: "ca_web" })).toBeNull();
    expect(projectWooCommerce({ shopify: { kind: "shopify_commerce" } }, { storeUrl: STORE, channelAccountId: "ca_web" })).toBeNull();
    expect(projectWooCommerce({ commerce: { ...meta.commerce, products: [] } }, { storeUrl: STORE, channelAccountId: "ca_web" })).toBeNull();
    expect(projectWooCommerce(null, { storeUrl: STORE, channelAccountId: "ca_web" })).toBeNull();
  });

  it("the card's text line for the inbox", () => {
    expect(summarizeWooCards([card])).toBe("Oak Lamp - 129.90 ILS");
  });
});

describe("★ the widget's products: on unless turned off, and they need the store", () => {
  it("cards on by default; add to cart needs cards; coupon ids sanitised and capped", () => {
    // Cards on unless turned off (2026-11-24, Omer); add to cart and the add-ons off until chosen.
    expect(normalizeWebchatConfig(null).commerce).toEqual({ productMessagingEnabled: true, addToCartEnabled: false, suggestComplementary: false, promotions: { couponIds: [] } });
    // An explicit off stays off.
    expect(normalizeWebchatConfig({ v: 2, commerce: { productMessagingEnabled: false } }).commerce.productMessagingEnabled).toBe(false);
    expect(normalizeWebchatConfig({ v: 2, commerce: { productMessagingEnabled: false, addToCartEnabled: true } }).commerce.addToCartEnabled).toBe(false);
    expect(normalizeWebchatConfig({ v: 2, commerce: { addToCartEnabled: true } }).commerce.addToCartEnabled).toBe(true);
    const c = normalizeWebchatConfig({ v: 2, commerce: { productMessagingEnabled: true, addToCartEnabled: true, promotions: { couponIds: [12, "13", "13", "x1", "<b>", "14", "15", "16", "17"] } } }).commerce;
    expect(c).toEqual({ productMessagingEnabled: true, addToCartEnabled: true, suggestComplementary: false, promotions: { couponIds: ["12", "13", "14", "15", "16"] } });
  });

  it("★ served on only while the store is connected", () => {
    const on = normalizeWebchatConfig({ v: 2, commerce: { productMessagingEnabled: true, addToCartEnabled: true } });
    expect(publicWebchatConfig(on, { offline: false, storeConnected: true }).features).toMatchObject({ productMessaging: true, addToCart: true });
    expect(publicWebchatConfig(on, { offline: false, storeConnected: false }).features).toMatchObject({ productMessaging: false, addToCart: false });
    // A widget that never chose: cards with a connected store, none without; never add to cart unchosen.
    expect(publicWebchatConfig(normalizeWebchatConfig(null), { offline: false, storeConnected: true }).features).toMatchObject({ productMessaging: true, addToCart: false });
    expect(publicWebchatConfig(normalizeWebchatConfig(null), { offline: false, storeConnected: false }).features).toMatchObject({ productMessaging: false, addToCart: false });
  });
});

describe("★ wooCartLine (phase c): the store's own add-to-cart link, after the store's answer", () => {
  it("a simple product: ?add-to-cart=<id>&quantity, quantity clamped to 1-10", () => {
    expect(wooCartLine({ storeUrl: STORE, product: simple(), variation: null, variantId: "41", quantity: 2 }))
      .toEqual({ ok: true, cartUrl: `${STORE}/?add-to-cart=41&quantity=2`, productId: "41", variantId: "41", quantity: 2 });
    expect((wooCartLine({ storeUrl: STORE + "/shop/", product: simple(), variation: null, variantId: null, quantity: 99 }) as any).cartUrl).toBe(`${STORE}/shop/?add-to-cart=41&quantity=10`);
    expect((wooCartLine({ storeUrl: STORE, product: simple(), variation: null, variantId: null, quantity: "x" }) as any).quantity).toBe(1);
    expect((wooCartLine({ storeUrl: STORE, product: simple(), variation: null, variantId: null, quantity: -3 }) as any).quantity).toBe(1);
  });

  it("a variation: variation_id; it must be this product's, published, in stock, with every option set", () => {
    const v = variation(51, "M");
    expect(wooCartLine({ storeUrl: STORE, product: variable(), variation: v, variantId: "51", quantity: 1 }))
      .toEqual({ ok: true, cartUrl: `${STORE}/?add-to-cart=50&variation_id=51&quantity=1`, productId: "50", variantId: "51", quantity: 1 });
    expect(wooCartLine({ storeUrl: STORE, product: variable(), variation: null, variantId: null, quantity: 1 })).toEqual({ ok: false, reason: "choose_variant" });
    expect(wooCartLine({ storeUrl: STORE, product: variable(), variation: v, variantId: "52", quantity: 1 })).toEqual({ ok: false, reason: "variant_not_found" });
    expect(wooCartLine({ storeUrl: STORE, product: variable(), variation: variation(51, "M", { status: "private" }), variantId: "51", quantity: 1 })).toEqual({ ok: false, reason: "variant_not_found" });
    expect(wooCartLine({ storeUrl: STORE, product: variable(), variation: variation(51, "M", { stock_status: "outofstock" }), variantId: "51", quantity: 1 })).toEqual({ ok: false, reason: "out_of_stock" });
    expect(wooCartLine({ storeUrl: STORE, product: variable(), variation: variation(51, ""), variantId: "51", quantity: 1 })).toEqual({ ok: false, reason: "choose_on_product_page" });
  });

  it("★ nothing the store would not sell: draft, hidden, external, not purchasable, out of stock", () => {
    for (const o of [{ status: "draft" }, { catalog_visibility: "hidden" }, { type: "external" }, { purchasable: false }]) {
      expect(wooCartLine({ storeUrl: STORE, product: simple(o), variation: null, variantId: "41", quantity: 1 })).toEqual({ ok: false, reason: "not_for_sale" });
    }
    expect(wooCartLine({ storeUrl: STORE, product: simple({ stock_status: "outofstock" }), variation: null, variantId: "41", quantity: 1 })).toEqual({ ok: false, reason: "out_of_stock" });
  });
});

describe("★ card task a (2026-12-09): a variable product's price comes from its variations", () => {
  // Woo marks the parent on sale when any variation is, with an empty parent sale price.
  const parent = () => variable({ on_sale: true, price: "120", regular_price: "", sale_price: "" });
  it("different prices: the lowest in stock, its struck-through price, and priceFrom", () => {
    const c = buildWooProductCard(parent(), [
      variation(51, "S", { price: "127.50", regular_price: "150", sale_price: "127.50" }),
      variation(52, "M", { price: "150", regular_price: "150" }),
      variation(53, "L", { price: "99", regular_price: "99", stock_status: "outofstock" }),
    ], { storeUrl: STORE, currency: "ILS" })!;
    // "From": no struck price on the card; the variation keeps its own.
    expect(c).toMatchObject({ price: "127.50", compareAtPrice: null, priceFrom: true, selectedVariantId: null });
    expect(c.variants.find((v) => v.variantId === "51")!.compareAtPrice).toBe("150");
  });
  it("one price for all, on sale: that price struck through as before", () => {
    const c = buildWooProductCard(parent(), [variation(51, "S", { price: "80", regular_price: "99", sale_price: "80" }), variation(52, "M", { price: "80", regular_price: "99", sale_price: "80" })], { storeUrl: STORE, currency: "ILS" })!;
    expect(c).toMatchObject({ price: "80", compareAtPrice: "99" });
    expect(c.priceFrom).toBeUndefined();
  });
  it("one price for all: that price, no priceFrom", () => {
    const c = buildWooProductCard(parent(), [variation(51, "S"), variation(52, "M")], { storeUrl: STORE, currency: "ILS" })!;
    expect(c.price).toBe("99");
    expect(c.priceFrom).toBeUndefined();
  });
  it("the reply's variant (variant_id) is selected and its price is the card's", () => {
    const c = buildWooProductCard(parent(), [
      variation(51, "S", { price: "127.50", regular_price: "150", sale_price: "127.50" }),
      variation(52, "M", { price: "150", regular_price: "150" }),
    ], { storeUrl: STORE, currency: "ILS", selectedVariantId: "52" })!;
    expect(c).toMatchObject({ price: "150", compareAtPrice: null, selectedVariantId: "52" });
    expect(c.priceFrom).toBeUndefined();
    // An id that is not one of its variations selects nothing.
    expect(buildWooProductCard(parent(), [variation(51, "S")], { storeUrl: STORE, currency: "ILS", selectedVariantId: "999" })!.selectedVariantId).toBeNull();
  });
  it("the visitor's card carries priceFrom", () => {
    const card = buildWooProductCard(parent(), [variation(51, "S", { price: "80" }), variation(52, "M")], { storeUrl: STORE, currency: "ILS" })!;
    const meta = { commerce: { kind: "woo_commerce", storeUrl: STORE, channelAccountId: "ca1", products: [card], addToCartEnabled: true, source: "ai" } };
    expect(projectWooCommerce(meta, { storeUrl: STORE, channelAccountId: "ca1" })!.products[0]).toMatchObject({ price: "80", priceFrom: true });
  });
});

