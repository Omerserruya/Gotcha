/**
 * Hyp (Yaad Pay): the customer's own order invoice as a link (2026-11-29, Omer, Teva Market). Mocks only: no real
 * Hyp call, no real store read.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../services/connectors/integration-framework", () => ({ registerAdapter: vi.fn(), executeAdapterTool: vi.fn() }));

import { YaadPayAdapter, hypTransId, hypInvoiceLink, HYP_PAY_URL } from "../services/connectors/yaadpay.adapter";

const CREDS = { masof: "0010345518", apiKey: "secret-key", passP: "secret-pass" };
const ORDER = { id: 501, number: "501", payment_method: "yaadpay", meta_data: [{ key: "_wm_baldar_delivery_no", value: "x" }, { key: "_yaadpay_id", value: "408615223" }] };
const SIGNED = "Masof=0010345518&TransId=408615223&action=PrintHesh&type=EZCOUNT&signature=76942f55ffe7e2d7ba9d2501792a394c";
const ctx = { tenantId: "t1", conversationId: "c1" } as any;
const run = (args: any = { order_id: "501" }, c: any = CREDS, cx: any = ctx) => YaadPayAdapter.execute({ ctx: cx, toolName: "yaadpay.get_order_invoice", args, credentials: c } as any);

let fetchMock: any;
let readMock: any;
beforeEach(() => {
  fetchMock = vi.fn(async () => ({ ok: true, status: 200, text: async () => SIGNED }));
  readMock = vi.fn(async () => ({ ok: true, result: ORDER }));
  YaadPayAdapter.__fetch = fetchMock;
  YaadPayAdapter.__readOrder = readMock;
});

describe("★ the invoice link of the customer's own order", () => {
  it("★ the order is read in the customer's scope (the access guard decides it is theirs), its Hyp payment is signed, the link is https", async () => {
    const r: any = await run();
    expect(readMock.mock.calls[0][0]).toMatchObject({ tenantId: "t1", conversationId: "c1", toolFunctionName: "woocommerce.get_order", args: { order_id: "501" }, accessScope: "customer" });
    const url = new URL(fetchMock.mock.calls[0][0]);
    expect(`${url.origin}${url.pathname}`).toBe(HYP_PAY_URL);
    expect(Object.fromEntries(url.searchParams)).toEqual({ action: "APISign", What: "SIGN", Masof: "0010345518", KEY: "secret-key", PassP: "secret-pass", TransId: "408615223", type: "EZCOUNT", ACTION: "PrintHesh" });
    expect(r).toEqual({ found: true, order_number: "501", invoice_url: `${HYP_PAY_URL}?${SIGNED}` });
  });
  it("★ never the secrets in what the model gets: only the signed link (terminal, payment, signature)", async () => {
    const r: any = await run();
    expect(JSON.stringify(r)).not.toMatch(/secret-key|secret-pass/);
  });
  it("★ not the customer's order (the guard refused): a person, and Hyp is never asked", async () => {
    readMock.mockResolvedValueOnce({ ok: false, failure: "refused", reason: "access_denied: the order is not this customer's" });
    expect(await run()).toMatchObject({ found: false, reason: "not_the_customer" });
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("no Hyp payment on the order, or the order unreadable: a person sends it", async () => {
    readMock.mockResolvedValueOnce({ ok: true, result: { id: 7, number: "7", payment_method: "cod", meta_data: [] } });
    expect(await run({ order_id: "7" })).toMatchObject({ found: false, reason: "no_payment_id" });
    readMock.mockResolvedValueOnce({ ok: false, failure: "timeout", reason: "timeout" });
    expect(await run()).toMatchObject({ found: false, reason: "order_not_read" });
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("★ no signed answer for THIS payment (no signature, another payment, another action, another terminal): no link", async () => {
    for (const body of ["CCode=902", SIGNED.replace("408615223", "1"), SIGNED.replace("PrintHesh", "pay"), SIGNED.replace("Masof=0010345518", "Masof=999999")]) {
      fetchMock.mockResolvedValueOnce({ ok: true, status: 200, text: async () => body });
      expect(await run(), body).toMatchObject({ found: false, reason: "not_issued" });
    }
  });
  it("a bad order id is refused before any read", async () => {
    await expect(run({ order_id: "501; drop" })).rejects.toThrow(/yaadpay_400/);
    expect(readMock).not.toHaveBeenCalled();
  });
  it("Hyp refusing the request is an error the dispatcher reports, with no secret in it", async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 401, text: async () => "" });
    await expect(run()).rejects.toThrow(/^yaadpay_401: the payment provider refused the request$/);
  });
});

describe("the payment id, and the connect check", () => {
  it("the store's Hyp plugin keeps it in _yaadpay_id; a Hyp transaction_id too; nothing else", () => {
    expect(hypTransId(ORDER)).toBe("408615223");
    expect(hypTransId({ payment_method: "yaadpay", transaction_id: "123456", meta_data: [] })).toBe("123456");
    expect(hypTransId({ payment_method: "stripe", transaction_id: "123456", meta_data: [] })).toBeNull();
    expect(hypTransId({ meta_data: [{ key: "_yaadpay_id", value: "abc" }] })).toBeNull();
  });
  it("connect: the terminal digits and both secrets present; anything else is CREDENTIALS_INVALID", async () => {
    expect(await YaadPayAdapter.validate!({ credentials: CREDS } as any)).toEqual({ ok: true });
    expect(await YaadPayAdapter.validate!({ credentials: { ...CREDS, masof: "abc" } } as any)).toMatchObject({ ok: false, code: "CREDENTIALS_INVALID" });
    expect(await YaadPayAdapter.validate!({ credentials: { masof: "0010345518", apiKey: "k" } } as any)).toMatchObject({ ok: false, code: "CREDENTIALS_INVALID" });
  });
  it("one tool, a READ, named under the slug", () => {
    expect(YaadPayAdapter.tools().map((t) => [t.name, t.category, t.riskLevel])).toEqual([["yaadpay.get_order_invoice", "READ", "LOW"]]);
  });
  it("hypInvoiceLink is a GET to Hyp only", async () => {
    await hypInvoiceLink({ masof: "0010345518", key: "k", passP: "p" }, "408615223", fetchMock);
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: "GET" });
    expect(String(fetchMock.mock.calls[0][0]).startsWith("https://pay.hyp.co.il/p/?")).toBe(true);
  });
});
