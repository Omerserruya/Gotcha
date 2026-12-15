/**
 * WooCommerce product cards on the website widget (W9 phase b, 2026-10-14).
 *
 * The cards are built server-side from the store's own answer (the model only
 * ever names an id), stored on the message as `metadata.commerce`, and given
 * to the visitor in the SAME shape the widget already draws Shopify cards
 * from, so one renderer serves both.
 *
 * A card is bound to the store and the widget it was made for; the projection
 * refuses a payload from another store or another widget (a store swapped on
 * the workspace must not keep showing the old store's products).
 */
import { sameStoreHost } from "./store-host";
import { COLOUR_OPTION, swatchHex } from "./colour-swatch";

export const WOO_MESSAGE_TYPES = {
  PRODUCT: "woo_product",
  PRODUCT_CAROUSEL: "woo_product_carousel",
} as const;

export const MAX_WOO_VARIANTS = 30;

export interface WooCardVariant {
  /** The variation id; for a simple product, the product's own id. */
  variantId: string;
  title: string;
  price: string | null;
  compareAtPrice: string | null;
  /** In stock (not "outofstock"): what the card says about stock. */
  available: boolean;
  options: string[];
  /**
   * True when the store does not sell it through a cart: in stock with no
   * price ("price on request", purchasable false). The widget then offers no
   * Add to Cart and no stock label; the name is the Shopify card's, whose
   * selling-plan items cannot be carted from the chat either (2026-11-23).
   */
  requiresSellingPlan: boolean;
  /** The colour dot beside its chip (card task c, 2026-12-09): from its colour option's value; absent when unknown. */
  swatch?: { hex: string };
  /** Its own picture (https), absent when it has none or it is the product's main picture (2026-12-09). */
  imageUrl?: string;
}

export interface WooProductCard {
  productId: string;
  /** The product's slug. */
  handle: string;
  title: string;
  imageUrl: string | null;
  productUrl: string;
  currency: string | null;
  price: string | null;
  compareAtPrice: string | null;
  /**
   * The store sets its prices at render time (a discount-rules plugin) and this
   * product's page could not be read: no number is shown, only "the current
   * price is on the site" linking to the product (2026-11-15).
   */
  priceOnSite?: true;
  /**
   * A variable product whose variations sell at different prices: price is the lowest, and the widget says "from"
   * (2026-12-09, card task a). Absent when every variation costs the same, or a variation is selected.
   */
  priceFrom?: true;
  available: boolean;
  published: true;
  selectedVariantId: string | null;
  optionNames: string[];
  /** Options the shopper named that select no single in-stock variation, keyed by optionNames labels (card-options.ts). */
  selectedOptions?: Record<string, string>;
  reason: string | null;
  variants: WooCardVariant[];
}

export interface WooCommercePayload {
  kind: "woo_commerce";
  storeUrl: string;
  channelAccountId: string;
  products: WooProductCard[];
  addToCartEnabled: boolean;
  source: "ai" | "agent";
}

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : typeof v === "number" ? String(v) : null);


function httpsUrl(v: unknown): string | null {
  if (typeof v !== "string") return null;
  try {
    const u = new URL(v);
    return u.protocol === "https:" ? u.toString() : null;
  } catch {
    return null;
  }
}

// Stock and "sold through a cart" are two facts (2026-11-23): an in-stock
// product with no price (price on request, common in bridal and luxury) is
// purchasable:false, and read as one fact its card said "אזל מהמלאי".
const inStock = (p: any) => p?.stock_status !== "outofstock";
const notCartable = (p: any) => p?.purchasable === false;

/**
 * One card from a Woo product (REST v3) and, for a variable product, its
 * variations. Null when the store would not sell it on its own page:
 * not published, hidden, or a type the widget cannot put in a cart
 * (grouped, external).
 */
