/**
 * Baldar adapter: an Israeli courier company's delivery system (Omer's batch item B, 2026-11-27).
 *
 * Auth: none on the wire. Each courier runs its own ASMX SOAP service at http://<courier-host>/baldarp/service.asmx;
 * the business is identified by its customer code with that courier. Per tenant, credentials hold
 * { serverUrl, customerCode } (encrypted like every credential).
 *
 * Operations (docs: "WSToBaldar 24-6", the courier's PDF; Hebrew field names in an embedded font):
 *   - SaveData(pParam)            create a delivery: one ";"-separated string of 28 positional fields.
 *   - GetCustomerRecords(...)     the customer's deliveries in a date range.
 *   - Getdeliverydetails(...)     one delivery's status, by its delivery number.
 * The two reads' parameter names are not legible in the PDF, so they are read from the service's own WSDL
 * (<serverUrl>?WSDL) and passed in WSDL order; the WSDL is cached per server for an hour. Results are parsed
 * leniently (an XML string or ";"-separated rows inside the *Result element) into small JSON.
 *
 * Tools:
 *   - baldar.get_delivery_status    READ   by delivery number (from the customer or an order)
 *   - baldar.list_recent_deliveries READ   the business's deliveries in a date range (default: the last 14 days),
 *                                          optionally narrowed by the customer's phone or name
 *   - baldar.create_delivery        ACTION HIGH, approval always: books a courier
 *
 * Idempotency: SaveData has no idempotency field. A create is deduplicated in-process for 10 minutes by
 * idempotencyKey(tenant, conversation, args); the approval gate is the real guard against a second booking.
 * Rate limit: none documented; one call per tool use.
 */
import { registerAdapter, type ProviderAdapter, type ToolDefinition, idempotencyKey } from "./integration-framework";

export const BALDAR_TIMEOUT_MS = 12_000;

const TOOLS: ToolDefinition[] = [
  {
    name: "baldar.get_delivery_status",
    description: "The status of one delivery with the business's courier (Baldar), by its delivery number.",
    whenToUse: "The customer asks where a delivery is and you have its delivery number (from the customer, an order note or a previous lookup).",
    whenNotToUse: "You have no delivery number: use baldar.list_recent_deliveries with the customer's phone or name first. Never invent a number.",
    category: "READ",
    riskLevel: "LOW",
    sideEffects: "None.",
    idempotencyNotes: "Read only.",
    parameters: {
      type: "object",
      properties: { delivery_number: { type: "string", description: "The courier's delivery number." } },
      required: ["delivery_number"],
    },
  },
  {
    name: "baldar.list_recent_deliveries",
    description: "The business's recent deliveries with its courier (Baldar), newest first, optionally only the ones for a phone or a name.",
    whenToUse: "The customer asks about a delivery and you need to find it: pass their phone (preferred) or name, and a date range if they gave one.",
    whenNotToUse: "To show another customer's deliveries: only pass the phone or name of the customer you are talking with.",
    category: "READ",
    riskLevel: "LOW",
    sideEffects: "None.",
    idempotencyNotes: "Read only.",
    parameters: {
      type: "object",
      properties: {
        phone: { type: "string", description: "The customer's phone, to keep only their deliveries." },
        name: { type: "string", description: "The customer's name, when there is no phone." },
        reference: { type: "string", description: "The store's order number the customer gave: a delivery that names it is kept too (a shipment sent under another phone, e.g. the recipient's)." },
        from_date: { type: "string", description: "YYYY-MM-DD; default 14 days ago." },
        to_date: { type: "string", description: "YYYY-MM-DD; default today." },
      },
    },
  },
  {
    name: "baldar.create_delivery",
    description: "Book a delivery (or a pickup) with the business's courier (Baldar). Always goes to a person for approval first.",
    whenToUse: "A person at the business or the customer asked to send or collect something and you have every detail below from them.",
    whenNotToUse: "Any detail is missing or guessed: ask for it. Never book on your own initiative.",
    category: "ACTION",
    riskLevel: "HIGH",
    sideEffects: "Books a real courier job, billed to the business.",
    idempotencyNotes: "No provider idempotency; the same arguments within 10 minutes return the first result. Approval is required.",
    parameters: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["deliver", "collect"], description: "deliver = from the business to the customer; collect = from the customer." },
        origin_street: { type: "string" }, origin_house: { type: "string" }, origin_city: { type: "string" },
        destination_street: { type: "string" }, destination_house: { type: "string" }, destination_city: { type: "string" },
        origin_company: { type: "string" }, destination_company: { type: "string" },
        contact_name: { type: "string" }, contact_phone: { type: "string" }, email: { type: "string" },
        packages: { type: "number", description: "Number of packages, default 1." },
        execute_date: { type: "string", description: "YYYY-MM-DD, default today." },
        collect_sum: { type: "number", description: "Cash to collect on delivery, if any." },
        comments: { type: "string" },
        reference: { type: "string", description: "The business's own reference, e.g. the order number." },
      },
      required: ["kind", "destination_street", "destination_house", "destination_city", "contact_name", "contact_phone"],
    },
  },
];

