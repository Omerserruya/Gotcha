/**
 * The source chain for an invoice (2026-12-02, Teva Market, conversation of 27.11): the order's own invoice link, then
 * a connected invoice system, then a person; a document complaint is never a damaged item; a WooCommerce order's
 * payment meta never reaches the model.
 */
import { describe, it, expect, vi } from "vitest";
import { redactPrivateWooData, safeWooOrder, invoiceUrlOf } from "../services/connectors/woo-safe-output";
import { invoiceAsk, invoiceChain, invoiceToolsInOrder, invoiceNote } from "../services/reply-engine/v3/invoice";
import { damagedItem, safetyCase, customerDescribesUse } from "../services/reply-engine/gates";
import { damagedCase } from "../services/reply-engine/v3/edges";

const LINK = "https://pay.hyp.co.il/p3/?action=PrintHesh&type=EZCOUNT&Masof=0010000000&signature=abc123";
const rawOrder = () => ({
  id: 9101, number: "9101", status: "completed", total: "212.00", currency: "ILS",
  billing: { first_name: "X", phone: "0500000000" },
  customer_ip_address: "1.2.3.4", customer_user_agent: "Mozilla", cart_hash: "h", transaction_id: "77777777", order_key: "wc_order_k",
  _links: { self: [{ href: "https://store/wp-json/wc/v3/orders/9101" }] },
  meta_data: [
    { id: 1, key: "_yaadpay_token", value: "TOKEN-SECRET" },
    { id: 2, key: "yaad_credit_card_payment", value: "4580 **** 1234 exp 12/28" },
    { id: 3, key: "yaad_query_string", value: "Id=1&ClientName=Somebody&Amount=212" },
    { id: 4, key: "_yaadpay_id", value: "123456789" },
    { id: 5, key: "yaad_invoice_link", value: LINK },
  ],
  line_items: [{ id: 1, name: "קמח תורמוס", quantity: 2, total: "100", meta_data: [{ key: "pa_size", display_key: "גודל", value: "1kg", display_value: "1 ק\"ג" }, { key: "_reduced_stock", value: "2" }] }],
});

describe("D: a WooCommerce order as the model reads it", () => {
  it("drops every meta value and the private fields; keeps the invoice link as invoice_url", () => {
    const safe = safeWooOrder(rawOrder());
    const text = JSON.stringify(safe);
    for (const leak of ["TOKEN-SECRET", "4580", "ClientName", "Somebody", "123456789", "1.2.3.4", "Mozilla", "77777777", "wc_order_k", "_links", "_reduced_stock"]) expect(text).not.toContain(leak);
    expect(safe.meta_data).toBeUndefined();
    expect(safe.invoice_url).toBe(LINK);
    expect(safe.line_items[0].meta_data).toEqual([{ key: "גודל", value: "1 ק\"ג" }]);
    expect(safe.number).toBe("9101");
    expect(safe.status).toBe("completed");
  });
  it("lists, and objects holding orders, are made safe too; other answers pass as they were", () => {
    const list = redactPrivateWooData([rawOrder(), rawOrder()]);
    expect(JSON.stringify(list)).not.toContain("TOKEN-SECRET");
    expect(list[1].invoice_url).toBe(LINK);
    const held = redactPrivateWooData({ orders: [rawOrder()], count: 1 });
    expect(JSON.stringify(held)).not.toContain("_yaadpay_token");
    const product = { id: 7, name: "p", meta_data: [{ key: "x", value: "y" }] };
    expect(redactPrivateWooData(product)).toBe(product);
    expect(redactPrivateWooData([product])[0]).toBe(product);
  });
  it("invoice_url is https only and only from a known key", () => {
    expect(invoiceUrlOf({ meta_data: [{ key: "yaad_invoice_link", value: "http://pay.hyp.co.il/p3/?x=1" }] })).toBeNull();
    expect(invoiceUrlOf({ meta_data: [{ key: "yaad_invoice_link", value: "javascript:alert(1)" }] })).toBeNull();
    expect(invoiceUrlOf({ meta_data: [{ key: "some_other_link", value: LINK }] })).toBeNull();
    expect(safeWooOrder({ ...rawOrder(), meta_data: [] }).invoice_url).toBeUndefined();
  });
  it("executeAdapterTool redacts WooCommerce answers unless server code asks for the raw one (keepRaw)", async () => {
    const fs = await import("node:fs");
    const src = fs.readFileSync(require.resolve("../services/connectors/integration-framework.ts"), "utf8");
    expect(src).toMatch(/slug === "woocommerce" && !opts\.keepRaw[\s\S]{0,200}redactPrivateWooData\(result\)/);
    const y = fs.readFileSync(require.resolve("../services/connectors/yaadpay.adapter.ts"), "utf8");
    expect(y).toMatch(/keepRaw: true/);
  });
});