export function buildWooProductCard(
  raw: any,
  variations: any[] | null,
  opts: {
    storeUrl: string; currency: string | null; reason?: string | null; selectedVariantId?: string | null;
    /** Colour value -> hex: the workspace's override map, then the store's own (colour-swatch.ts). */
    swatchOverride?: Record<string, unknown> | null; swatchStore?: Record<string, unknown> | null;
  },
): WooProductCard | null {
  if (!raw || raw.status !== "publish" || raw.catalog_visibility === "hidden") return null;
  const type = String(raw.type ?? "simple");
  if (type !== "simple" && type !== "variable") return null;
  const productId = str(raw.id);
  if (!productId) return null;
  const base = opts.storeUrl.replace(/\/+$/, "");
  const link = httpsUrl(raw.permalink);
  // The product's own page when it is on the store, www or not (storeHostKey); else the store's ?p= link.
  const productUrl = link && sameStoreHost(link, base) ? link : `${base}/?p=${encodeURIComponent(productId)}`;
  const onSale = !!str(raw.sale_price) && str(raw.regular_price) !== str(raw.sale_price);

  let variants: WooCardVariant[];
  let optionNames: string[] = [];
  const mainImage = Array.isArray(raw.images) ? httpsUrl(raw.images[0]?.src) : null;
  if (type === "variable") {
    optionNames = (Array.isArray(raw.attributes) ? raw.attributes : [])
      .filter((a: any) => a?.variation && typeof a?.name === "string")
      .map((a: any) => a.name);
    variants = (Array.isArray(variations) ? variations : [])
      .filter((v) => v && (v.status === undefined || v.status === "publish"))
      .slice(0, MAX_WOO_VARIANTS)
      .map((v) => {
        const options = (Array.isArray(v.attributes) ? v.attributes : []).map((a: any) => String(a?.option ?? "")).filter(Boolean);
        const vSale = !!str(v.sale_price) && str(v.regular_price) !== str(v.sale_price);
        // The colour attribute by its own name on the variation (its order need not be the parent's).
        const colour = (Array.isArray(v.attributes) ? v.attributes : []).find((a: any) => COLOUR_OPTION.test(String(a?.name ?? "")) && a?.option);
        let hex: string | null = null;
        try { hex = colour ? swatchHex(String(colour.option), opts.swatchOverride, opts.swatchStore) : null; } catch { hex = null; }
        return {
          variantId: String(v.id),
          title: options.join(" / ") || String(raw.name ?? ""),
          price: str(v.price),
          compareAtPrice: vSale ? str(v.regular_price) : null,
          available: inStock(v),
          options,
          requiresSellingPlan: notCartable(v),
          ...(hex ? { swatch: { hex } } : {}),
          ...(() => { const img = httpsUrl(v?.image?.src); return img && img !== mainImage ? { imageUrl: img } : {}; })(),
        };
      });
  } else {
    variants = [{
      variantId: productId,
      title: String(raw.name ?? ""),
      price: str(raw.price),
      compareAtPrice: onSale ? str(raw.regular_price) : null,
      available: inStock(raw),
      options: [],
      requiresSellingPlan: notCartable(raw),
    }];
  }
  const available = type === "variable" ? variants.some((v) => v.available) : inStock(raw);
  // A variable product's card price comes from its variations (2026-12-09): Woo marks the parent on sale when ANY
  // variation is, with an empty parent sale price, so the parent's own fields say nothing reliable. The lowest price
  // of the variations in stock (else of all), with that variation's struck-through price; "from" when they differ.
  // A variation the reply chose (variant_id) is selected, and its own price is the card's.
  let price = str(raw.price);
  let compareAtPrice = onSale ? str(raw.regular_price) : null;
  let priceFrom = false;
  let selectedVariantId: string | null = type === "simple" ? productId : null;
  if (type === "variable") {
    const priced = variants.filter((v) => v.price != null && Number.isFinite(Number(v.price)) && Number(v.price) > 0);
    const pool = priced.some((v) => v.available) ? priced.filter((v) => v.available) : priced;
    const chosen = opts.selectedVariantId ? variants.find((v) => v.variantId === String(opts.selectedVariantId)) ?? null : null;
    if (chosen) {
      selectedVariantId = chosen.variantId;
      if (chosen.price != null) { price = chosen.price; compareAtPrice = chosen.compareAtPrice; }
    } else if (pool.length) {
      const low = pool.reduce((a, b) => (Number(b.price) < Number(a.price) ? b : a));
      price = low.price;
      priceFrom = new Set(pool.map((v) => Number(v.price))).size > 1;
      // "From" is the lowest price only: no struck price and no discount badge on the card (2026-12-09, dev shot:
      // "החל מ־ 104.30" beside a struck 149 and "30% הנחה", when only the cheapest variations were on sale). A chosen
      // variation brings its own struck price (the widget reads the variant's compareAtPrice first).
      compareAtPrice = priceFrom ? null : low.compareAtPrice;
    }
  }
  return {
    productId,
    handle: String(raw.slug ?? ""),
    title: String(raw.name ?? ""),
    imageUrl: mainImage,
    productUrl,
    currency: opts.currency,
    price,
    compareAtPrice,
    ...(priceFrom ? { priceFrom: true as const } : {}),
    available,
    published: true,
    selectedVariantId,
    optionNames,
    reason: opts.reason ? String(opts.reason).slice(0, 200) : null,
    variants,
  };
}

