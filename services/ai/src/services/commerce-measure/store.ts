/**
 * Where commerce measurement is kept (2026-11-24). Everything that writes or reads it goes through this module,
 * so the storage behind it is one decision in one file.
 *
 * Kept: an add-to-cart (success only), a failed add-to-cart (counted apart, no value), an attributed order (once
 * per order), and the conversation behind each link token. Ids and amounts only: never a phone, an email or a name.
 *
 * Until a durable store is chosen this module stores NOTHING: `durable` is false, writes say "not_stored" and log
 * ids only, a conversation gets no token (links carry utm only), and the attribution work that would need the
 * store is skipped by its callers.
 */

export type StorePlatform = "woocommerce" | "shopify";
/** widget_card: the add-to-cart button on a product card in our chat. chat_link: a store link the bot sent. */
export type CartSource = "widget_card" | "chat_link";
export type MatchedBy = "token" | "utm" | "contact";

export interface AddToCartEvent {
  tenantId: string;
  conversationId: string | null;
  channel: string | null;
  source: CartSource;
  storePlatform: StorePlatform;
  productId: string | null;
  variantId: string | null;
  quantity: number;
  unitPrice: number | null;
  currency: string | null;
  at: Date;
  /** Unique per tenant: the same add is never counted twice. */
  dedupeKey: string;
}

export interface FailedAddToCartEvent {
  tenantId: string;
  conversationId: string | null;
  channel: string | null;
  source: CartSource;
  storePlatform: StorePlatform;
  code: string;
  at: Date;
  dedupeKey: string;
}

export interface AttributedOrderEvent {
  tenantId: string;
  storePlatform: StorePlatform;
  orderId: string;
  total: number | null;
  currency: string | null;
  matchedBy: MatchedBy;
  conversationId: string | null;
  channel: string | null;
  at: Date;
}

/** One stored row, as the report reads it. */
export interface CommerceRow {
  kind: "add_to_cart" | "add_to_cart_failed" | "order_attributed";
  at: Date;
  source: CartSource | null;
  storePlatform: StorePlatform;
  quantity: number | null;
  unitPrice: number | null;
  lineValue: number | null;
  currency: string | null;
  orderTotal: number | null;
  matchedBy: MatchedBy | null;
  failCode: string | null;
}

export type WriteResult = "recorded" | "duplicate" | "not_stored";

export interface CommerceStore {
  readonly durable: boolean;
  recordAddToCart(e: AddToCartEvent): Promise<WriteResult>;
  recordAddToCartFailed(e: FailedAddToCartEvent): Promise<WriteResult>;
  recordAttributedOrder(e: AttributedOrderEvent): Promise<WriteResult>;
  /** True when this order is already attributed (skip the matching work). */
  hasOrder(tenantId: string, platform: StorePlatform, orderId: string): Promise<boolean>;
  /** The conversation's link token, minted once and reused; null when nothing durable can map it back. */
  linkToken(tenantId: string, conversationId: string, channel: string): Promise<string | null>;
  /** The conversation a token was minted for, only within this tenant. */
  conversationForToken(tenantId: string, token: string): Promise<{ conversationId: string; channel: string } | null>;
  rows(tenantId: string, from: Date, to: Date): Promise<CommerceRow[]>;
}

export function lineValue(unitPrice: number | null, quantity: number): number | null {
  return unitPrice == null || !Number.isFinite(unitPrice) ? null : Math.round(unitPrice * quantity * 100) / 100;
}

export const orderKey = (platform: StorePlatform, orderId: string) => `order:${platform}:${orderId}`;

/** No durable storage: nothing is kept, the event is logged with ids only. */
export const unstoredCommerceStore: CommerceStore = {
  durable: false,
  async recordAddToCart(e) {
    console.log(`[commerce] add_to_cart (not stored) tenant=${e.tenantId} conv=${e.conversationId ?? "-"} ${e.storePlatform}/${e.source} product=${e.productId ?? "-"} variant=${e.variantId ?? "-"} qty=${e.quantity}`);
    return "not_stored";
  },
  async recordAddToCartFailed(e) {
    console.log(`[commerce] add_to_cart_failed (not stored) tenant=${e.tenantId} conv=${e.conversationId ?? "-"} ${e.storePlatform}/${e.source} code=${e.code}`);
    return "not_stored";
  },
  async recordAttributedOrder(e) {
    console.log(`[commerce] order_attributed (not stored) tenant=${e.tenantId} ${e.storePlatform} order=${e.orderId} by=${e.matchedBy} conv=${e.conversationId ?? "-"}`);
    return "not_stored";
  },
  async hasOrder() { return false; },
  async linkToken() { return null; },
  async conversationForToken() { return null; },
  async rows() { return []; },
};

let current: CommerceStore = unstoredCommerceStore;

export function commerceStore(): CommerceStore {
  return current;
}

/** Tests only. */
export function setCommerceStoreForTests(s: CommerceStore | null): void {
  current = s ?? unstoredCommerceStore;
}
