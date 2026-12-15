/**
 * An order opened by its number AND the phone or email used on it (2026-12-15, Omer's decision on Support's item 2):
 * verification off, a channel that proves no identity. Parsed and checked in code; one retry, then locked; every
 * attempt audited; a match opens that order for reading only, without its personal details.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const prismaMock = vi.hoisted(() => ({
  conversation: { findFirst: vi.fn() },
  contact: { findFirst: vi.fn(async () => null) },
  aIAgent: { findFirst: vi.fn() },
  customerVerification: { findMany: vi.fn(async (): Promise<any[]> => []), count: vi.fn(async () => 0), create: vi.fn(async () => ({})), findFirst: vi.fn(async () => null) },
  auditLog: { create: vi.fn(async () => ({})) },
}));
vi.mock("@chatcenter/shared", () => ({
  prisma: prismaMock,
  autoLinkByShopifyCustomer: vi.fn(async () => ({ outcome: "no_match" })),
  autoLinkByIdentifier: vi.fn(async () => ({ outcome: "no_match" })),
}));
vi.mock("../services/order-verification.service", () => ({ liveReadOrder: vi.fn() }));

import { pairIn, phoneIn, pairMatches, checkOrderPair, PAIR_MAX_FAILS, type PairDeps } from "../services/order-pair-check.service";
import { orderPairGate, pairNote, pairFlow, orderForModel, PAIR_ORDER_TOOL, type PairGateDeps } from "../services/reply-engine/v3/order-pair-gate";
import { orderRefIn } from "../services/reply-engine/v3/order-verify-gate";
import { resolveRequesterIdentity, redactPairOrder, pairOnlyRefusal, wooOrderOwned, checkResultAllowed, type RequesterIdentity } from "../services/connectors/customer-access-guard";

const WOO = { id: 5001, number: "5001", status: "processing", total: "120.00", billing: { first_name: "Dana", phone: "052-999-9999", email: "Dana@Example.com", address_1: "Herzl 1", city: "Tel Aviv" }, shipping: { address_1: "Herzl 1", phone: "" }, line_items: [{ name: "Mug", quantity: 2 }], customer_ip_address: "1.2.3.4", meta_data: [{ key: "x", value: "y" }] };

describe("the pair in the customer's words", () => {
  it.each([
    ["הזמנה 5001 טלפון 052-999-9999", { ref: "5001", phone: "052-999-9999", email: null }],
    ["5001 0529999999", { ref: "5001", phone: "0529999999", email: null }],
    ["order #1001, dana@example.com", { ref: "1001", phone: null, email: "dana@example.com" }],
    ["טלפון:0529999999 מספר הזמנה 105012", { ref: "105012", phone: "0529999999", email: null }],
    ["+972 52 999 9999 order 77001", { ref: "77001", phone: "+972 52 999 9999", email: null }],
    ["0529999999", { ref: null, phone: "0529999999", email: null }],
    ["המספר הזמנה 5001", { ref: "5001", phone: null, email: null }],
    ["5001", { ref: "5001", phone: null, email: null }],
    ["order no. 5001 dana@example.com", { ref: "5001", phone: null, email: "dana@example.com" }],
    ["ההזמנה עלתה 350 ש\"ח", { ref: null, phone: null, email: null }],
    ["5001 5002", { ref: null, phone: null, email: null }],
    ["יש לכם את דגם 4410 במידה אחרת בבקשה", { ref: null, phone: null, email: null }],
  ])("%s", (text, want) => expect(pairIn(text, orderRefIn)).toEqual(want));
  it("an order number beside a phone stays the order number", () => {
    expect(phoneIn("12345 050 123 4567")).toBe("050 123 4567");
  });
});

describe("matching against the order as the store keeps it", () => {
  it("phone by its digits, email lowercased; anything else no", () => {
    expect(pairMatches("woocommerce", WOO, { phone: "+972529999999" })).toBe(true);
    expect(pairMatches("woocommerce", WOO, { email: " DANA@example.com " })).toBe(true);
    expect(pairMatches("woocommerce", WOO, { phone: "0521111111" })).toBe(false);
    expect(pairMatches("woocommerce", WOO, { email: "dana@other.com" })).toBe(false);
    expect(pairMatches("shopify", { email: "a@b.co", customer: { phone: "+972501112222" } }, { phone: "050-111-2222" })).toBe(true);
  });
});

function deps(over: Partial<PairDeps> = {}) {
  const rows: any[] = [];
  const audits: any[] = [];
  const d: PairDeps = {
    readOrder: vi.fn(async () => WOO),
    failures: vi.fn(async () => rows.filter((r) => !r.matched).length),
    record: vi.fn(async (r) => { rows.push(r); }),
    audit: vi.fn(async (a) => { audits.push(a); }),
    granted: vi.fn(async () => false),
    ...over,
  };
  return { d, rows, audits };
}
const A = { tenantId: "t1", conversationId: "c1", provider: "woocommerce" as const, ref: "5001" };

describe("★ checkOrderPair", () => {
  it("a match is a grant on that order's scope, audited without the phone", async () => {
    const { d, rows, audits } = deps();
    expect(await checkOrderPair({ ...A, phone: "0529999999" }, d)).toBe("matched");
    expect(rows).toEqual([expect.objectContaining({ scope: "order:woocommerce:5001", matched: true })]);
    expect(audits).toEqual([expect.objectContaining({ outcome: "matched", given: "phone", attempt: 1 })]);
    expect(JSON.stringify(audits)).not.toContain("0529999999");
  });
  it("wrong, then one retry wrong: mismatch, then locked; a third is locked before the store is read", async () => {
    const { d, rows, audits } = deps();
    expect(await checkOrderPair({ ...A, phone: "0521111111" }, d)).toBe("mismatch");
    expect(await checkOrderPair({ ...A, email: "x@y.com" }, d)).toBe("locked");
    expect(rows.map((r) => r.scope)).toEqual(["pair:order:woocommerce:5001", "pair:order:woocommerce:5001"]);
    (d.readOrder as any).mockClear();
    expect(await checkOrderPair({ ...A, phone: "0529999999" }, d)).toBe("locked");
    expect(d.readOrder).not.toHaveBeenCalled();
    expect(audits.map((a) => a.outcome)).toEqual(["mismatch", "mismatch", "locked"]);
    expect(PAIR_MAX_FAILS).toBe(2);
  });
  it("an order that does not exist reads exactly as a wrong pair", async () => {
    const { d, rows } = deps({ readOrder: vi.fn(async () => null) });
    expect(await checkOrderPair({ ...A, phone: "0529999999" }, d)).toBe("mismatch");
    expect(rows[0].matched).toBe(false);
  });
  it("a store that cannot be read costs no attempt", async () => {
    const { d, rows } = deps({ readOrder: vi.fn(async () => "error" as const) });
    expect(await checkOrderPair({ ...A, phone: "0529999999" }, d)).toBe("store_error");
    expect(rows).toEqual([]);
  });
  it("the right pair after one wrong one opens it", async () => {
    const { d } = deps();
    await checkOrderPair({ ...A, phone: "0521111111" }, d);
    expect(await checkOrderPair({ ...A, phone: "0529999999" }, d)).toBe("matched");
  });
});

function gdeps(over: Partial<PairGateDeps> = {}): PairGateDeps {
  return { check: vi.fn(async () => "matched" as const), granted: vi.fn(async () => false), open: vi.fn(async () => []), ...over };
}
const G = { tenantId: "t1", conversationId: "c1", channel: "WEBCHAT", enabled: false, storePlatform: "woocommerce" as const, earlierInbound: [] as string[], lastOut: "" };

describe("★ the gate before the model", () => {
  it("verification ON never reaches it; WhatsApp and email prove identity; no store, nothing", async () => {
    const d = gdeps();
    expect(await orderPairGate({ ...G, enabled: true, incoming: "הזמנה 5001 0529999999" }, d)).toEqual({ kind: "none", why: "verification_on" });
    expect(await orderPairGate({ ...G, channel: "WHATSAPP", incoming: "הזמנה 5001 0529999999" }, d)).toEqual({ kind: "none", why: "channel_proves_identity" });
    expect(await orderPairGate({ ...G, storePlatform: null, incoming: "הזמנה 5001 0529999999" }, d)).toEqual({ kind: "none", why: "no_store" });
    expect(d.check).not.toHaveBeenCalled();
  });
  it("both in one message: checked", async () => {
    const d = gdeps();
    expect(await orderPairGate({ ...G, incoming: "איפה ההזמנה 5001? הטלפון 0529999999" }, d)).toMatchObject({ kind: "matched", ref: "5001", scope: "order:woocommerce:5001" });
    expect(d.check).toHaveBeenCalledWith(expect.objectContaining({ ref: "5001", phone: "0529999999", email: null }));
  });
  it("★ a match hands the model the order it read, every personal detail out (live test 2026-12-15)", async () => {
    const order = { id: 5001, number: "5001", status: "processing", total: "180.00", currency: "ILS", payment_method_title: "Credit card",
      billing: { first_name: "Dana", phone: "0529999999", email: "dana@example.com", address_1: "Herzl 1" }, shipping: { city: "Haifa" },
      shipping_lines: [{ method_title: "Courier" }], line_items: [{ name: "Hoodie", quantity: 2 }], customer_note: "leave at door", customer_ip_address: "1.2.3.4" };
    const d = gdeps({ check: vi.fn(async (a: any) => { a.onMatched?.(order); return "matched" as const; }) });
    const g: any = await orderPairGate({ ...G, incoming: "הזמנה 5001 0529999999" }, d);
    expect(g.kind).toBe("matched");
    for (const gone of ["Dana", "0529999999", "dana@example.com", "Herzl", "Haifa", "leave at door", "1.2.3.4"]) expect(g.order).not.toContain(gone);
    for (const kept of ["processing", "180.00", "Courier", "Hoodie", "Credit card"]) expect(g.order).toContain(kept);
    const note = pairNote(g)!;
    expect(note).toContain("Do not look it up again");
    expect(note).toContain("PO1");
    expect(note).not.toContain("0529999999");
    expect(orderForModel({ big: "x".repeat(9000) }).length).toBeLessThan(4100);
  });
  it("the order tools the model loses during the pair; product tools stay", () => {
    for (const t of ["woocommerce.get_order", "woocommerce.list_orders", "shopify.search_orders", "woocommerce.get_shipment_tracking", "shopify.get_fulfillment", "baldar.track_shipment"]) expect(PAIR_ORDER_TOOL.test(t)).toBe(true);
    for (const t of ["woocommerce.search_products", "woocommerce.get_product", "search_knowledge", "continue_on_whatsapp"]) expect(PAIR_ORDER_TOOL.test(t)).toBe(false);
  });
  it("the number first, the phone in the next message: checked together", async () => {
    const d = gdeps({ check: vi.fn(async () => "mismatch" as const) });
    const g = await orderPairGate({ ...G, earlierInbound: ["איפה ההזמנה שלי? מספר 5001"], lastOut: "מה מספר הטלפון שאיתו בוצעה ההזמנה?", incoming: "0521111111" }, d);
    expect(g).toMatchObject({ kind: "mismatch", ref: "5001" });
  });
  it("the number alone: the model asks for the phone or email (no check, no hand-over)", async () => {
    const d = gdeps();
    const g = await orderPairGate({ ...G, incoming: "מה הסטטוס של הזמנה 5001?" }, d);
    expect(g).toEqual({ kind: "ask_contact", ref: "5001" });
    expect(pairFlow(g)).toBe(true);
    expect(pairNote(g)).toContain("phone number or email the order was placed with");
    expect(d.check).not.toHaveBeenCalled();
  });
  it("a number with no order talk is not an order number", async () => {
    expect(await orderPairGate({ ...G, incoming: "יש לכם מידה 38? 0529999999" }, gdeps())).toEqual({ kind: "none", why: "no_order_talk" });
  });
  it("an order already open in this chat is not checked again", async () => {
    const d = gdeps({ granted: vi.fn(async () => true) });
    expect(await orderPairGate({ ...G, incoming: "הזמנה 5001 0529999999" }, d)).toEqual({ kind: "none", why: "granted" });
  });
  it("the notes never say which detail was wrong; locked says no order was found and asks nothing", () => {
    const m = pairNote({ kind: "mismatch", ref: "5001", scope: "s" })!;
    expect(m).toContain("Do not say which detail did not match");
    expect(m).toContain("Do not hand over unless the customer asks for a person");
    const l = pairNote({ kind: "locked", ref: "5001", scope: "s" })!;
    expect(l).toContain("no order was found with these details");
    expect(l).toContain("do not ask for them again");
    expect(pairNote({ kind: "matched", ref: "5001", scope: "s" })).toContain("Never write its address");
  });
});

const ident = (over: Partial<RequesterIdentity> = {}): RequesterIdentity => ({
  phoneSuffixes: new Set(), emails: new Set(), customerIds: new Set(), conversationId: "c1", channelSenderId: "web-1",
  senderIsPhone: false, grantedOrders: new Set(["woocommerce:5001"]), pairOrders: new Set(["woocommerce:5001"]), channel: "WEBCHAT", ...over,
});

describe("★ the guard: an order opened by a pair is read, without its personal details", () => {
  it("a pair grant is marked as one", async () => {
    prismaMock.conversation.findFirst.mockResolvedValue({ customerExternalId: "web-1", channel: "WEBCHAT" });
    prismaMock.customerVerification.findMany.mockResolvedValue([
      { scope: "order:woocommerce:5001", method: "order_pair" },
      { scope: "order:woocommerce:7002", method: "otp_order_email" },
    ]);
    const id = (await resolveRequesterIdentity("t1", "c1"))!;
    expect([...id.grantedOrders!]).toEqual(["woocommerce:5001", "woocommerce:7002"]);
    expect([...id.pairOrders!]).toEqual(["woocommerce:5001"]);
    expect(id.channel).toBe("WEBCHAT");
  });
  it("its result reaches the model with status, total and items, and no address, name, phone, email, IP or meta", () => {
    const post = checkResultAllowed(ident(), "get_order", WOO, "woocommerce");
    expect(post.allowed).toBe(true);
    const out: any = redactPairOrder(ident(), (post as any).result, "woocommerce");
    expect(out).toMatchObject({ id: 5001, status: "processing", total: "120.00", line_items: [{ name: "Mug", quantity: 2 }] });
    const s = JSON.stringify(out);
    for (const x of ["Herzl", "Tel Aviv", "Dana", "999", "example.com", "1.2.3.4", "meta_data"]) expect(s).not.toContain(x);
  });
  it("an order a code opened, or the customer's own, is not stripped", () => {
    const otp = ident({ pairOrders: new Set() });
    expect(redactPairOrder(otp, WOO, "woocommerce")).toBe(WOO);
    const own = ident({ emails: new Set(["dana@example.com"]) });
    expect(redactPairOrder(own, WOO, "woocommerce")).toBe(WOO);
  });
  it("reading only: a change, a note or a customer record is refused; status, refunds and tracking are not", () => {
    expect(pairOnlyRefusal(ident(), "woocommerce", "cancel_order")).toMatch(/^order_read_only:/);
    expect(pairOnlyRefusal(ident(), "woocommerce", "update_shipping_address")).toMatch(/^order_read_only:/);
    expect(pairOnlyRefusal(ident(), "woocommerce", "list_order_notes")).toMatch(/^order_read_only:/);
    expect(pairOnlyRefusal(ident(), "shopify", "send_invoice")).toMatch(/^order_read_only:/);
    for (const t of ["get_order", "list_refunds", "get_shipment_tracking"]) expect(pairOnlyRefusal(ident(), "woocommerce", t)).toBeNull();
    expect(pairOnlyRefusal(ident({ emails: new Set(["a@b.co"]) }), "woocommerce", "cancel_order")).toBeNull();
  });
  it("a pair grant never makes a write the requester's", () => {
    expect(wooOrderOwned(ident(), WOO)).toBe(false);
    expect(wooOrderOwned(ident({ pairOrders: new Set() }), WOO)).toBe(true);
  });
});
