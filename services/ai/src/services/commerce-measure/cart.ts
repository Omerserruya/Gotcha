/**
 * Add-to-cart, as it happens in our chat (2026-11-24, measurement).
 *
 * WooCommerce website widget: /cart/validate checks the line against the store and hands out the store's own
 * ?add-to-cart= link, which the widget opens; the store does the add, and nothing tells us afterwards. So a
 * validated line with its link handed out IS the add here ("added to cart from the widget (link opened)").
 *
 * Shopify chat: /cart/validate checks the line, then the storefront bridge adds it on the theme's own
 * /cart/add.js and reports only { ok } to /cart/result. The validated line waits in Redis (15 min, newest first,
 * per visitor); the result takes the newest one: ok records the add with that line, not ok records a failure.
 *
 * Success only is an add; a refusal or a failed storefront add is a failure, counted apart with its code and no
 * value. Never in the shopper's way: every write here runs after the answer and swallows its own errors.
 */
import crypto from "crypto";
import { getRedis } from "@chatcenter/shared";
import { commerceStore, type CartSource, type StorePlatform } from "./store";

export const SHOPIFY_LINE_TTL_S = 15 * 60;
const MAX_WAITING = 10;
const lineKey = (tenantId: string, visitorId: string) => `commerce:cart-line:${tenantId}:${crypto.createHash("sha256").update(visitorId).digest("hex").slice(0, 32)}`;

const newKey = (kind: string) => `${kind}:${crypto.randomUUID()}`;
const num = (v: unknown): number | null => {
  const n = typeof v === "string" ? Number(v.replace(/,/g, "")) : Number(v);
  return v == null || v === "" || !Number.isFinite(n) ? null : n;
};

export interface CartContext {
  tenantId: string;
  conversationId: string | null;
  channel: string | null;
  storePlatform: StorePlatform;
  source?: CartSource;
}

export async function recordCartAdd(ctx: CartContext, line: { productId: string | null; variantId: string | null; quantity: number; unitPrice: unknown; currency: string | null | undefined }, at = new Date()): Promise<void> {
  await commerceStore().recordAddToCart({
    tenantId: ctx.tenantId,
    conversationId: ctx.conversationId,
    channel: ctx.channel,
    source: ctx.source ?? "widget_card",
    storePlatform: ctx.storePlatform,
    productId: line.productId,
    variantId: line.variantId,
    quantity: Math.max(1, Math.floor(Number(line.quantity) || 1)),
    unitPrice: num(line.unitPrice),
    currency: typeof line.currency === "string" && /^[A-Za-z]{3}$/.test(line.currency) ? line.currency.toUpperCase() : null,
    at,
    dedupeKey: newKey("cart"),
  }).catch((err) => console.warn(`[commerce] add_to_cart not recorded tenant=${ctx.tenantId}:`, (err as Error)?.message));
}

export async function recordCartFailure(ctx: CartContext, code: string, at = new Date()): Promise<void> {
  await commerceStore().recordAddToCartFailed({
    tenantId: ctx.tenantId,
    conversationId: ctx.conversationId,
    channel: ctx.channel,
    source: ctx.source ?? "widget_card",
    storePlatform: ctx.storePlatform,
    code: String(code || "unknown").slice(0, 64),
    at,
    dedupeKey: newKey("cart-failed"),
  }).catch((err) => console.warn(`[commerce] add_to_cart_failed not recorded tenant=${ctx.tenantId}:`, (err as Error)?.message));
}

/** The Woo widget's validated line: the price is the store's (the variation's when there is one). */
export function wooLinePrice(product: any, variation: any | null): number | null {
  return num(variation?.price) ?? num(product?.price);
}

export interface WaitingShopifyLine {
  conversationId: string | null;
  productId: string | null;
  variantId: string;
  quantity: number;
  price: string | null;
  currency: string | null;
}

/** Shopify /cart/validate succeeded: keep the line for its /cart/result. */
export async function holdShopifyLine(tenantId: string, visitorId: string, line: WaitingShopifyLine, redis: any = getRedis()): Promise<void> {
  const key = lineKey(tenantId, visitorId);
  await redis.lpush(key, JSON.stringify(line));
  await redis.ltrim(key, 0, MAX_WAITING - 1);
  await redis.expire(key, SHOPIFY_LINE_TTL_S);
}

/** Shopify /cart/result: the newest waiting line (taken, so a repeated result never counts twice). */
export async function takeShopifyLine(tenantId: string, visitorId: string, redis: any = getRedis()): Promise<WaitingShopifyLine | null> {
  const raw = await redis.lpop(lineKey(tenantId, visitorId));
  if (!raw) return null;
  try { return JSON.parse(raw) as WaitingShopifyLine; } catch { return null; }
}

/** The /cart/result outcome, recorded. No waiting line (expired, or a result without a validate): nothing. */
export async function settleShopifyResult(tenantId: string, visitorId: string, ok: boolean, channel = "SHOPIFY_LIVE_CHAT", redis: any = getRedis()): Promise<"added" | "failed" | "no_line"> {
  const line = await takeShopifyLine(tenantId, visitorId, redis);
  if (!line) return "no_line";
  const ctx: CartContext = { tenantId, conversationId: line.conversationId, channel, storePlatform: "shopify" };
  if (!ok) { await recordCartFailure(ctx, "storefront"); return "failed"; }
  await recordCartAdd(ctx, { productId: line.productId, variantId: line.variantId, quantity: line.quantity, unitPrice: line.price, currency: line.currency });
  return "added";
}