describe("A: the invoice ask and its source chain", () => {
  it("an invoice ask, and \"the document\" right after one", () => {
    expect(invoiceAsk("היי, לא שלחתם חשבונית מס קבלה אלא מסמך אחר שאיננו רשמי. נא לשלוח לי חשבונית", [])).toBe(true);
    expect(invoiceAsk("Can I get a receipt for my order?", [])).toBe(true);
    const earlier = ["היי, לא שלחתם חשבונית מס קבלה אלא מסמך אחר"];
    expect(invoiceAsk("מסמך לא תקין", earlier)).toBe(true);
    expect(invoiceAsk("מס ך לא תקען", earlier)).toBe(true);
    expect(invoiceAsk("מסמך לא תקין", [])).toBe(false);
    expect(invoiceAsk("מתי יגיע המשלוח?", earlier)).toBe(false);
    expect(invoiceAsk("יש לכם קמח תורמוס?", [])).toBe(false);
  });
  it("the elected payments system's invoice tool first, only tools a connected system has", () => {
    const toolsOf = (s: string) => ({ yaadpay: ["yaadpay.get_order_invoice"], stripe: ["stripe.get_order_invoice", "stripe.refund_payment"], baldar: ["baldar.list_recent_deliveries"] } as any)[s] ?? [];
    const map = (slug: string | null) => [{ part: "payments", slug, source: "elected", reason: "", reasonCode: "elected" }] as any;
    expect(invoiceToolsInOrder(["woocommerce", "stripe", "yaadpay", "baldar"], toolsOf, map("yaadpay"))).toEqual(["yaadpay.get_order_invoice", "stripe.get_order_invoice"]);
    expect(invoiceToolsInOrder(["woocommerce", "stripe", "yaadpay"], toolsOf, map("stripe"))[0]).toBe("stripe.get_order_invoice");
    expect(invoiceToolsInOrder(["woocommerce", "baldar"], toolsOf, map(null))).toEqual([]);
  });
  it("1) the link on her order: no tool is called", async () => {
    const callTool = vi.fn();
    const listOrders = vi.fn(async () => ({ ok: true, result: [safeWooOrder(rawOrder())] }));
    const r = await invoiceChain({ orderNumber: null, tools: ["yaadpay.get_order_invoice"], deps: { readOrder: vi.fn(), listOrders, callTool } });
    expect(r).toMatchObject({ source: "order", url: LINK, orderNumber: "9101" });
    expect(callTool).not.toHaveBeenCalled();
    expect(invoiceNote(r)).toContain(LINK);
  });
  it("2) no link on the order: the connected invoice system, by the order's id", async () => {
    const order = safeWooOrder({ ...rawOrder(), meta_data: [{ key: "_yaadpay_id", value: "1" }] });
    const callTool = vi.fn(async () => ({ ok: true, result: { found: true, order_number: "9101", invoice_url: "https://pay.hyp.co.il/p/?signed=1" } }));
    const r = await invoiceChain({ orderNumber: "9101", tools: ["yaadpay.get_order_invoice"], deps: { readOrder: vi.fn(async () => ({ ok: true, result: order })), listOrders: vi.fn(), callTool } });
    expect(callTool).toHaveBeenCalledWith("yaadpay.get_order_invoice", { order_id: "9101" });
    expect(r).toMatchObject({ source: "yaadpay.get_order_invoice", url: "https://pay.hyp.co.il/p/?signed=1" });
  });
  it("3) neither: a person, with the order named; an order that is not hers: nothing shown", async () => {
    const order = safeWooOrder({ ...rawOrder(), meta_data: [] });
    const none = await invoiceChain({ orderNumber: null, tools: [], deps: { readOrder: vi.fn(), listOrders: vi.fn(async () => ({ ok: true, result: [order] })), callTool: vi.fn() } });
    expect(none).toMatchObject({ source: null, url: null, reason: "no_source", orderNumber: "9101" });
    expect(invoiceNote(none)).toMatch(/needs_human_action/);
    const denied = await invoiceChain({ orderNumber: "5555555", tools: ["yaadpay.get_order_invoice"], deps: { readOrder: vi.fn(async () => ({ ok: false, reason: "access_denied_cross_customer: x" })), listOrders: vi.fn(), callTool: vi.fn() } });
    expect(denied).toMatchObject({ url: null, reason: "not_hers" });
    const noOrder = await invoiceChain({ orderNumber: null, tools: [], deps: { readOrder: vi.fn(), listOrders: vi.fn(async () => ({ ok: true, result: [] })), callTool: vi.fn() } });
    expect(noOrder.reason).toBe("no_order");
  });
  it("a tool's http link or a not-found answer is no link", async () => {
    const order = safeWooOrder({ ...rawOrder(), meta_data: [] });
    const callTool = vi.fn(async () => ({ ok: true, result: { found: true, invoice_url: "http://x/y" } }));
    const r = await invoiceChain({ orderNumber: null, tools: ["yaadpay.get_order_invoice"], deps: { readOrder: vi.fn(), listOrders: vi.fn(async () => ({ ok: true, result: [order] })), callTool } });
    expect(r.url).toBeNull();
  });
});

describe("C: a document complaint is never a damaged item (no stop-use line, no forced hand-over)", () => {
  it.each(["מסמך לא תקין", "החשבונית לא תקינה", "הקבלה שקיבלתי לא תקינה", "The invoice is broken", "receipt not working", "החשבונית פגומה"])("%s", (t) => {
    expect(damagedItem(t)).toBe(false);
    expect(safetyCase([t])).toBe(false);
    expect(customerDescribesUse(t)).toBe(false);
    expect(damagedCase(t, [])).toBe(false);
  });
  it("the item's damage in another clause of the same message still counts", () => {
    expect(damagedItem("המוצר הגיע שבור, וגם החשבונית לא תקינה")).toBe(true);
    expect(damagedItem("המכשיר לא תקין")).toBe(true);
    expect(damagedCase("המגהץ נשרף ועשה עשן", [])).toBe(true);
    expect(safetyCase(["הילד נפצע מהמוצר"])).toBe(true);
  });
});
