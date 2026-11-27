/**
 * Purchase attribution (2026-11-24, measurement). An order counts for the AI chat, once, when
 *   token:   its landing page or referrer carries our gc token (links.ts), which maps to the conversation; or
 *   utm:     it carries utm_source=gotcha without a token we know (the conversation from the contact match, if any); or
 *   contact: the order's phone or email belongs to a conversation the AI wrote in during the 7 days before the order.
 *
 * Where an order's landing page is read:
 *   WooCommerce (8.5+ order attribution): meta _wc_order_attribution_session_entry / _referrer / _utm_source.
 *   Shopify: landing_site / referring_site.
 * Stored: order id, total, currency, how it matched, the conversation, when. Never a phone, an email or a name,
 * in the store or in a log.
 */
import { prisma, normalizePhone } from "@chatcenter/shared";
import { trackingFromUrl } from "./links";
import { commerceStore, type MatchedBy, type StorePlatform, type WriteResult } from "./store";

export const ATTRIBUTION_WINDOW_MS = 7 * 24 * 3600_000;
/** The bot's own outbound messages carry this sender (ai-bot.service, woo-chat-turn). */
export const BOT_SENDER = "AI Bot";

export interface OrderSignals {
  orderId: string;
  total: number | null;
  currency: string | null;
  at: Date;
  token: string | null;
  utmSource: string | null;
  phone: string | null;
  email: string | null;
}

const num = (v: unknown): number | null => {
  const n = Number(v);
  return v == null || v === "" || !Number.isFinite(n) ? null : n;
};
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const gmt = (v: unknown): Date | null => {
  const s = str(v);
  if (!s) return null;
  const d = new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : `${s}Z`);
  return Number.isNaN(d.getTime()) ? null : d;
};

/** The first of several landing values that carries a token, else the first utm_source. */
function trackingOf(...values: Array<string | null>): { token: string | null; utmSource: string | null } {
  let utmSource: string | null = null;
  for (const v of values) {
    const t = trackingFromUrl(v);
    if (t.token) return { token: t.token, utmSource: t.utmSource ?? utmSource };
    utmSource = utmSource ?? t.utmSource;
  }
  return { token: null, utmSource };
}

export function wooOrderSignals(order: any): OrderSignals | null {
  if (!order?.id) return null;
  const meta = new Map<string, string>();
  for (const m of Array.isArray(order.meta_data) ? order.meta_data : []) {
    if (typeof m?.key === "string" && typeof m?.value === "string") meta.set(m.key, m.value);
  }
  const t = trackingOf(meta.get("_wc_order_attribution_session_entry") ?? null, meta.get("_wc_order_attribution_referrer") ?? null);
  const billing = order.billing ?? {};
  return {
    orderId: String(order.id),
    total: num(order.total),
    currency: str(order.currency)?.toUpperCase() ?? null,
    at: gmt(order.date_paid_gmt) ?? gmt(order.date_created_gmt) ?? new Date(),
    token: t.token,
    utmSource: str(meta.get("_wc_order_attribution_utm_source"))?.toLowerCase() ?? t.utmSource,
    phone: str(billing.phone) ?? str(order.shipping?.phone),
    email: str(billing.email),
  };
}

export function shopifyOrderSignals(order: any): OrderSignals | null {
  if (!order?.id) return null;
  const t = trackingOf(str(order.landing_site), str(order.referring_site));
  const at = new Date(String(order.created_at ?? order.processed_at ?? ""));
  return {
    orderId: String(order.id),
    total: num(order.total_price ?? order.current_total_price),
    currency: str(order.currency ?? order.presentment_currency)?.toUpperCase() ?? null,
    at: Number.isNaN(at.getTime()) ? new Date() : at,
    token: t.token,
    utmSource: t.utmSource,
    phone: str(order.phone) ?? str(order.customer?.phone) ?? str(order.billing_address?.phone) ?? str(order.shipping_address?.phone),
    email: str(order.email) ?? str(order.contact_email) ?? str(order.customer?.email),
  };
}

/** A Konimbo order (the order_created webhook's "order", 2026-11-27, item C): no landing data, so the contact. */
export function konimboOrderSignals(order: any): OrderSignals | null {
  if (!order?.id) return null;
  return {
    orderId: String(order.id),
    total: num(order.total_price),
    currency: "ILS",
    at: gmt(order.created_at) ?? new Date(),
    token: trackingOf(str(order.full_url)).token,
    utmSource: trackingOf(str(order.full_url)).utmSource,
    phone: str(order.phone),
    email: str(order.email),
  };
}

/** The forms a phone is stored in here: E.164, its digits (WhatsApp ids), and the Israeli local form. */
export function phoneForms(raw: string | null): string[] {
  if (!raw) return [];
  const e164 = normalizePhone(raw, "IL");
  if (!/^\+\d{8,15}$/.test(e164)) return [];
  const digits = e164.slice(1);
  const forms = [e164, digits];
  if (digits.startsWith("972")) forms.push(`0${digits.slice(3)}`);
  return forms;
}