// ─── SOAP ───────────────────────────────────────────────────

const NS = "http://tempuri.org/";
const xmlEscape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
const xmlUnescape = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n))).replace(/&amp;/g, "&");

/** The service URL: http(s) only, ending at service.asmx (the path is added when the business gave only the host). */
export function serviceUrl(raw: unknown): string {
  const s = String(raw ?? "").trim().replace(/\?.*$/, "").replace(/\/+$/, "");
  if (!/^https?:\/\/[^\s/]+/i.test(s)) throw new Error("baldar_400: the server URL must start with http:// or https://");
  return /\.asmx$/i.test(s) ? s : `${s}/baldarp/service.asmx`;
}

export function soapEnvelope(op: string, params: Array<[string, string]>): string {
  const inner = params.map(([k, v]) => `<${k}>${xmlEscape(v)}</${k}>`).join("");
  return `<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><${op} xmlns="${NS}">${inner}</${op}></soap:Body></soap:Envelope>`;
}

/** The text of <op>Result in a SOAP response (unescaped), or a thrown fault. */
export function soapResult(op: string, xml: string): string {
  const fault = /<(?:\w+:)?faultstring>([\s\S]*?)<\/(?:\w+:)?faultstring>/i.exec(xml);
  if (fault) throw new Error(`baldar_fault: ${xmlUnescape(fault[1]).slice(0, 240)}`);
  const m = new RegExp(`<${op}Result>([\\s\\S]*?)</${op}Result>`, "i").exec(xml);
  if (!m) {
    if (new RegExp(`<${op}Result\\s*/>`, "i").test(xml)) return "";
    throw new Error(`baldar_bad_response: no ${op}Result`);
  }
  return xmlUnescape(m[1]).trim();
}

type FetchLike = typeof fetch;

export async function baldarRequest(url: string, op: string, params: Array<[string, string]>, f: FetchLike = fetch): Promise<string> {
  const res = await f(url, {
    method: "POST",
    headers: { "Content-Type": "text/xml; charset=utf-8", SOAPAction: `"${NS}${op}"` },
    body: soapEnvelope(op, params),
    signal: AbortSignal.timeout(BALDAR_TIMEOUT_MS),
  });
  const text = await res.text();
  if (!res.ok && !/faultstring/i.test(text)) throw new Error(`baldar_${res.status}: ${text.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 240)}`);
  return soapResult(op, text);
}

/** The operation's parameter names, in order, from the service's WSDL. */
const wsdlCache = new Map<string, { at: number; ops: Map<string, string[]> }>();
export async function wsdlParams(url: string, op: string, f: FetchLike = fetch, now = Date.now(), fresh = false): Promise<string[]> {
  let hit = wsdlCache.get(url);
  if (fresh || !hit || now - hit.at > 60 * 60_000) {
    const res = await f(`${url}?WSDL`, { signal: AbortSignal.timeout(BALDAR_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`baldar_${res.status}: the service description (WSDL) could not be read`);
    hit = { at: now, ops: parseWsdlOps(await res.text()) };
    wsdlCache.set(url, hit);
  }
  const params = hit.ops.get(op.toLowerCase());
  if (!params) throw new Error(`baldar_404: the service has no ${op} operation`);
  return params;
}
export const __clearWsdlCache = () => wsdlCache.clear();

/** <s:element name="Op"><s:complexType><s:sequence><s:element name="p1" .../>... per operation (lower-cased). */
export function parseWsdlOps(wsdl: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const re = /<(?:\w+:)?element\s+name="([^"]+)"\s*>\s*<(?:\w+:)?complexType>\s*<(?:\w+:)?sequence>([\s\S]*?)<\/(?:\w+:)?sequence>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(wsdl))) {
    const names = [...m[2].matchAll(/<(?:\w+:)?element[^>]*\bname="([^"]+)"/gi)].map((x) => x[1]);
    out.set(m[1].toLowerCase(), names);
  }
  return out;
}

