/**
 * Similar items from a product card (2026-12-03, Omer, async parity for the web chat): a visitor taps "similar" on a
 * card, and up to 6 products like it, in stock now, come back as a carousel IN the conversation: a normal outbound
 * message the inbox sees and a reload keeps (the same card shapes the bot sends).
 *
 * Ranking is the product index's (similarProductIds: meaning plus a shared category, in stock by the snapshot); the
 * cards read the store live and keep only what is in stock now, never the product itself. Nothing like it: no message.
 * Generic: no store's words.
 */
import { prisma, publishEvent, type ProductSnapshot } from "@chatcenter/shared";
import type { similarProductIds } from "./product-index.service";
import type { similarCards } from "./woo-chat-turn.service";
import type { connectedWooStore } from "./website-widget.service";
import type { getProductSnapshots } from "./shopify-catalog.service";
import { buildProductMessageRecord, type ProductMessageRecord } from "./shopify-commerce-message.service";

/** As the product index keys a Woo store (woocommerce.adapter wooIndexStoreKey), without loading the connectors. */
const wooIndexStoreKey = (storeUrl: string, lang: string | null) => { const url = String(storeUrl ?? "").replace(/\/$/, ""); return lang ? `${url}|${lang}` : url; };
const SIMILAR_MAX = 6;

export type SimilarOutcome =
  | { status: "invalid_product" }
  | { status: "product_not_found" }
  | { status: "none" }
  | { status: "sent"; message: any };

/** A product id as a store gives it: digits, or a Shopify gid. */
export const validProductId = (v: unknown): string | null => {
  const s = String(v ?? "").trim();
  return /^\d{1,20}$/.test(s) || /^gid:\/\/shopify\/Product\/\d{1,20}$/.test(s) ? s : null;
};
const numericId = (s: string) => s.replace(/^gid:\/\/shopify\/Product\//, "");

interface Deps {
  similar: typeof similarProductIds;
  wooStore: typeof connectedWooStore;
  wooCards: typeof similarCards;
  shopifySnapshots: typeof getProductSnapshots;
  append: (tenantId: string, conversationId: string, channel: "WEBCHAT" | "SHOPIFY_LIVE_CHAT", record: ProductMessageRecord) => Promise<any>;
}

/** The carousel goes into the conversation as the bot's message: the inbox sees it, the visitor's socket gets it. */
async function appendBotMessage(tenantId: string, conversationId: string, channel: "WEBCHAT" | "SHOPIFY_LIVE_CHAT", record: ProductMessageRecord): Promise<any> {
  // The cards' store links carry our tracking, like every bot reply (commerce-measure/egress.ts).
  const { tagBotReply } = await import("./commerce-measure/egress");
  const [r] = (await tagBotReply(tenantId, conversationId, { reply: null, structuredMessages: [{ body: record.body, messageType: record.messageType, metadata: record.metadata }] })).structuredMessages!;
  const message = await prisma.message.create({
    data: { tenantId, conversationId, channel: channel as any, direction: "OUTBOUND", body: r.body, messageType: r.messageType, senderName: "AI Bot", status: "SENT", metadata: r.metadata as any },
  });
  await prisma.conversation.update({ where: { id: conversationId }, data: { lastMessageAt: message.createdAt } });
  await publishEvent({ event: "message:new", tenantId, data: { message, conversationId, channel } });
  return message;
}

// Read at call time, never at import: a test that mocks one of these modules partly still loads this one.
// Loaded on first use: the chat routes import this file, and the store modules pull in every connector.
const real = (): Deps => ({
  similar: async (o) => (await import("./product-index.service")).similarProductIds(o),
  wooStore: async (t) => (await import("./website-widget.service")).connectedWooStore(t),
  wooCards: async (...a) => (await import("./woo-chat-turn.service")).similarCards(...a),
  shopifySnapshots: async (...a) => (await import("./shopify-catalog.service")).getProductSnapshots(...a),
  append: appendBotMessage,
});
let deps: Deps = real();
/** Test seam. No argument: restore. */
export function _setSimilarDeps(d?: Partial<Deps>): void {
  deps = { ...real(), ...(d ?? {}) };
}

/** The website widget (a WooCommerce store): the index is per store and language. */
export async function similarForWebchat(o: { tenantId: string; conversationId: string; channelAccountId: string; productId: unknown; addToCartEnabled: boolean; lang: string | null }): Promise<SimilarOutcome> {
  const productId = validProductId(o.productId);
  if (!productId || !/^\d+$/.test(productId)) return { status: "invalid_product" };
  const store = await deps.wooStore(o.tenantId).catch(() => null);
  if (!store) return { status: "product_not_found" };
  let got = { found: false, ids: [] as string[] };
  for (const lang of [...new Set([o.lang, null])]) {
    got = await deps.similar({ tenantId: o.tenantId, storeKey: wooIndexStoreKey(store.storeUrl, lang), productId, limit: SIMILAR_MAX });
    if (got.found) break;
  }
  if (!got.found) return { status: "product_not_found" };
  if (!got.ids.length) return { status: "none" };
  const record = await deps.wooCards(o.tenantId, { storeUrl: store.storeUrl, channelAccountId: o.channelAccountId, addToCartEnabled: o.addToCartEnabled }, productId, got.ids).catch(() => null);
  if (!record) return { status: "none" };
  return { status: "sent", message: await deps.append(o.tenantId, o.conversationId, "WEBCHAT", record) };
}

/** The Shopify chat: the index's store key is the shop; the cards are the catalogue's live snapshots. */
export async function similarForShopify(o: { tenantId: string; conversationId: string; channelAccountId: string; shopDomain: string; productId: unknown; addToCartEnabled: boolean; allowUnpublished: boolean }): Promise<SimilarOutcome> {
  const productId = validProductId(o.productId);
  if (!productId) return { status: "invalid_product" };
  const anchor = numericId(productId);
  const got = await deps.similar({ tenantId: o.tenantId, storeKey: `shopify:${o.shopDomain}`, productId: anchor, limit: SIMILAR_MAX });
  if (!got.found) return { status: "product_not_found" };
  const ids = got.ids.filter((id) => numericId(id) !== anchor);
  if (!ids.length) return { status: "none" };
  const resolved = await deps.shopifySnapshots(o.tenantId, ids.map((id) => ({ productId: id }))).catch(() => null);
  if (!resolved || !resolved.ok) return { status: "none" };
  const products: ProductSnapshot[] = resolved.data.filter((p: any) => (o.allowUnpublished || p.status === "active") && p.available && numericId(String(p.productId ?? "")) !== anchor);
  if (!products.length) return { status: "none" };
  const record = buildProductMessageRecord({ shopDomain: o.shopDomain, channelAccountId: o.channelAccountId, products, addToCartEnabled: o.addToCartEnabled, source: "ai" });
  if (!record) return { status: "none" };
  record.metadata = { ...record.metadata, similarTo: anchor };
  return { status: "sent", message: await deps.append(o.tenantId, o.conversationId, "SHOPIFY_LIVE_CHAT", record) };
}

/** HTTP status and body for an outcome; `project` turns the stored row into what the visitor sees. */
export function similarResponse(r: SimilarOutcome, project: (m: any) => unknown): { status: number; body: unknown } {
  if (r.status === "invalid_product") return { status: 400, body: { error: "invalid_product" } };
  if (r.status === "product_not_found") return { status: 404, body: { error: "product_not_found" } };
  if (r.status === "none") return { status: 200, body: { data: { message: null, products: [] } } };
  return { status: 200, body: { data: { message: project(r.message) } } };
}
