/**
 * Commerce measurement (2026-11-24): store links tagged at the reply's way out, add-to-cart recorded on success
 * only (failures apart), orders attributed once by token, utm or the 7-day contact match, and the report.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
vi.mock("../services/shopify-live-chat.service", () => ({ listChannels: vi.fn(async () => []) }));

import { tagStoreLinks, tagUrl, tagMetadataLinks, trackingFromUrl, utmMedium, hostOf } from "../services/commerce-measure/links";
import { tagReply, storeHostsFor, tagBotReply, clearStoreHostsCache } from "../services/commerce-measure/egress";
import { holdShopifyLine, settleShopifyResult, wooLinePrice } from "../services/commerce-measure/cart";
import { wooOrderSignals, shopifyOrderSignals, phoneForms, contactConversation, attributeOrder, attributeWooOrder, ATTRIBUTION_WINDOW_MS } from "../services/commerce-measure/attribution";
import { buildReport, parseReportRange, dayOf, SOURCE_LABELS } from "../services/commerce-measure/report";
import { setCommerceStoreForTests, unstoredCommerceStore, type CommerceStore, type CommerceRow } from "../services/commerce-measure/store";

const HOSTS = new Set(["smoovee.co.il", "alea.co.il"]);
const TAGS = { channel: "WHATSAPP", token: "AbC123xyZ9" };
const Q = "utm_source=gotcha&utm_medium=whatsapp&utm_campaign=ai_chat&gc=AbC123xyZ9";

/** An in-memory durable store, as the tables version behaves. */
function memoryStore() {
  const rows: Array<CommerceRow & { tenantId: string; orderId?: string; conversationId?: string | null }> = [];
  const tokens = new Map<string, { tenantId: string; conversationId: string; channel: string }>();
  const orders = new Set<string>();
  let n = 0;
  const s: CommerceStore & { rows_: typeof rows; tokens: typeof tokens } = {
    durable: true,
    rows_: rows,
    tokens,
    async recordAddToCart(e) {
      rows.push({ tenantId: e.tenantId, kind: "add_to_cart", at: e.at, source: e.source, storePlatform: e.storePlatform, quantity: e.quantity, unitPrice: e.unitPrice, lineValue: e.unitPrice == null ? null : e.unitPrice * e.quantity, currency: e.currency, orderTotal: null, matchedBy: null, failCode: null, conversationId: e.conversationId });
      return "recorded";
    },
    async recordAddToCartFailed(e) {
      rows.push({ tenantId: e.tenantId, kind: "add_to_cart_failed", at: e.at, source: e.source, storePlatform: e.storePlatform, quantity: null, unitPrice: null, lineValue: null, currency: null, orderTotal: null, matchedBy: null, failCode: e.code });
      return "recorded";
    },
    async recordAttributedOrder(e) {
      const k = `${e.tenantId}:${e.storePlatform}:${e.orderId}`;
      if (orders.has(k)) return "duplicate";
      orders.add(k);
      rows.push({ tenantId: e.tenantId, kind: "order_attributed", at: e.at, source: null, storePlatform: e.storePlatform, quantity: null, unitPrice: null, lineValue: null, currency: e.currency, orderTotal: e.total, matchedBy: e.matchedBy, failCode: null, orderId: e.orderId, conversationId: e.conversationId });
      return "recorded";
    },
    async hasOrder(t, p, o) { return orders.has(`${t}:${p}:${o}`); },
    async linkToken(tenantId, conversationId, channel) {
      for (const [tok, v] of tokens) if (v.conversationId === conversationId && v.tenantId === tenantId) return tok;
      const tok = `Tok${String(++n).padStart(7, "0")}`;
      tokens.set(tok, { tenantId, conversationId, channel });
      return tok;
    },
    async conversationForToken(tenantId, token) {
      const v = tokens.get(token);
      return v && v.tenantId === tenantId ? { conversationId: v.conversationId, channel: v.channel } : null;
    },
    async rows(tenantId) { return rows.filter((r) => r.tenantId === tenantId); },
  };
  return s;
}