/**
 * The result as records: XML rows (<Row><a>..</a></Row> or attributes) or ";"-separated lines. Each record is a flat
 * { field: value } with at most 30 fields, values cut at 200 characters.
 */
export function parseRecords(text: string): Array<Record<string, string>> {
  const t = String(text ?? "").trim();
  if (!t) return [];
  const cut = (r: Record<string, string>) => Object.fromEntries(Object.entries(r).slice(0, 30).map(([k, v]) => [k, String(v).trim().slice(0, 200)]));
  if (t.startsWith("<")) {
    const rows: Array<Record<string, string>> = [];
    // The innermost elements that hold only leaf children are the rows.
    for (const m of t.matchAll(/<([A-Za-z_][\w.-]*)(\s[^>]*)?>((?:\s*<([A-Za-z_][\w.-]*)(?:\s[^>]*)?>[^<]*<\/\4>\s*)+)<\/\1>/g)) {
      const rec: Record<string, string> = {};
      for (const a of (m[2] ?? "").matchAll(/([\w.-]+)="([^"]*)"/g)) rec[a[1]] = xmlUnescape(a[2]);
      for (const c of m[3].matchAll(/<([A-Za-z_][\w.-]*)(?:\s[^>]*)?>([^<]*)<\/\1>/g)) rec[c[1]] = xmlUnescape(c[2]);
      if (Object.keys(rec).length) rows.push(cut(rec));
    }
    if (rows.length) return rows.slice(0, 50);
    const self = [...t.matchAll(/<([A-Za-z_][\w.-]*)((?:\s+[\w.-]+="[^"]*")+)\s*\/>/g)].map((m) => cut(Object.fromEntries([...m[2].matchAll(/([\w.-]+)="([^"]*)"/g)].map((a) => [a[1], xmlUnescape(a[2])]))));
    return self.slice(0, 50);
  }
  return t.split(/\r?\n|\|/).map((l) => l.trim()).filter(Boolean).slice(0, 50).map((l) => cut(Object.fromEntries(l.split(";").map((v, i) => [`f${i + 1}`, v]))));
}

// ─── SaveData ───────────────────────────────────────────────

/**
 * The 28 positional fields of SaveData's pParam, in the PDF's order (its English column labels):
 *  1 deliver/collect, 2 origin street, 3 origin house, 4 origin city, 5 destination street, 6 destination house,
 *  7 destination city, 8 origin company, 9 destination company, 10 comments, 11 urgency, 12 for tomorrow,
 *  13 vehicle type, 14 packages, 15 go and return, 16 ("0" in the example), 17 self number, 18 customer code,
 *  19 ("0" in the example),
 *  20 more comments, 21 ramps, 22-23 (unused), 24 contact name, 25 contact phone, 26 e-mail, 27 date to execute,
 *  28 collect sum. The example: "1;;9;;;99;;;;;2;0;1;1;1;0;M23946;270;0;;3;;;;544778;ab@gmail.com;2015-12-22;40.00" (Hebrew
 *  positions blank here). Urgency (11) and vehicle type (13) are codes the courier defines; 1 is the PDF's first value
 *  of each. To be confirmed against a live booking before create_delivery is offered to a business.
 */