/**
 * The conversation, among this customer's, where the AI wrote last in the window before the order. Tenant-scoped
 * throughout: a phone or email of another tenant's customer matches nothing.
 */
export async function contactConversation(tenantId: string, who: { phone: string | null; email: string | null }, at: Date, db: any = prisma): Promise<{ conversationId: string; channel: string } | null> {
  const phones = phoneForms(who.phone);
  const email = who.email && /^[^\s@]+@[^\s@]+$/.test(who.email) ? who.email.toLowerCase() : null;
  if (!phones.length && !email) return null;
  const or: any[] = [];
  if (phones.length) or.push({ phone: { in: phones } }, { externalId: { in: phones } });
  if (email) or.push({ email: { equals: email, mode: "insensitive" } }, { externalId: email });
  const seeds: any[] = await db.contact.findMany({ where: { tenantId, OR: or }, select: { channel: true, externalId: true, personId: true }, take: 50 });
  const personIds = [...new Set(seeds.map((c) => c.personId).filter(Boolean))];
  const siblings: any[] = personIds.length
    ? await db.contact.findMany({ where: { tenantId, personId: { in: personIds } }, select: { channel: true, externalId: true, personId: true }, take: 50 })
    : [];
  const keys = new Map<string, { channel: any; customerExternalId: string }>();
  for (const c of [...seeds, ...siblings]) keys.set(`${c.channel}:${c.externalId}`, { channel: c.channel, customerExternalId: c.externalId });
  const convWhere: any[] = [...keys.values()];
  if (phones.length) convWhere.push({ customerExternalId: { in: phones } });
  const convs: any[] = await db.conversation.findMany({ where: { tenantId, OR: convWhere }, select: { id: true, channel: true }, take: 100 });
  if (!convs.length) return null;
  const last = await db.message.findFirst({
    where: {
      tenantId,
      conversationId: { in: convs.map((c) => c.id) },
      direction: "OUTBOUND",
      senderName: BOT_SENDER,
      createdAt: { gte: new Date(at.getTime() - ATTRIBUTION_WINDOW_MS), lte: at },
    },
    orderBy: { createdAt: "desc" },
    select: { conversationId: true },
  });
  if (!last) return null;
  const conv = convs.find((c) => c.id === last.conversationId);
  return { conversationId: last.conversationId, channel: String(conv?.channel ?? "") };
}

export type AttributionOutcome = WriteResult | "not_attributed" | "skipped";

/** One order: matched and recorded once, or not ours. */
export async function attributeOrder(tenantId: string, platform: StorePlatform, s: OrderSignals, db: any = prisma): Promise<{ outcome: AttributionOutcome; matchedBy?: MatchedBy }> {
  const store = commerceStore();
  if (!store.durable) return { outcome: "skipped" };
  if (await store.hasOrder(tenantId, platform, s.orderId)) return { outcome: "duplicate" };
  let matchedBy: MatchedBy | null = null;
  let conv: { conversationId: string; channel: string } | null = null;
  if (s.token) {
    conv = await store.conversationForToken(tenantId, s.token);
    if (conv) matchedBy = "token";
  }
  if (!matchedBy && s.utmSource === "gotcha") {
    matchedBy = "utm";
    conv = await contactConversation(tenantId, s, s.at, db).catch(() => null);
  }
  if (!matchedBy) {
    conv = await contactConversation(tenantId, s, s.at, db).catch(() => null);
    if (conv) matchedBy = "contact";
  }
  if (!matchedBy) return { outcome: "not_attributed" };
  const outcome = await store.recordAttributedOrder({
    tenantId, storePlatform: platform, orderId: s.orderId, total: s.total, currency: s.currency,
    matchedBy, conversationId: conv?.conversationId ?? null, channel: conv?.channel || null, at: s.at,
  });
  if (outcome === "recorded") console.log(`[commerce] order attributed tenant=${tenantId} ${platform} order=${s.orderId} by=${matchedBy} conv=${conv?.conversationId ?? "-"}`);
  return { outcome, matchedBy };
}

/** Woo statuses that mean an order was placed (the poller's PAID set). */
export const WOO_PLACED = new Set(["processing", "completed", "on-hold"]);

export async function attributeWooOrder(tenantId: string, order: any, db: any = prisma): Promise<AttributionOutcome> {
  if (!WOO_PLACED.has(String(order?.status ?? ""))) return "skipped";
  const s = wooOrderSignals(order);
  return s ? (await attributeOrder(tenantId, "woocommerce", s, db)).outcome : "skipped";
}

export async function attributeShopifyOrder(tenantId: string, order: any, db: any = prisma): Promise<AttributionOutcome> {
  if (order?.cancelled_at || order?.test === true) return "skipped";
  const s = shopifyOrderSignals(order);
  return s ? (await attributeOrder(tenantId, "shopify", s, db)).outcome : "skipped";
}

export async function attributeKonimboOrder(tenantId: string, order: any, db: any = prisma): Promise<AttributionOutcome> {
  const s = konimboOrderSignals(order);
  return s ? (await attributeOrder(tenantId, "konimbo", s, db)).outcome : "skipped";
}