afterEach(() => setCommerceStoreForTests(null));

describe("★ store links get our tracking; everything else is left alone", () => {
  it("a Hebrew reply with a Hebrew product path: the path stays as written", () => {
    const text = "הנה הסמובי השחור: https://smoovee.co.il/product/סמובי-שחור/ 🙂";
    expect(tagStoreLinks(text, HOSTS, TAGS)).toEqual({ text: `הנה הסמובי השחור: https://smoovee.co.il/product/סמובי-שחור/?${Q} 🙂`, tagged: 1 });
  });
  it("an existing query string and #fragment are kept", () => {
    expect(tagUrl("https://www.alea.co.il/shop/?orderby=price&size=M#reviews", HOSTS, TAGS)).toBe(`https://www.alea.co.il/shop/?orderby=price&size=M&${Q}#reviews`);
    expect(tagUrl("https://alea.co.il/shop?", HOSTS, TAGS)).toBe(`https://alea.co.il/shop?${Q}`);
  });
  it("sentence punctuation, WhatsApp *bold* and a markdown link's ) stay outside", () => {
    expect(tagStoreLinks("לינק: https://smoovee.co.il/p/1.", HOSTS, TAGS).text).toBe(`לינק: https://smoovee.co.il/p/1?${Q}.`);
    expect(tagStoreLinks("*https://smoovee.co.il/p/1*", HOSTS, TAGS).text).toBe(`*https://smoovee.co.il/p/1?${Q}*`);
    expect(tagStoreLinks("[לסמובי](https://smoovee.co.il/p/1)", HOSTS, TAGS).text).toBe(`[לסמובי](https://smoovee.co.il/p/1?${Q})`);
    expect(tagStoreLinks("(ראו https://smoovee.co.il/p/1)", HOSTS, TAGS).text).toBe(`(ראו https://smoovee.co.il/p/1?${Q})`);
  });
  it("another site, an image, a link already ours: untouched", () => {
    const t = "https://wa.me/972501234567 https://instagram.com/smoovee https://smoovee.co.il/wp-content/a.jpg https://smoovee.co.il/p/1?gc=Zzz1234567";
    expect(tagStoreLinks(t, HOSTS, TAGS)).toEqual({ text: t, tagged: 0 });
    expect(tagStoreLinks(t, new Set(), TAGS).tagged).toBe(0);
  });
  it("a subdomain is not the store; the store's own utm_source is not overwritten", () => {
    expect(tagUrl("https://evil.smoovee.co.il.attacker.com/p", HOSTS, TAGS)).toBeNull();
    expect(tagUrl("https://shop.smoovee.co.il/p", HOSTS, TAGS)).toBeNull();
    expect(tagUrl("https://smoovee.co.il/p?utm_source=newsletter", HOSTS, TAGS)).toBe("https://smoovee.co.il/p?utm_source=newsletter&utm_medium=whatsapp&utm_campaign=ai_chat&gc=AbC123xyZ9");
  });
  it("no token (nothing durable): utm only", () => {
    expect(tagUrl("https://smoovee.co.il/p", HOSTS, { channel: "SHOPIFY_LIVE_CHAT", token: null })).toBe("https://smoovee.co.il/p?utm_source=gotcha&utm_medium=shopify_chat&utm_campaign=ai_chat");
  });
  it("card metadata: product and cart links tagged, images and the store base not", () => {
    const meta = { cards: [{ productUrl: "https://smoovee.co.il/p/1", imageUrl: "https://smoovee.co.il/img/1", storeUrl: "https://smoovee.co.il" }], cartUrl: "https://smoovee.co.il/?add-to-cart=5&quantity=1" };
    const r = tagMetadataLinks(meta, HOSTS, TAGS);
    expect(r.tagged).toBe(2);
    expect(r.value.cards[0]).toEqual({ productUrl: `https://smoovee.co.il/p/1?${Q}`, imageUrl: "https://smoovee.co.il/img/1", storeUrl: "https://smoovee.co.il" });
    expect(r.value.cartUrl).toBe(`https://smoovee.co.il/?add-to-cart=5&quantity=1&${Q}`);
    expect(meta.cards[0].productUrl).toBe("https://smoovee.co.il/p/1");
  });
  it("utm_medium per channel; hosts from urls and bare domains", () => {
    expect(["WHATSAPP", "INSTAGRAM", "WEBCHAT", "SHOPIFY_LIVE_CHAT", "MESSENGER"].map(utmMedium)).toEqual(["whatsapp", "instagram", "webchat", "shopify_chat", "messenger"]);
    expect([hostOf("https://www.Smoovee.co.il/shop"), hostOf("alea-shop.myshopify.com"), hostOf("nonsense")]).toEqual(["smoovee.co.il", "alea-shop.myshopify.com", null]);
  });
  it("reading it back: a full URL, Shopify's relative landing_site, a bad token", () => {
    expect(trackingFromUrl(`https://smoovee.co.il/p/1?${Q}`)).toEqual({ token: "AbC123xyZ9", utmSource: "gotcha" });
    expect(trackingFromUrl(`/products/scarf?${Q}`)).toEqual({ token: "AbC123xyZ9", utmSource: "gotcha" });
    expect(trackingFromUrl("/products/scarf?gc=../../x&utm_source=GOTCHA")).toEqual({ token: null, utmSource: "gotcha" });
    expect(trackingFromUrl(null)).toEqual({ token: null, utmSource: null });
  });
});