export function saveDataParam(a: Record<string, any>, customerCode: string, today = new Date()): string {
  const clean = (v: unknown) => String(v ?? "").replace(/[;\r\n]+/g, " ").replace(/\s+/g, " ").trim();
  const f: string[] = new Array(28).fill("");
  f[0] = a.kind === "collect" ? "2" : "1";
  f[1] = clean(a.origin_street); f[2] = clean(a.origin_house); f[3] = clean(a.origin_city);
  f[4] = clean(a.destination_street); f[5] = clean(a.destination_house); f[6] = clean(a.destination_city);
  f[7] = clean(a.origin_company); f[8] = clean(a.destination_company); f[9] = clean(a.comments);
  f[10] = "1"; f[11] = "0"; f[12] = "1";
  f[13] = String(Math.max(1, Math.floor(Number(a.packages) || 1)));
  f[14] = "0";
  // Positions 16 and 19 are "0" in the PDF's example (their labels are not legible): kept as the example has them.
  f[15] = "0";
  f[16] = clean(a.reference);
  f[18] = "0";
  f[17] = clean(customerCode);
  f[23] = clean(a.contact_name); f[24] = clean(a.contact_phone); f[25] = clean(a.email);
  f[26] = /^\d{4}-\d{2}-\d{2}$/.test(String(a.execute_date ?? "")) ? String(a.execute_date) : today.toISOString().slice(0, 10);
  f[27] = Number(a.collect_sum) > 0 ? Number(a.collect_sum).toFixed(2) : "";
  return f.join(";");
}

const created = new Map<string, { at: number; result: unknown }>();

// ─── Adapter ────────────────────────────────────────────────

const digitsOf = (s: unknown) => String(s ?? "").replace(/\D/g, "");
const ymd = (d: Date) => d.toISOString().slice(0, 10);

/** The note for a search that cannot pick the customer's rows: the model passes the order number or the name. */
export const NO_PHONE_NOTE = "these delivery records carry no phone, so a phone cannot find them: pass the customer's order number as the reference, or their name";
export const ASK_NOTE = "pass the customer's phone or name to see their deliveries";
const looksLikePhone = (v: unknown) => /^(?:0|972)\d{8,9}$/.test(digitsOf(v));

/**
 * The customer's own rows (2026-11-30, Teva's records: Receiver, ExeTime, DeliveryNumber, Barcode, CustomerDeliveryNo,
 * DeliveryStatus, CauseName, StatusName, ... and no phone at all).
 *  - The order number she gave: CustomerDeliveryNo (the store's number for the shipment) exactly, digits compared;
 *    only when no row has it there, any field as a whole token.
 *  - Her phone: the last 9 digits in any field, only when the rows carry a phone at all.
 *  - Her name: a substring of any field (Receiver), as the fallback.
 * rows null: nothing to pick by. A phone-only search on rows with no phone is that case: it says why (a note), and
 * it is never a "no record" verdict.
 */
export function pickCustomerRows<R extends Record<string, unknown>>(rows: R[], by: { phone: string; name: string; reference: string }): { rows: R[] | null; note?: string } {
  const refDigits = digitsOf(by.reference);
  const exact = by.reference ? rows.filter((r) => { const v = r.CustomerDeliveryNo ?? r.customerDeliveryNo; return v != null && (String(v).trim() === by.reference || (!!refDigits && digitsOf(v) === refDigits)); }) : [];
  const token = by.reference && !exact.length ? rows.filter((r) => Object.values(r).some((v) => new RegExp(`(?<![\\w])${by.reference.replace(/[-]/g, "\\-")}(?![\\w])`).test(String(v)))) : [];
  const byRef = exact.length ? exact : token;
  const phonesInRows = rows.some((r) => Object.values(r).some(looksLikePhone));
  const byPhone = by.phone.length >= 9 && phonesInRows ? rows.filter((r) => Object.values(r).some((v) => digitsOf(v).replace(/^972/, "0").endsWith(by.phone.slice(-9)))) : [];
  const byName = by.name.length >= 2 ? rows.filter((r) => Object.values(r).some((v) => String(v).includes(by.name))) : [];
  const usable = !!by.reference || (by.phone.length >= 9 && phonesInRows) || by.name.length >= 2;
  if (!usable) return { rows: null, note: by.phone.length >= 9 && !phonesInRows ? NO_PHONE_NOTE : ASK_NOTE };
  // The courier's own order (newest first) is kept.
  const keep = new Set([...byRef, ...byPhone, ...byName]);
  return { rows: rows.filter((r) => keep.has(r)) };
}

/**
 * Where the delivery is, as a stage the engine can read whatever the courier's words: by Baldar's status code first
 * (Teva's records, 2026-11-30: 2 = "נקלט במערכת", 25 = "במחסן", 4 = "נאסף"), then by the status words.
 */
