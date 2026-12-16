/**
 * Order verification by code (2026-12-04): the guard and the delivery.
 *  - an IG/Messenger sender id is no phone;
 *  - an order-scoped grant opens that order only, in its own conversation only;
 *  - the code goes only to the destination STORED on the order (never one typed in chat);
 *  - a missing order sends nothing; a real one nothing can reach is a quiet hand-over.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const P = vi.hoisted(() => ({
  conv: null as any,
  contact: null as any,
  grants: [] as any[],
  numbers: [] as any[],
  templates: [] as any[],
  armed: [] as any[],
  marked: [] as string[],
}));
vi.mock("@chatcenter/shared", async (orig) => ({
  ...((await orig()) as any),
  prisma: {
    conversation: { findFirst: vi.fn(async () => P.conv) },
    contact: { findFirst: vi.fn(async () => P.contact) },
    customerVerification: { findMany: vi.fn(async (a: any) => P.grants.filter((g) => g.conversationId === a.where.conversationId)) },
    tenant: { findUnique: vi.fn(async () => ({ name: "Demo Store", defaultLocale: "he" })) },
    channelAccount: { findFirst: vi.fn(async () => P.numbers[0] ?? null) },
    messageTemplate: { findMany: vi.fn(async () => P.templates) },
  },
  armOrderVerification: vi.fn(async (a: any) => { P.armed.push(a); return "654321"; }),
  tenantDisplayName: vi.fn(async () => "Demo Store"),
  markOrderVerificationUndeliverable: vi.fn(async (_t: string, id: string) => { P.marked.push(id); }),
}));
vi.mock("../services/connectors/integration-framework", () => ({ executeAdapterTool: vi.fn() }));

import { withoutBlankSelectors, SHOPIFY_ORDERS_BY_CUSTOMER } from "../services/connectors/customer-access-guard";
import { resolveRequesterIdentity, checkResultAllowed, deriveSelfSelector, withOwnOrderSelectors, orderGrantScope } from "../services/connectors/customer-access-guard";
import { deliverOrderCode, storedDestinations, type OrderVerifyDeps } from "../services/order-verification.service";

beforeEach(() => {
  P.conv = null; P.contact = null; P.grants = []; P.numbers = []; P.templates = []; P.armed = []; P.marked = [];
});

describe("an Instagram or Messenger sender id is no phone", () => {
  it("★ IG: a 16-digit IGSID adds no phone, and no self selector is derived from it", async () => {
    P.conv = { customerExternalId: "1784012345678901", channel: "INSTAGRAM" };
    const id = (await resolveRequesterIdentity("t1", "c1"))!;
    expect(id.phoneSuffixes.size).toBe(0);
    expect(deriveSelfSelector(id)).toBeNull();
    expect(withOwnOrderSelectors(id, {})).toEqual({});
  });
  it("Messenger: the PSID is no phone either", async () => {
    P.conv = { customerExternalId: "5512345678901234", channel: "MESSENGER" };
    expect((await resolveRequesterIdentity("t1", "c1"))!.phoneSuffixes.size).toBe(0);
  });
  it("WhatsApp: the sender is the proven phone, as before", async () => {
    P.conv = { customerExternalId: "972541112222", channel: "WHATSAPP" };
    const id = (await resolveRequesterIdentity("t1", "c1"))!;
    expect([...id.phoneSuffixes]).toEqual(["541112222"]);
    expect(deriveSelfSelector(id)).toEqual({ phone: "+972541112222" });
  });
});

describe("★ an order-scoped grant opens that order only", () => {
  const woo = (id: number, phone: string) => ({ id, number: String(id), status: "processing", billing: { phone, email: "same@x.co" } });
  beforeEach(() => {
    P.conv = { customerExternalId: "visitor_1", channel: "WEBCHAT" };
    P.grants = [{ conversationId: "c1", scope: orderGrantScope("woocommerce", "12345"), targetPhone: "0541112222", targetEmail: "same@x.co", targetCustomerId: null }];
  });
  it("★ order A opens; order B with the SAME phone and email does not", async () => {
    const id = (await resolveRequesterIdentity("t1", "c1"))!;
    expect(checkResultAllowed(id, "get_order", woo(12345, "0541112222"), "woocommerce").allowed).toBe(true);
    expect(checkResultAllowed(id, "get_order", woo(12346, "0541112222"), "woocommerce").allowed).toBe(false);
    // The grant added no phone or email to the identity.
    expect(id.phoneSuffixes.size).toBe(0);
    expect(id.emails.size).toBe(0);
  });
  it("★ a list keeps only the granted order", async () => {
    const id = (await resolveRequesterIdentity("t1", "c1"))!;
    const r: any = checkResultAllowed(id, "list_customer_orders", [woo(12345, "0541112222"), woo(12346, "0541112222")], "woocommerce");
    expect(r.result.map((o: any) => o.id)).toEqual([12345]);
  });
  it("★ another conversation's grant does not apply here", async () => {
    const id = (await resolveRequesterIdentity("t1", "c2"))!;
    expect(checkResultAllowed(id, "get_order", woo(12345, "0541112222"), "woocommerce").allowed).toBe(false);
  });
  it("Shopify: \"#1001\" granted opens the order whose name is #1001, not #1002", async () => {
    P.grants = [{ conversationId: "c1", scope: orderGrantScope("shopify", "#1001") }];
    const id = (await resolveRequesterIdentity("t1", "c1"))!;
    const o = (name: string, n: number) => ({ id: 900000 + n, name, order_number: n, email: "x@y.co", financial_status: "paid" });
    expect(checkResultAllowed(id, "get_order", o("#1001", 1001), "shopify").allowed).toBe(true);
    expect(checkResultAllowed(id, "get_order", o("#1002", 1002), "shopify").allowed).toBe(false);
  });
});

describe("delivery: only the destination stored on the order", () => {
  const deps = (order: any): OrderVerifyDeps & { calls: any } => {
    const calls = { wa: [] as any[], mail: [] as any[], quiet: [] as any[] };
    return {
      calls,
      readOrder: vi.fn(async () => order),
      sendWhatsapp: vi.fn(async (a) => { calls.wa.push(a); return true; }),
      sendEmail: vi.fn(async (a) => { calls.mail.push(a); return true; }),
      quietHandover: vi.fn(async (a) => { calls.quiet.push(a); }),
      later: (fn) => { void fn(); },
    };
  };
  const base = { tenantId: "t1", conversationId: "c1", challengeId: "cv1", provider: "woocommerce" as const, ref: "12345", locale: "he" as const };

  it("★ WhatsApp to the order's stored phone (the approved template), never anything typed in the chat", async () => {
    P.numbers = [{ id: "wa1" }];
    P.templates = [{ channelAccountId: "wa1", status: "APPROVED", name: "gotcha_order_code", language: "he" }];
    const d = deps({ id: 12345, billing: { phone: "054-111-2222", email: "owner@x.co" } });
    expect(await deliverOrderCode(base, d)).toBe("sent_whatsapp");
    expect(d.calls.wa).toHaveLength(1);
    expect(d.calls.wa[0]).toMatchObject({ phone: "972541112222", channelAccountId: "wa1", code: "654321", language: "he" });
    expect(d.calls.mail).toHaveLength(0);
  });
  it("no approved template: the order's email, in the store's name; the body has the code, the subject the store", async () => {
    P.numbers = [{ id: "wa1" }];
    P.templates = [{ channelAccountId: "wa1", status: "PENDING_APPROVAL" }];
    const d = deps({ id: 12345, billing: { phone: "0541112222", email: "Owner@X.co" } });
    expect(await deliverOrderCode(base, d)).toBe("sent_email");
    expect(d.calls.wa).toHaveLength(0);
    expect(d.calls.mail[0]).toMatchObject({ to: "owner@x.co", fromName: "Demo Store", subject: "קוד האימות שלך מ-Demo Store" });
    expect(d.calls.mail[0].body).toContain("654321");
  });
  it("★ a missing order: nothing is armed, nothing is sent, nobody is told", async () => {
    const d = deps(null);
    expect(await deliverOrderCode(base, d)).toBe("not_found");
    expect(P.armed).toHaveLength(0);
    expect(d.calls.wa.length + d.calls.mail.length + d.calls.quiet.length).toBe(0);
  });
  it("★ a real order with no phone and no email: the quiet hand-over, the challenge marked", async () => {
    const d = deps({ id: 12345, billing: {} });
    expect(await deliverOrderCode(base, d)).toBe("undeliverable");
    expect(d.calls.quiet).toEqual([{ tenantId: "t1", conversationId: "c1", challengeId: "cv1", why: "undeliverable" }]);
    expect(P.marked).toEqual(["cv1"]);
  });
  it("the store could not be read: the quiet hand-over, nothing sent", async () => {
    const d = deps("error");
    expect(await deliverOrderCode(base, d)).toBe("store_unreadable");
    expect(d.calls.quiet[0].why).toBe("store_unreadable");
  });
  it("stored destinations: Woo billing/shipping, Shopify addresses and customer", () => {
    expect(storedDestinations("woocommerce", { billing: { phone: "", email: "" }, shipping: { phone: "0541112222" } })).toEqual({ phone: "0541112222", email: null });
    expect(storedDestinations("shopify", { shipping_address: { phone: null }, billing_address: { phone: "+972541112222" }, customer: { email: "c@d.co" } })).toEqual({ phone: "+972541112222", email: "c@d.co" });
  });
});


describe("★ withoutBlankSelectors (2026-12-16)", () => {
  it("trims, drops blank phone/email/customer_id, keeps the rest", () => {
    expect(withoutBlankSelectors({ phone: " +972501234567 ", email: "", customer_id: "  ", order_number: "2792" }))
      .toEqual({ phone: "+972501234567", order_number: "2792" });
    expect(withoutBlankSelectors({ email: "A@b.co" })).toEqual({ email: "A@b.co" });
  });
  it("Shopify's by-customer order lookups get the sender's own when none is left", () => {
    expect([...SHOPIFY_ORDERS_BY_CUSTOMER].sort()).toEqual(["find_delayed_order", "find_latest_order", "get_customer_orders"]);
  });
});