describe("★ the reply's way out", () => {
  beforeEach(() => clearStoreHostsCache());
  const db = (conv: any = { channel: "WHATSAPP" }) => ({
    tenantIntegration: { findMany: async () => [{ config: { storeUrl: "https://smoovee.co.il" } }, { config: { shopDomain: "alea-shop.myshopify.com", primary_domain: "alea.co.il" } }] },
    businessProfile: { findUnique: async () => ({ websiteDomain: "www.smoovee-site.co.il" }) },
    commerceConnection: { findMany: async () => [] },
    conversation: { findFirst: async () => conv },
  });
  it("the tenant's hosts: the Woo store, the Shopify shop and primary domain, the website", async () => {
    const hosts = await storeHostsFor("t1", db(), async () => [{ config: { shopDomain: "alea-shop.myshopify.com", install: { storefrontDomains: ["shop.alea.co.il"] } } }] as any);
    expect([...hosts].sort()).toEqual(["alea-shop.myshopify.com", "alea.co.il", "shop.alea.co.il", "smoovee-site.co.il", "smoovee.co.il"]);
  });
  it("text, interim lines and cards, in one pass", () => {
    const r = tagReply({ reply: "https://smoovee.co.il/p/1", interimMessages: ["רגע בודקת"], structuredMessages: [{ messageType: "product_card", body: "", metadata: { productUrl: "https://alea.co.il/p/2" } }] }, HOSTS, TAGS);
    expect(r.tagged).toBe(2);
    expect(r.result.reply).toBe(`https://smoovee.co.il/p/1?${Q}`);
    expect(r.result.interimMessages).toEqual(["רגע בודקת"]);
  });
  it("★ a token is minted only for a reply with a store link, and reused", async () => {
    const s = memoryStore();
    setCommerceStoreForTests(s);
    const d = db();
    const none = await tagBotReply("t1", "c1", { reply: "שלום, איך אפשר לעזור?" }, d);
    expect(none.reply).toBe("שלום, איך אפשר לעזור?");
    expect(s.tokens.size).toBe(0);
    const a = await tagBotReply("t1", "c1", { reply: "https://smoovee.co.il/p/1" }, d);
    const b = await tagBotReply("t1", "c1", { reply: "https://smoovee.co.il/p/2" }, d);
    expect(s.tokens.size).toBe(1);
    const tok = [...s.tokens.keys()][0];
    expect(a.reply).toContain(`gc=${tok}`);
    expect(b.reply).toContain(`gc=${tok}`);
  });
  it("★ a v3 turn's output: the reply and its cards tagged; the card state, claims, hand-over and trace as they were", async () => {
    const s = memoryStore();
    setCommerceStoreForTests(s);
    const card = { focus: "צעיף משי", shown: [{ title: "צעיף משי", url: "https://alea.co.il/p/scarf" }] };
    const claims = [{ kind: "fact", text: "https://alea.co.il/p/scarf" }];
    const trace = { outcome: "answered", lastGate: "https://alea.co.il/p/scarf" };
    const out = {
      reply: "יש לנו את צעיף המשי: https://alea.co.il/p/scarf.",
      claims, handoff: null, actions: [], card, sideEffect: false, trace, auditId: "a1",
      structuredMessages: [{ messageType: "product_card", body: "", metadata: { productUrl: "https://alea.co.il/p/scarf", imageUrl: "https://alea.co.il/i/scarf.jpg" } }],
    };
    const before = JSON.stringify(out);
    const r = await tagBotReply("t1", "c1", out, db());
    const tok = [...s.tokens.keys()][0];
    expect(r.reply).toBe(`יש לנו את צעיף המשי: https://alea.co.il/p/scarf?utm_source=gotcha&utm_medium=whatsapp&utm_campaign=ai_chat&gc=${tok}.`);
    expect(r.structuredMessages[0].metadata).toEqual({ productUrl: `https://alea.co.il/p/scarf?utm_source=gotcha&utm_medium=whatsapp&utm_campaign=ai_chat&gc=${tok}`, imageUrl: "https://alea.co.il/i/scarf.jpg" });
    expect(r.card).toBe(card);
    expect(r.claims).toBe(claims);
    expect(r.trace).toBe(trace);
    expect([r.handoff, r.auditId, r.sideEffect]).toEqual([null, "a1", false]);
    // The turn's own object (what its last gate and audit saw) is never changed.
    expect(JSON.stringify(out)).toBe(before);
  });
  it("any failure: the reply as it was", async () => {
    setCommerceStoreForTests(memoryStore());
    const down = { ...db(), conversation: { findFirst: async () => { throw new Error("db down"); } } };
    const r = { reply: "https://smoovee.co.il/p/1" };
    expect(await tagBotReply("t1", "c1", r, down)).toEqual(r);
  });
});

