/**
 * Orders on channels that cannot prove who the customer is (2026-12-15, Support's audit, item 2).
 *
 * - WhatsApp and EMAIL prove identity: an email conversation's sender address finds the customer's own orders.
 * - Website chat and Instagram: "my orders" with nothing proving the customer is refused BEFORE the store is
 *   asked, and the model is told what it may ask for: the order number when order verification is on, nothing
 *   when it is off. A typed phone or email is never proof, so the model must never ask for one
 *   (phone_email_or_customer_id_required: 37, 23 and 16 times on three stores).
 * - A phone number passed as an order number is refused.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const prismaMock = vi.hoisted(() => ({
  conversation: { findFirst: vi.fn() },
  contact: { findFirst: vi.fn() },
  aIAgent: { findFirst: vi.fn() },
  customerVerification: { findMany: vi.fn(async (): Promise<any[]> => []) },
  auditLog: { create: vi.fn(async () => ({})) },
  tenantIntegration: { findFirst: vi.fn(), findUnique: vi.fn(), update: vi.fn(async () => ({})) },
}));
vi.mock("@chatcenter/shared", () => ({
  readDurableSetting: async () => null,
  writeDurableSetting: async () => undefined,
  settingCacheKey: (t: string, k: string) => `tenant:${t}:${k}`,
  shopifyApiVersion: () => "2026-07",
  checkShopifyResponseVersion: () => ({ ok: true, served: "2026-07" }),
  metaGraphBaseUrl: (legacy?: string) => legacy || "https://graph.facebook.com/v24.0",
  stripeVersionHeader: () => ({ "Stripe-Version": "2026-02-25.clover" }),
  prisma: prismaMock,
  encryptCredentials: (v: unknown) => v,
  decryptCredentials: (v: unknown) => v,
  assertPublicUrl: vi.fn(async () => {}),
  autoLinkByShopifyCustomer: vi.fn(async () => ({ outcome: "no_match" })),
  autoLinkByIdentifier: vi.fn(async () => ({ outcome: "no_match" })),
}));

import { executeAdapterTool, __resetRateLimits } from "../services/connectors/integration-framework";
import { phoneShapedOrderRef, resolveRequesterIdentity, IDENTITY_PROVING_CHANNELS, PHONE_PROVING_CHANNELS } from "../services/connectors/customer-access-guard";
import { orderVerifyGate } from "../services/reply-engine/v3/order-verify-gate";
import "../services/connectors/woocommerce.adapter";

let calls: Array<{ url: string }> = [];
function store(body: unknown = []) {
  calls = [];
  (globalThis as any).fetch = vi.fn(async (url: string) => {
    calls.push({ url: String(url) });
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => body, text: async () => JSON.stringify(body) };
  });
}

function conversation(channel: string, externalId: string, verification: boolean) {
  // Only real Conversation fields, and only the selected ones (2026-12-15: a select of "aiAgentId", no such field,
  // passed here and threw on dev).
  const row: Record<string, unknown> = { customerExternalId: externalId, channel, assignedAiAgentId: "ag1" };
  prismaMock.conversation.findFirst.mockImplementation((async (a: any) => {
    if (!a?.select) return row;
    const unknown = Object.keys(a.select).filter((k) => !(k in row) && !["id", "tenantId", "status", "isTest"].includes(k));
    if (unknown.length) throw new Error(`Unknown field ${unknown.join(",")} for select statement on model Conversation`);
    return Object.fromEntries(Object.keys(a.select).map((k) => [k, row[k]]));
  }) as any);
  prismaMock.aIAgent.findFirst.mockResolvedValue({ interactiveMessages: { orderVerification: { enabled: verification } } });
}

beforeEach(() => {
  vi.clearAllMocks();
  __resetRateLimits();
  prismaMock.contact.findFirst.mockResolvedValue(null);
  prismaMock.customerVerification.findMany.mockResolvedValue([]);
  prismaMock.tenantIntegration.findFirst.mockResolvedValue({
    id: "ti1", status: "CONNECTED", credentials: { consumerKey: "ck", consumerSecret: "cs" },
    config: { storeUrl: "https://shop.example.com" }, integration: { slug: "woocommerce" },
  });
  store();
});

const run = (tool: string, args: Record<string, unknown>) =>
  executeAdapterTool({ tenantId: "t1", conversationId: "conv1", accessScope: "customer", toolFunctionName: `woocommerce.${tool}`, args });

describe("★ my orders on a channel that proves nothing", () => {
  it("★ verification off: refused before the store is asked; the ask is the order number AND the phone or email on it, no hand-over (Omer 2026-12-15)", async () => {
    conversation("WEBCHAT", "web-visitor-1", false);
    const r: any = await run("list_customer_orders", {});
    expect(r).toMatchObject({ ok: false, failure: "refused" });
    expect(r.reason).toMatch(/^no_customer_identity:/);
    expect(r.reason).toContain("Ask for both in one question: the order number, and the phone number or email the order was placed with");
    expect(r.reason).toContain("do not look the order up yourself");
    expect(r.reason).toContain("only if the customer asks for a person");
    expect(r.reason).not.toMatch(/hand the order question to the team/);
    expect(calls).toHaveLength(0);
  });

  it("★ verification off: another customer's order fetched by number is refused with the same ask, never 'a person'", async () => {
    conversation("WEBCHAT", "web-visitor-1", false);
    store({ id: 5001, number: "5001", status: "processing", billing: { phone: "0529999999", email: "other@x.com" } });
    const r: any = await run("get_order", { order_id: "5001" });
    expect(r).toMatchObject({ ok: false, failure: "refused" });
    expect(r.reason).toMatch(/^no_customer_identity:/);
    expect(JSON.stringify(r)).not.toContain("other@x.com");
  });

  it("verification on: the cross-customer refusal keeps its words", async () => {
    conversation("WEBCHAT", "web-visitor-1", true);
    store({ id: 5001, number: "5001", status: "processing", billing: { phone: "0529999999", email: "other@x.com" } });
    const r: any = await run("get_order", { order_id: "5001" });
    expect(r.reason).toMatch(/^access_denied_cross_customer/);
  });

  it("verification on: the order number is the one thing to ask for", async () => {
    conversation("INSTAGRAM", "17841400000000001", true);
    const r: any = await run("list_customer_orders", {});
    expect(r.reason).toContain("Ask only for the order number");
    expect(r.reason).toContain("Never ask for a phone number or an email address");
    expect(calls).toHaveLength(0);
  });

  it("an Instagram sender id is a long number and still no phone", async () => {
    conversation("INSTAGRAM", "972501234567", false);
    const r: any = await run("list_customer_orders", {});
    expect(r.reason).toMatch(/^no_customer_identity:/);
  });
});

describe("★ email proves identity", () => {
  it("is one of the proving channels; a phone it is not", () => {
    expect(IDENTITY_PROVING_CHANNELS.has("EMAIL")).toBe(true);
    expect(IDENTITY_PROVING_CHANNELS.has("WHATSAPP")).toBe(true);
    expect(IDENTITY_PROVING_CHANNELS.has("WEBCHAT")).toBe(false);
    expect(PHONE_PROVING_CHANNELS.has("EMAIL")).toBe(false);
  });

  it("the sender's address is the customer's own: their orders are searched by it", async () => {
    conversation("EMAIL", "Dana@Example.com", false);
    const id = await resolveRequesterIdentity("t1", "conv1");
    expect([...id!.emails]).toEqual(["dana@example.com"]);
    expect(id!.senderIsPhone).toBe(false);
    const r: any = await run("list_customer_orders", {});
    expect(r.reason ?? "").not.toMatch(/no_customer_identity/);
    expect(calls.some((c) => decodeURIComponent(c.url).includes("dana@example.com"))).toBe(true);
  });

  it("an email channel whose sender is not an address proves nothing", async () => {
    conversation("EMAIL", "not-an-address", false);
    const id = await resolveRequesterIdentity("t1", "conv1");
    expect(id!.emails.size).toBe(0);
  });

  it("the order code gate asks no code on email", async () => {
    const deps: any = { latest: vi.fn(), confirm: vi.fn(), start: vi.fn(), granted: vi.fn() };
    const g = await orderVerifyGate({ tenantId: "t1", conversationId: "c", channel: "EMAIL", enabled: true, storePlatform: "woocommerce", incoming: "הזמנה 12345", lastOut: "", locale: "he" }, deps);
    expect(g).toEqual({ kind: "none", why: "channel_proves_identity" });
    expect(deps.start).not.toHaveBeenCalled();
  });
});

describe("★ a phone number is never an order number", () => {
  it("phone shapes", () => {
    for (const v of ["0501234567", "050-123-4567", "+972501234567", "972501234567", "+1 (212) 555-1234", "00972501234567", "031234567"]) expect([v, phoneShapedOrderRef(v)]).toEqual([v, true]);
    for (const v of ["1001", "#1001", "111148", "5512345678901", "AB-1001", "", null, 12345]) expect([v, phoneShapedOrderRef(v)]).toEqual([v, false]);
  });

  it("refused before the store is asked, with what to ask for instead", async () => {
    conversation("WHATSAPP", "972541113421", false);
    const r: any = await run("get_order", { order_id: "0541113421" });
    expect(r).toMatchObject({ ok: false, failure: "refused" });
    expect(r.reason).toMatch(/^order_ref_is_phone:/);
    expect(calls).toHaveLength(0);
  });
});

describe("★ a blank selector is no selector (2026-12-16, AMITTA: 7 of 7 lookups refused on email:\"\")", () => {
  it("WhatsApp sender's phone + email \"\" + customer_id \"\": allowed, never judged as a foreign email", async () => {
    conversation("WHATSAPP", "972501234567", false);
    const r: any = await run("list_customer_orders", { phone: "+972501234567", email: "", customer_id: "" });
    expect(r.ok).toBe(true);
    // Only the call's own ok row; no security denial.
    expect(prismaMock.auditLog.create.mock.calls.map((c: any) => c[0].data.action)).toEqual(["adapter.ok.woocommerce.list_customer_orders"]);
    expect((prismaMock.auditLog.create.mock.calls[0] as any)[0].data.metadata.args).toEqual({ phone: "+972501234567" });
    expect(calls.length).toBeGreaterThan(0);
  });
  it("only blanks: the sender's own phone is filled in", async () => {
    // Another sender: the previous case's answer is cached for the same lookup.
    conversation("WHATSAPP", "972521112233", false);
    const r: any = await run("list_customer_orders", { email: "  ", customer_id: "" });
    expect(r.ok).toBe(true);
    expect(calls.some((c) => c.url.includes("search=521112233"))).toBe(true);
  });
  it("a real email that is not theirs is still refused", async () => {
    conversation("WHATSAPP", "972501234567", false);
    const r: any = await run("list_customer_orders", { phone: "+972501234567", email: "someone@else.example" });
    expect(r).toMatchObject({ ok: false, failure: "refused" });
    expect(calls).toHaveLength(0);
  });
});

describe("★ a parcel tracking number is never an order number (2026-12-16, AMITTA)", () => {
  it("RR123456789IL as the order: refused before the store, with a re-ask", async () => {
    conversation("WHATSAPP", "972531112233", false);
    const r: any = await run("get_order", { order_id: "RR123456789IL" });
    expect(r).toMatchObject({ ok: false, failure: "refused" });
    expect(r.reason).toMatch(/^order_ref_is_tracking: /);
    expect(calls).toHaveLength(0);
  });
});