export type DeliveryStage = "received" | "warehouse" | "collected" | "out_for_delivery" | "delivered" | "returned" | "failed" | "unknown";
const STAGE_BY_CODE: Record<string, DeliveryStage> = { "2": "received", "25": "warehouse", "4": "collected" };
export function deliveryStage(r: Record<string, unknown>): DeliveryStage {
  const code = String(r.DeliveryStatus ?? "").trim();
  if (STAGE_BY_CODE[code]) return STAGE_BY_CODE[code];
  const words = `${String(r.StatusName ?? "")} ${String(r.CauseName ?? "")}`;
  if (/הוחזר|החזרה|חזר\s+לשולח/u.test(words)) return "returned";
  if (/נכשל|לא\s+נמסר|כתובת\s+שגויה|בוטל/u.test(words)) return "failed";
  if (/(?<![\u0590-\u05FF])נמסר(?:ה)?(?![\u0590-\u05FF])/u.test(words)) return "delivered";
  if (/יצא(?:ה)?\s+(?:ל)?(?:חלוקה|מסירה)|בחלוקה|בדרך|בהפצה/u.test(words)) return "out_for_delivery";
  if (/(?<![\u0590-\u05FF])נאס(?:ף|פה)(?![\u0590-\u05FF])/u.test(words)) return "collected";
  if (/במחסן|ממתין|טרם/u.test(words)) return "warehouse";
  if (/נקלט|נקלטה|קליטה/u.test(words)) return "received";
  return "unknown";
}

/** A row with its status (StatusName, CauseName), its stage and its date (ExeTime) named plainly, beside the raw fields. */
function withStatusAndDate(r: Record<string, unknown>): Record<string, unknown> {
  const status = [r.StatusName, r.CauseName].map((x) => String(x ?? "").trim()).filter(Boolean).join(", ");
  const date = String(r.ExeTime ?? "").trim();
  const stage = deliveryStage(r);
  return { ...(status ? { status } : {}), ...(stage !== "unknown" ? { stage } : {}), ...(date ? { date } : {}), ...r };
}

function creds(credentials: Record<string, any>): { url: string; code: string } {
  const url = serviceUrl(credentials.serverUrl ?? credentials.server_url);
  const code = String(credentials.customerCode ?? credentials.customer_code ?? "").trim();
  if (!code) throw new Error("baldar_400: the customer code is missing");
  return { url, code };
}

/** The read's arguments in WSDL order, by what each parameter's name says it is. */
export function readArgs(names: string[], v: { code: string; from?: string; to?: string; number?: string }): Array<[string, string]> {
  let dates = 0;
  return names.map((n): [string, string] => {
    if (/cust|code|lak|client/i.test(n)) return [n, v.code];
    if (/deliv|num|mishloach|ship|id/i.test(n) && v.number !== undefined) return [n, v.number];
    if (/date|from|to|start|end|mi|ad/i.test(n)) return [n, dates++ === 0 ? v.from ?? "" : v.to ?? ""];
    return [n, v.number ?? ""];
  });
}