describe("★ add-to-cart: success only, failures apart", () => {
  function redis() {
    const m = new Map<string, string[]>();
    return {
      async lpush(k: string, v: string) { m.set(k, [v, ...(m.get(k) ?? [])]); },
      async ltrim(k: string, a: number, b: number) { m.set(k, (m.get(k) ?? []).slice(a, b + 1)); },
      async expire() { return 1; },
      async lpop(k: string) { const l = m.get(k) ?? []; const v = l.shift(); m.set(k, l); return v ?? null; },
    };
  }
  it("Shopify: the validated line is recorded when the storefront says ok, with its value; once", async () => {
    const s = memoryStore();
    setCommerceStoreForTests(s);
    const r = redis();
    await holdShopifyLine("t1", "v1", { conversationId: "c1", productId: "p9", variantId: "4455", quantity: 2, price: "89.90", currency: "ILS" }, r);
    expect(await settleShopifyResult("t1", "v1", true, "SHOPIFY_LIVE_CHAT", r)).toBe("added");
    expect(await settleShopifyResult("t1", "v1", true, "SHOPIFY_LIVE_CHAT", r)).toBe("no_line");
    expect(s.rows_).toHaveLength(1);
    expect(s.rows_[0]).toMatchObject({ kind: "add_to_cart", source: "widget_card", storePlatform: "shopify", quantity: 2, unitPrice: 89.9, currency: "ILS", conversationId: "c1" });
    expect(s.rows_[0].lineValue).toBeCloseTo(179.8);
  });
  it("Shopify: the storefront failed: a failure, no value; another visitor's line is not taken", async () => {
    const s = memoryStore();
    setCommerceStoreForTests(s);
    const r = redis();
    await holdShopifyLine("t1", "v1", { conversationId: "c1", productId: "p9", variantId: "4455", quantity: 1, price: "10", currency: "ILS" }, r);
    expect(await settleShopifyResult("t1", "v2", true, "SHOPIFY_LIVE_CHAT", r)).toBe("no_line");
    expect(await settleShopifyResult("t2", "v1", true, "SHOPIFY_LIVE_CHAT", r)).toBe("no_line");
    expect(await settleShopifyResult("t1", "v1", false, "SHOPIFY_LIVE_CHAT", r)).toBe("failed");
    expect(s.rows_.map((x) => [x.kind, x.failCode, x.lineValue])).toEqual([["add_to_cart_failed", "storefront", null]]);
  });
  it("Woo: the variation's price, else the product's", () => {
    expect(wooLinePrice({ price: "120" }, { price: "99.5" })).toBe(99.5);
    expect(wooLinePrice({ price: "120" }, null)).toBe(120);
    expect(wooLinePrice({ price: "" }, null)).toBeNull();
  });
});