/** The visitor's view of a Woo card payload, or null when it is not this store's and this widget's. */
export function projectWooCommerce(
  meta: unknown,
  ctx: { storeUrl: string | null; channelAccountId: string },
): { addToCartEnabled: boolean; products: Array<Record<string, unknown>> } | null {
  const p = (meta as any)?.commerce as WooCommercePayload | undefined;
  if (!p || p.kind !== "woo_commerce" || !ctx.storeUrl) return null;
  if (!sameStoreHost(p.storeUrl, ctx.storeUrl) || p.channelAccountId !== ctx.channelAccountId) return null;
  if (!Array.isArray(p.products) || !p.products.length) return null;
  return {
    addToCartEnabled: p.addToCartEnabled === true,
    products: p.products.map((c) => ({
      productId: c.productId, handle: c.handle, title: c.title, imageUrl: c.imageUrl, productUrl: c.productUrl,
      currency: c.currency, price: c.price, compareAtPrice: c.compareAtPrice, ...(c.priceFrom ? { priceFrom: true } : {}), ...(c.priceOnSite ? { priceOnSite: true } : {}), available: c.available, published: true,
      selectedVariantId: c.selectedVariantId, optionNames: c.optionNames, ...(c.selectedOptions ? { selectedOptions: c.selectedOptions } : {}), reason: c.reason,
      variants: (c.variants ?? []).map((v) => ({
        variantId: v.variantId, title: v.title, price: v.price, compareAtPrice: v.compareAtPrice,
        available: v.available, options: v.options, requiresSellingPlan: v.requiresSellingPlan === true,
        ...(v.swatch?.hex ? { swatch: { hex: v.swatch.hex } } : {}),
        ...(v.imageUrl ? { imageUrl: v.imageUrl } : {}),
      })),
    })),
  };
}

/** The plain-text line a card message carries (inbox, notifications, channels without cards). */
export function summarizeWooCards(cards: WooProductCard[]): string {
  return cards.map((c) => [c.title, c.price ? `${c.price}${c.currency ? ` ${c.currency}` : ""}` : null].filter(Boolean).join(" - ")).join("\n");
}

// ─── Add to cart (W9 phase c) ────────────────────────────────

export const MAX_CART_QUANTITY = 10;

export type WooCartRefusal =
  | "not_for_sale"         // not published / hidden / not simple or variable / not purchasable
  | "out_of_stock"
  | "choose_variant"       // a variable product with no variation chosen
  | "variant_not_found"    // the variation is not this product's (or not published)
  | "choose_on_product_page"; // the variation leaves an option open ("any size"): the store page asks it

/**
 * The store's own add-to-cart link for one line, after checking the store's
 * answer (never the browser's word): the classic WooCommerce
 * `?add-to-cart=<id>&quantity=<n>` (plus `variation_id` for a variation).
 * Following it adds the line to THIS visitor's cart on the store; no order is
 * created. Built with URL APIs on the connected store's address only.
 */
export function wooCartLine(input: {
  storeUrl: string;
  product: any;
  variation: any | null;
  variantId: string | null;
  quantity: unknown;
}): { ok: true; cartUrl: string; productId: string; variantId: string; quantity: number } | { ok: false; reason: WooCartRefusal } {
  const p = input.product;
  const type = String(p?.type ?? "");
  if (!p || p.status !== "publish" || p.catalog_visibility === "hidden" || (type !== "simple" && type !== "variable") || p.purchasable === false) {
    return { ok: false, reason: "not_for_sale" };
  }
  const q = Math.floor(Number(input.quantity ?? 1));
  const quantity = Number.isFinite(q) ? Math.min(MAX_CART_QUANTITY, Math.max(1, q)) : 1;
  const productId = String(p.id);
  const url = new URL(input.storeUrl.replace(/\/+$/, "") + "/");
  url.search = "";

  if (type === "simple") {
    if (p.stock_status === "outofstock") return { ok: false, reason: "out_of_stock" };
    url.searchParams.set("add-to-cart", productId);
    url.searchParams.set("quantity", String(quantity));
    return { ok: true, cartUrl: url.toString(), productId, variantId: productId, quantity };
  }

  if (!input.variantId) return { ok: false, reason: "choose_variant" };
  const v = input.variation;
  if (!v || String(v.id) !== String(input.variantId) || (v.status !== undefined && v.status !== "publish")) {
    return { ok: false, reason: "variant_not_found" };
  }
  if (v.purchasable === false) return { ok: false, reason: "not_for_sale" };
  if (v.stock_status === "outofstock") return { ok: false, reason: "out_of_stock" };
  // An attribute the variation leaves open ("any size") must be chosen on
  // the store's page: the link cannot name a value the shopper did not pick.
  const attrs = Array.isArray(v.attributes) ? v.attributes : [];
  if (attrs.some((a: any) => !String(a?.option ?? "").trim())) return { ok: false, reason: "choose_on_product_page" };
  url.searchParams.set("add-to-cart", productId);
  url.searchParams.set("variation_id", String(v.id));
  url.searchParams.set("quantity", String(quantity));
  return { ok: true, cartUrl: url.toString(), productId, variantId: String(v.id), quantity };
}