export const BaldarAdapter: ProviderAdapter & { __fetch?: FetchLike } = {
  slug: "baldar",
  tools: () => TOOLS,
  /** The connect check (both connect routes): the courier's service answers with its three operations. */
  async validate({ credentials }) {
    const r = await testBaldarConnection(credentials, (BaldarAdapter.__fetch ?? fetch) as FetchLike);
    if (r.ok) return { ok: true };
    const bad = /customer code|server URL must/i.test(r.error ?? "");
    return { ok: false, code: bad ? "CREDENTIALS_INVALID" : "CONNECTION_FAILED", error: bad ? "The server URL or customer code is not right." : "The courier's server did not answer as expected." };
  },
  async execute({ ctx, toolName, args, credentials }) {
    const f = (BaldarAdapter.__fetch ?? fetch) as FetchLike;
    const { url, code } = creds(credentials);
    // The dispatcher passes the bare name ("list_recent_deliveries"); a prefixed one is accepted too (2026-11-30: every
    // call failed with "unknown tool", the cases were written prefixed).
    switch (String(toolName).replace(/^baldar\./, "")) {
      case "get_delivery_status": {
        const number = String(args.delivery_number ?? "").trim();
        if (!/^[\w-]{2,40}$/.test(number)) throw new Error("baldar_400: a delivery number is required");
        // The store's order number passed for the courier's delivery number (2026-11-30, replay of Teva's turn: the
        // model passed the order number, the read errored twice): on an error or no answer, the recent records are
        // searched for the delivery whose CustomerDeliveryNo is that number, and its row is the answer.
        const byOrderNumber = async () => {
          const today = new Date();
          const rn = await wsdlParams(url, "GetCustomerRecords", f);
          const rows = parseRecords(await baldarRequest(url, "GetCustomerRecords", readArgs(rn, { code, from: ymd(new Date(today.getTime() - 30 * 86_400_000)), to: ymd(today) }), f));
          const hit = pickCustomerRows(rows, { phone: "", name: "", reference: number }).rows ?? [];
          return hit.length ? { found: true, delivery_number: String(hit[0].DeliveryNumber ?? number), by: "order_number", details: withStatusAndDate(hit[0]) } : null;
        };
        let records: Array<Record<string, string>> = [];
        try {
          const names = await wsdlParams(url, "Getdeliverydetails", f);
          records = parseRecords(await baldarRequest(url, "Getdeliverydetails", readArgs(names, { code, number }), f));
        } catch (err) {
          const viaOrder = await byOrderNumber().catch(() => null);
          if (viaOrder) return viaOrder;
          throw err;
        }
        if (records.length) return { found: true, delivery_number: number, details: withStatusAndDate(records[0]) };
        return (await byOrderNumber().catch(() => null)) ?? { found: false, delivery_number: number };
      }
      case "list_recent_deliveries": {
        const today = new Date();
        // Searching by the order number reaches further back (45 days): an older order's delivery is still hers.
        const back = String(args.reference ?? "").trim() ? 45 : 14;
        const from = /^\d{4}-\d{2}-\d{2}$/.test(String(args.from_date ?? "")) ? String(args.from_date) : ymd(new Date(today.getTime() - back * 86_400_000));
        const to = /^\d{4}-\d{2}-\d{2}$/.test(String(args.to_date ?? "")) ? String(args.to_date) : ymd(today);
        const names = await wsdlParams(url, "GetCustomerRecords", f);
        const text = await baldarRequest(url, "GetCustomerRecords", readArgs(names, { code, from, to }), f);
        let rows = parseRecords(text);
        const phone = digitsOf(args.phone).replace(/^972/, "0");
        const name = String(args.name ?? "").trim();
        const reference = /^[\w-]{3,40}$/.test(String(args.reference ?? "").trim()) ? String(args.reference).trim() : "";
        const picked = pickCustomerRows(rows, { phone, name, reference });
        if (picked.rows === null) {
          // Nothing to tell her deliveries apart by: never the whole list for a customer, and no verdict either.
          if (ctx.conversationId) return { from, to, count: rows.length, deliveries: [], note: picked.note };
        } else rows = picked.rows;
        return { from, to, count: rows.length, deliveries: rows.slice(0, 10).map(withStatusAndDate), ...(picked.note ? { note: picked.note } : {}) };
      }
      case "create_delivery": {
        const key = idempotencyKey({ tenantId: ctx.tenantId, conversationId: ctx.conversationId ?? null, toolName, args } as any);
        const prev = created.get(key);
        if (prev && Date.now() - prev.at < 10 * 60_000) return prev.result;
        for (const k of ["destination_street", "destination_house", "destination_city", "contact_name", "contact_phone"]) {
          if (!String(args[k] ?? "").trim()) throw new Error(`baldar_400: ${k} is required`);
        }
        const text = await baldarRequest(url, "SaveData", [["pParam", saveDataParam(args, code)]], f);
        const number = (text.match(/\d{3,}/) ?? [null])[0];
        const result = { created: !!number, delivery_number: number, response: text.slice(0, 200) };
        created.set(key, { at: Date.now(), result });
        return result;
      }
      default:
        throw new Error(`baldar_404: unknown tool ${toolName}`);
    }
  },
};

/** The connect probe: the service answers its WSDL and has the three operations. */
export async function testBaldarConnection(credentials: Record<string, any>, f: FetchLike = fetch): Promise<{ ok: boolean; error?: string }> {
  try {
    const { url } = creds(credentials);
    // Read fresh: a probe must see the server as it is now, never the cache.
    await wsdlParams(url, "SaveData", f, Date.now(), true);
    for (const op of ["GetCustomerRecords", "Getdeliverydetails"]) await wsdlParams(url, op, f);
    return { ok: true };
  } catch (e: any) {
    return { ok: false, error: String(e?.message ?? e).slice(0, 200) };
  }
}

registerAdapter(BaldarAdapter);
