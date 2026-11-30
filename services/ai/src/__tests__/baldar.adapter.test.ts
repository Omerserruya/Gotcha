/**
 * Baldar (courier, SOAP) adapter (2026-11-27, Omer's batch item B). The courier's service is a fetch double that
 * answers its WSDL and the three operations; nothing leaves the process.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  BaldarAdapter, serviceUrl, soapEnvelope, soapResult, parseWsdlOps, parseRecords, saveDataParam, readArgs, testBaldarConnection, __clearWsdlCache,
} from "../services/connectors/baldar.adapter";

const WSDL = `<?xml version="1.0"?><wsdl:definitions><wsdl:types><s:schema>
<s:element name="SaveData"><s:complexType><s:sequence><s:element minOccurs="0" maxOccurs="1" name="pParam" type="s:string"/></s:sequence></s:complexType></s:element>
<s:element name="GetCustomerRecords"><s:complexType><s:sequence><s:element name="customerCode" type="s:string"/><s:element name="fromDate" type="s:string"/><s:element name="toDate" type="s:string"/></s:sequence></s:complexType></s:element>
<s:element name="Getdeliverydetails"><s:complexType><s:sequence><s:element name="deliveryNumber" type="s:string"/></s:sequence></s:complexType></s:element>
</s:schema></wsdl:types></wsdl:definitions>`;
const resp = (op: string, inner: string) => `<?xml version="1.0"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><${op}Response xmlns="http://tempuri.org/"><${op}Result>${inner}</${op}Result></${op}Response></soap:Body></soap:Envelope>`;
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function server(handlers: Record<string, (body: string) => string>) {
  return vi.fn(async (url: any, init?: any) => {
    if (String(url).endsWith("?WSDL")) return { ok: true, status: 200, text: async () => WSDL } as any;
    const op = /SOAPAction/i.test(JSON.stringify(init?.headers ?? {})) ? String(init.headers.SOAPAction).replace(/"|http:\/\/tempuri\.org\//g, "") : "";
    const h = handlers[op];
    return h ? ({ ok: true, status: 200, text: async () => h(String(init?.body ?? "")) } as any) : ({ ok: false, status: 500, text: async () => "<soap:Fault><faultstring>no such op</faultstring></soap:Fault>" } as any);
  });
}
const CREDS = { serverUrl: "http://courier.example", customerCode: "270" };
const run = (toolName: string, args: any, f: any) => { (BaldarAdapter as any).__fetch = f; return BaldarAdapter.execute({ ctx: { tenantId: "t1", tenantIntegrationId: "ti1", conversationId: "c1" }, toolName, args, credentials: CREDS, config: {} }); };

beforeEach(() => __clearWsdlCache());

describe("★ Baldar SOAP", () => {
  it("the service URL: the host gets /baldarp/service.asmx; only http(s)", () => {
    expect(serviceUrl("http://courier.example/")).toBe("http://courier.example/baldarp/service.asmx");
    expect(serviceUrl("https://x.example/baldarp/service.asmx?WSDL")).toBe("https://x.example/baldarp/service.asmx");
    expect(() => serviceUrl("ftp://x")).toThrow(/baldar_400/);
    expect(() => serviceUrl("")).toThrow(/baldar_400/);
  });
  it("the envelope escapes values; the result unescapes; a fault throws", () => {
    expect(soapEnvelope("SaveData", [["pParam", "a<b&c"]])).toContain("<pParam>a&lt;b&amp;c</pParam>");
    expect(soapResult("X", resp("X", esc("<r><a>1</a></r>")))).toBe("<r><a>1</a></r>");
    expect(() => soapResult("X", "<soap:Fault><faultstring>bad code</faultstring></soap:Fault>")).toThrow(/baldar_fault: bad code/);
    expect(() => soapResult("X", "<html>oops</html>")).toThrow(/no XResult/);
  });
  it("the WSDL gives each operation's parameters in order", () => {
    const ops = parseWsdlOps(WSDL);
    expect(ops.get("getcustomerrecords")).toEqual(["customerCode", "fromDate", "toDate"]);
    expect(ops.get("savedata")).toEqual(["pParam"]);
    expect(readArgs(["customerCode", "fromDate", "toDate"], { code: "270", from: "2026-11-01", to: "2026-11-27" })).toEqual([["customerCode", "270"], ["fromDate", "2026-11-01"], ["toDate", "2026-11-27"]]);
    expect(readArgs(["deliveryNumber"], { code: "270", number: "544778" })).toEqual([["deliveryNumber", "544778"]]);
  });
  it("records from XML rows, attributes, or ';' lines; bounded", () => {
    expect(parseRecords("<Records><Row><num>1</num><status>נמסר</status></Row><Row><num>2</num><status>בדרך</status></Row></Records>")).toEqual([{ num: "1", status: "נמסר" }, { num: "2", status: "בדרך" }]);
    expect(parseRecords('<Records><Row num="5" status="ok"/></Records>')).toEqual([{ num: "5", status: "ok" }]);
    expect(parseRecords("5;ok;0501234567")).toEqual([{ f1: "5", f2: "ok", f3: "0501234567" }]);
    expect(parseRecords("")).toEqual([]);
  });
  it("SaveData's 28 fields in the PDF's order; ';' and newlines in a value never shift a field", () => {
    const p = saveDataParam({ kind: "deliver", destination_street: "הרצל; 5", destination_house: "9", destination_city: "חיפה", contact_name: "דנה", contact_phone: "0501234567", email: "a@b.co", execute_date: "2026-11-28", collect_sum: 40, reference: "M23946", packages: 2 }, "270");
    const f = p.split(";");
    expect(f).toHaveLength(28);
    expect(f[0]).toBe("1");
    expect(f[4]).toBe("הרצל 5");
    expect(f[5]).toBe("9");
    expect(f[6]).toBe("חיפה");
    expect(f[13]).toBe("2");
    expect(f[16]).toBe("M23946");
    expect(f[17]).toBe("270");
    expect(f[23]).toBe("דנה");
    expect(f[24]).toBe("0501234567");
    expect(f[26]).toBe("2026-11-28");
    expect(f[27]).toBe("40.00");
    expect(saveDataParam({ kind: "collect" }, "270").split(";")[0]).toBe("2");
  });
});

describe("★ Baldar tools", () => {
  it("get_delivery_status: by number, with the WSDL's parameter", async () => {
    const f = server({ Getdeliverydetails: (b) => (b.includes("<deliveryNumber>544778</deliveryNumber>") ? resp("Getdeliverydetails", esc("<D><Row><status>נמסר</status><date>2026-11-26</date></Row></D>")) : resp("Getdeliverydetails", "")) });
    expect(await run("baldar.get_delivery_status", { delivery_number: "544778" }, f)).toEqual({ found: true, delivery_number: "544778", details: { status: "נמסר", date: "2026-11-26" } });
    expect(await run("baldar.get_delivery_status", { delivery_number: "1" + "11" }, f)).toEqual({ found: false, delivery_number: "111" });
    await expect(run("baldar.get_delivery_status", { delivery_number: "" }, f)).rejects.toThrow(/baldar_400/);
  });
  it("list_recent_deliveries: only the customer's own, by phone; none without a phone or a name in a conversation", async () => {
    const rows = "<R><Row><num>1</num><phone>050-1234567</phone></Row><Row><num>2</num><phone>052-7654321</phone></Row></R>";
    const f = server({ GetCustomerRecords: (b) => (b.includes("<customerCode>270</customerCode>") ? resp("GetCustomerRecords", esc(rows)) : resp("GetCustomerRecords", "")) });
    const mine: any = await run("baldar.list_recent_deliveries", { phone: "+972501234567" }, f);
    expect(mine.deliveries).toEqual([{ num: "1", phone: "050-1234567" }]);
    const none: any = await run("baldar.list_recent_deliveries", {}, f);
    expect(none.deliveries).toEqual([]);
  });
  it("★ list_recent_deliveries: the order number the customer gave keeps a shipment under another phone (2026-11-30, Teva)", async () => {
    const rows = "<R><Row><num>1</num><phone>050-1234567</phone><ref>9001</ref></Row><Row><num>2</num><phone>052-7654321</phone><ref>2611180</ref></Row><Row><num>3</num><phone>053-1111111</phone><ref>26111801</ref></Row></R>";
    const f = server({ GetCustomerRecords: () => resp("GetCustomerRecords", esc(rows)) });
    const both: any = await run("baldar.list_recent_deliveries", { phone: "0501234567", reference: "2611180" }, f);
    expect(both.deliveries.map((r: any) => r.num)).toEqual(["1", "2"]);
    const byRef: any = await run("baldar.list_recent_deliveries", { reference: "2611180" }, f);
    expect(byRef.deliveries.map((r: any) => r.num)).toEqual(["2"]);
  });
  it("★ Teva's record shape (no phone field): the order number on CustomerDeliveryNo, the name as a fallback, a phone alone is no search", async () => {
    const row = (n: string, receiver: string, cdn: string, status: string, cause: string) => `<Row><Receiver>${receiver}</Receiver><ExeTime>2026-11-20 10:${n}0</ExeTime><DeliveryNumber>54${n}</DeliveryNumber><Barcode>BC${n}</Barcode><CustomerDeliveryNo>${cdn}</CustomerDeliveryNo><DeliveryStatus>${n}</DeliveryStatus><CauseName>${cause}</CauseName><Image1></Image1><Image2></Image2><CustomerCode>270</CustomerCode><StreetName>הרצל</StreetName><HouseNumber>9</HouseNumber><CityName>בנימינה</CityName><SnifCode>1</SnifCode><StatusName>${status}</StatusName><EmploeeyCode>7</EmploeeyCode></Row>`;
    const rows = `<R>${row("1", "דנה כהן", "2611180", "נמסר", "")}${row("2", "יוסי לוי", "26111801", "בדרך", "")}${row("3", "דנה כהן", "9001", "הוחזר", "כתובת שגויה")}</R>`;
    const f = server({ GetCustomerRecords: () => resp("GetCustomerRecords", esc(rows)) });
    // Exact on CustomerDeliveryNo: not the longer 26111801.
    const byRef: any = await run("baldar.list_recent_deliveries", { reference: "2611180" }, f);
    expect(byRef.deliveries.map((r: any) => r.DeliveryNumber)).toEqual(["541"]);
    expect(byRef.deliveries[0]).toMatchObject({ status: "נמסר", date: "2026-11-20 10:10" });
    // A phone cannot find these rows: with nothing else, no rows and the reason, never "no record".
    const phoneOnly: any = await run("baldar.list_recent_deliveries", { phone: "0501234567" }, f);
    expect(phoneOnly.deliveries).toEqual([]);
    expect(phoneOnly.note).toMatch(/carry no phone/);
    // The name as the fallback, with the status and its cause named.
    const byName: any = await run("baldar.list_recent_deliveries", { phone: "0501234567", name: "דנה כהן" }, f);
    expect(byName.deliveries.map((r: any) => r.DeliveryNumber)).toEqual(["541", "543"]);
    expect(byName.deliveries[1].status).toBe("הוחזר, כתובת שגויה");
    // A reference that matches nothing is a real "none".
    const none: any = await run("baldar.list_recent_deliveries", { reference: "7777777" }, f);
    expect(none.deliveries).toEqual([]);
    expect(none.note).toBeUndefined();
  });
  it("★ get_delivery_status with the store's order number: found through CustomerDeliveryNo when the courier read errors or finds nothing (run 2 on f87c93c1)", async () => {
    const rows = "<R><Row><Receiver>דנה</Receiver><ExeTime>2026-11-29 09:00</ExeTime><DeliveryNumber>541</DeliveryNumber><CustomerDeliveryNo>2611180</CustomerDeliveryNo><StatusName>במחסן</StatusName><CauseName></CauseName></Row></R>";
    const errors = server({ GetCustomerRecords: () => resp("GetCustomerRecords", esc(rows)) });
    const r: any = await run("baldar.get_delivery_status", { delivery_number: "2611180" }, errors);
    expect(r).toMatchObject({ found: true, delivery_number: "541", by: "order_number", details: { status: "במחסן", date: "2026-11-29 09:00" } });
    const none = server({ Getdeliverydetails: () => resp("Getdeliverydetails", ""), GetCustomerRecords: () => resp("GetCustomerRecords", esc(rows)) });
    expect(await run("baldar.get_delivery_status", { delivery_number: "2611180" }, none)).toMatchObject({ found: true, delivery_number: "541", by: "order_number" });
    // Neither: the courier's own error stands.
    const nothing = server({ GetCustomerRecords: () => resp("GetCustomerRecords", "") });
    await expect(run("baldar.get_delivery_status", { delivery_number: "9999999" }, nothing)).rejects.toThrow();
  });
  it("★ the delivery's stage by Baldar's code first, then its words (Teva's vocabulary, 2026-11-30)", async () => {
    const { deliveryStage } = await import("../services/connectors/baldar.adapter");
    expect(deliveryStage({ DeliveryStatus: "2", StatusName: "נקלט במערכת" })).toBe("received");
    expect(deliveryStage({ DeliveryStatus: "25", StatusName: "במחסן" })).toBe("warehouse");
    expect(deliveryStage({ DeliveryStatus: "4", StatusName: "נאסף" })).toBe("collected");
    expect(deliveryStage({ StatusName: "נאסף" })).toBe("collected");
    expect(deliveryStage({ StatusName: "נמסר" })).toBe("delivered");
    expect(deliveryStage({ StatusName: "יצא לחלוקה" })).toBe("out_for_delivery");
    expect(deliveryStage({ StatusName: "הוחזר לשולח" })).toBe("returned");
    expect(deliveryStage({ StatusName: "משהו אחר" })).toBe("unknown");
  });
  it("create_delivery: SaveData with the customer code; the same arguments again return the first result", async () => {
    const save = vi.fn((b: string) => resp("SaveData", "987654"));
    const f = server({ SaveData: save });
    const args = { kind: "deliver", destination_street: "הרצל", destination_house: "9", destination_city: "חיפה", contact_name: "דנה", contact_phone: "0501234567" };
    expect(await run("baldar.create_delivery", args, f)).toMatchObject({ created: true, delivery_number: "987654" });
    expect(await run("baldar.create_delivery", args, f)).toMatchObject({ delivery_number: "987654" });
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0][0]).toMatch(/<pParam>1;[^<]*;270;/);
    await expect(run("baldar.create_delivery", { ...args, contact_phone: "" }, f)).rejects.toThrow(/contact_phone is required/);
  });
  it("the tools' contract: create is HIGH risk, reads are LOW", () => {
    const t = Object.fromEntries(BaldarAdapter.tools().map((x) => [x.name, x]));
    expect(t["baldar.create_delivery"]).toMatchObject({ category: "ACTION", riskLevel: "HIGH" });
    expect(t["baldar.get_delivery_status"]).toMatchObject({ category: "READ", riskLevel: "LOW" });
  });
  it("the connect probe: the WSDL answers and has the three operations; a wrong host fails", async () => {
    expect(await testBaldarConnection(CREDS, server({}))).toEqual({ ok: true });
    const down = vi.fn(async () => ({ ok: false, status: 404, text: async () => "" })) as any;
    expect((await testBaldarConnection(CREDS, down)).ok).toBe(false);
    expect((await testBaldarConnection({ serverUrl: "http://x", customerCode: "" }, server({}))).error).toMatch(/customer code/);
  });
});

describe("★ Baldar validate()", () => {
  it("an unreachable server is CONNECTION_FAILED, a missing code CREDENTIALS_INVALID, a good one ok", async () => {
    (BaldarAdapter as any).__fetch = vi.fn(async () => ({ ok: false, status: 404, text: async () => "" }));
    expect(await BaldarAdapter.validate!({ ctx: { tenantId: "t", tenantIntegrationId: "" }, credentials: CREDS, config: {} })).toMatchObject({ ok: false, code: "CONNECTION_FAILED" });
    expect(await BaldarAdapter.validate!({ ctx: { tenantId: "t", tenantIntegrationId: "" }, credentials: { serverUrl: "http://x", customerCode: "" }, config: {} })).toMatchObject({ ok: false, code: "CREDENTIALS_INVALID" });
    (BaldarAdapter as any).__fetch = server({});
    expect(await BaldarAdapter.validate!({ ctx: { tenantId: "t", tenantIntegrationId: "" }, credentials: CREDS, config: {} })).toEqual({ ok: true });
  });
});