const T_ORDER = new Date("2026-11-20T10:00:00Z");
function convDb(o: { botAt?: Date | null; contacts?: any[]; convs?: any[] } = {}) {
  const calls: any[] = [];
  const msgs = o.botAt ? [{ conversationId: "c-wa", createdAt: o.botAt }] : [];
  return {
    calls,
    contact: { findMany: async (a: any) => { calls.push(["contact", a.where]); return o.contacts ?? [{ channel: "WHATSAPP", externalId: "972501234567", personId: null }]; } },
    conversation: { findMany: async (a: any) => { calls.push(["conversation", a.where]); return o.convs ?? [{ id: "c-wa", channel: "WHATSAPP" }]; } },
    message: {
      findFirst: async (a: any) => {
        calls.push(["message", a.where]);
        const w = a.where;
        return msgs.find((m) => w.conversationId.in.includes(m.conversationId) && m.createdAt >= w.createdAt.gte && m.createdAt <= w.createdAt.lte && w.senderName === "AI Bot" && w.direction === "OUTBOUND") ?? null;
      },
    },
  };
}

describe("★ purchase attribution", () => {
  const wooOrder = (meta: Record<string, string> = {}, extra: any = {}) => ({
    id: 5512, status: "processing", total: "249.00", currency: "ils", date_created_gmt: "2026-11-20T10:00:00", date_paid_gmt: null,
    billing: { phone: "050-123-4567", email: "Dana@Example.com" },
    meta_data: Object.entries(meta).map(([key, value]) => ({ id: 1, key, value })),
    ...extra,
  });
  it("Woo order attribution meta: the token from the session entry, utm from its own field", () => {
    const s = wooOrderSignals(wooOrder({ _wc_order_attribution_session_entry: `https://smoovee.co.il/product/x/?${Q}`, _wc_order_attribution_utm_source: "gotcha", _wc_order_attribution_source_type: "utm" }))!;
    expect(s).toMatchObject({ orderId: "5512", total: 249, currency: "ILS", token: "AbC123xyZ9", utmSource: "gotcha", phone: "050-123-4567" });
    expect(s.at.toISOString()).toBe("2026-11-20T10:00:00.000Z");
  });
  it("Shopify landing_site / referring_site", () => {
    const s = shopifyOrderSignals({ id: 77, total_price: "120.00", currency: "ILS", created_at: "2026-11-20T12:00:00+02:00", landing_site: "/collections/all", referring_site: `https://alea.co.il/p?${Q}`, phone: null, customer: { phone: "+972501234567", email: null } })!;
    expect(s).toMatchObject({ orderId: "77", total: 120, token: "AbC123xyZ9", utmSource: "gotcha", phone: "+972501234567" });
  });
  it("phone forms: E.164, WhatsApp digits, the local form", () => {
    expect(phoneForms("050-123-4567")).toEqual(["+972501234567", "972501234567", "0501234567"]);
    expect(phoneForms("not a phone")).toEqual([]);
  });
  it("★ contact: the AI wrote within the 7 days before the order; one minute outside does not count", async () => {
    const SEVEN_DAYS = 7 * 24 * 3600_000;
    expect(ATTRIBUTION_WINDOW_MS).toBe(SEVEN_DAYS);
    const inside = convDb({ botAt: new Date(T_ORDER.getTime() - SEVEN_DAYS) });
    expect(await contactConversation("t1", { phone: "0501234567", email: null }, T_ORDER, inside)).toEqual({ conversationId: "c-wa", channel: "WHATSAPP" });
    const outside = convDb({ botAt: new Date(T_ORDER.getTime() - SEVEN_DAYS - 60_000) });
    expect(await contactConversation("t1", { phone: "0501234567", email: null }, T_ORDER, outside)).toBeNull();
    const after = convDb({ botAt: new Date(T_ORDER.getTime() + 60_000) });
    expect(await contactConversation("t1", { phone: "0501234567", email: null }, T_ORDER, after)).toBeNull();
    for (const [, w] of inside.calls) expect(w.tenantId).toBe("t1");
  });
  it("no phone and no email: nothing is looked up", async () => {
    const d = convDb({ botAt: T_ORDER });
    expect(await contactConversation("t1", { phone: null, email: "not-an-email" }, T_ORDER, d)).toBeNull();
    expect(d.calls).toEqual([]);
  });
  it("★ token first, then utm, then contact; each order once", async () => {
    const s = memoryStore();
    setCommerceStoreForTests(s);
    const tok = await s.linkToken("t1", "c-link", "WHATSAPP");
    const d = convDb({ botAt: new Date(T_ORDER.getTime() - 3600_000) });
    const base = { total: 100, currency: "ILS", at: T_ORDER, phone: "0501234567", email: null };
    expect(await attributeOrder("t1", "woocommerce", { ...base, orderId: "1", token: tok, utmSource: "gotcha" }, d)).toEqual({ outcome: "recorded", matchedBy: "token" });
    expect(await attributeOrder("t1", "woocommerce", { ...base, orderId: "1", token: tok, utmSource: "gotcha" }, d)).toEqual({ outcome: "duplicate" });
    expect(await attributeOrder("t1", "woocommerce", { ...base, orderId: "2", token: null, utmSource: "gotcha" }, d)).toEqual({ outcome: "recorded", matchedBy: "utm" });
    expect(await attributeOrder("t1", "woocommerce", { ...base, orderId: "3", token: null, utmSource: null }, d)).toEqual({ outcome: "recorded", matchedBy: "contact" });
    expect(await attributeOrder("t1", "shopify", { ...base, orderId: "1", token: null, utmSource: null }, d)).toEqual({ outcome: "recorded", matchedBy: "contact" });
    expect(s.rows_.filter((r) => r.kind === "order_attributed").map((r) => [r.storePlatform, r.orderId, r.matchedBy, r.conversationId])).toEqual([
      ["woocommerce", "1", "token", "c-link"], ["woocommerce", "2", "utm", "c-wa"], ["woocommerce", "3", "contact", "c-wa"], ["shopify", "1", "contact", "c-wa"],
    ]);
  });
  it("another tenant's token is not ours; no contact either: not attributed", async () => {
    const s = memoryStore();
    setCommerceStoreForTests(s);
    const tok = await s.linkToken("t2", "c-other", "WHATSAPP");
    const d = convDb({ botAt: null });
    expect(await attributeOrder("t1", "woocommerce", { orderId: "9", total: 1, currency: "ILS", at: T_ORDER, phone: "0501234567", email: null, token: tok, utmSource: null }, d)).toEqual({ outcome: "not_attributed" });
    expect(s.rows_).toEqual([]);
  });
  it("Woo: only placed statuses; without a durable store nothing runs", async () => {
    setCommerceStoreForTests(memoryStore());
    const d = convDb({ botAt: new Date(T_ORDER.getTime() - 3600_000) });
    expect(await attributeWooOrder("t1", wooOrder({}, { status: "pending" }), d)).toBe("skipped");
    expect(await attributeWooOrder("t1", wooOrder({}, { status: "cancelled" }), d)).toBe("skipped");
    expect(await attributeWooOrder("t1", wooOrder(), d)).toBe("recorded");
    setCommerceStoreForTests(unstoredCommerceStore);
    const d2 = convDb({ botAt: T_ORDER });
    expect(await attributeWooOrder("t1", wooOrder({}, { id: 6000 }), d2)).toBe("skipped");
    expect(d2.calls).toEqual([]);
  });
});

describe("★ the report", () => {
  const row = (o: Partial<CommerceRow>): CommerceRow => ({ kind: "add_to_cart", at: new Date("2026-11-20T10:00:00Z"), source: "widget_card", storePlatform: "woocommerce", quantity: 1, unitPrice: null, lineValue: null, currency: null, orderTotal: null, matchedBy: null, failCode: null, ...o });
  it("range checks", () => {
    expect(parseReportRange({ from: "2026-11-01", to: "2026-11-24" })).toEqual({ from: "2026-11-01", to: "2026-11-24", tz: "Asia/Jerusalem" });
    expect(parseReportRange({ from: "2026-11-24", to: "2026-11-01" })).toHaveProperty("error");
    expect(parseReportRange({ from: "2026-11-01", to: "2026-11-02", tz: "Mars/Base" })).toHaveProperty("error");
    expect(parseReportRange({ from: "2024-01-01", to: "2026-11-02" })).toHaveProperty("error");
  });
  it("days are the tenant's: 23:30 UTC on the 23rd is the 24th in Israel", () => {
    expect(dayOf(new Date("2026-11-23T23:30:00Z"), "Asia/Jerusalem")).toBe("2026-11-24");
  });
  it("★ counts and values per currency, by day and by source, failures apart, outside the range left out", () => {
    const rows = [
      row({ lineValue: 179.8, currency: "ILS", storePlatform: "shopify" }),
      row({ lineValue: 50, currency: "ILS" }),
      row({ lineValue: 20, currency: "USD", at: new Date("2026-11-21T10:00:00Z") }),
      row({ lineValue: null, currency: null }),
      row({ kind: "add_to_cart_failed", failCode: "out_of_stock" }),
      row({ kind: "add_to_cart_failed", failCode: "storefront", storePlatform: "shopify" }),
      row({ kind: "order_attributed", orderTotal: 249, currency: "ILS", matchedBy: "token", source: null }),
      row({ kind: "order_attributed", orderTotal: 100, currency: "ILS", matchedBy: "contact", source: null }),
      row({ lineValue: 999, currency: "ILS", at: new Date("2026-11-25T10:00:00Z") }),
    ];
    const r = buildReport(rows, { from: "2026-11-20", to: "2026-11-24", tz: "Asia/Jerusalem" }, true);
    expect(r.totals.addToCart).toEqual({ count: 4, value: { ILS: 229.8, USD: 20 }, noPrice: 1 });
    expect(r.totals.addToCartFailed).toEqual({ count: 2, byCode: { out_of_stock: 1, storefront: 1 } });
    expect(r.totals.attributedOrders).toEqual({ count: 2, value: { ILS: 349 }, noPrice: 0 });
    expect(r.byDay.map((d) => [d.day, d.addToCart.count, d.addToCartFailed, d.attributedOrders.count])).toEqual([["2026-11-20", 3, 2, 2], ["2026-11-21", 1, 0, 0]]);
    expect(r.addToCartBySource.find((s) => s.source === "widget_card:woocommerce")).toMatchObject({ label: "added to cart from the widget (link opened)", count: 3 });
    expect(r.attributedOrdersBy.map((o) => [o.matchedBy, o.count])).toEqual([["token", 1], ["contact", 1]]);
    expect(SOURCE_LABELS["widget_card:woocommerce"]).toBe("added to cart from the widget (link opened)");
    expect(JSON.stringify(r)).not.toMatch(/@|\+972|05\d{8}/);
  });
});
