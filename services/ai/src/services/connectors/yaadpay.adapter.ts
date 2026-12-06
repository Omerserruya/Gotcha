/**
 * Hyp (Yaad Pay / Yaad Sarig) adapter: the business's own invoice for an order, as a link (2026-11-29, Omer's ask
 * from Teva Market: a customer asked for a proper tax invoice, and the store's invoices are issued by Hyp, not kept on
 * the WooCommerce order).
 *
 * Auth: the business's Hyp terminal (Masof), its API key (KEY) and API password (PassP), per tenant, encrypted like
 * every credential. Docs: developers.hyp.co.il, "Pay > Invoicing > Basic invoicing": a backend GET to
 * https://pay.hyp.co.il/p/ with action=APISign, What=SIGN, type=EZCOUNT, ACTION=PrintHesh, TransId=<the payment>
 * answers a URL-encoded string carrying a signature; https://pay.hyp.co.il/p/? + that string is the invoice (PDF).
 *
 * Tool:
 *   - yaadpay.get_order_invoice  READ   the invoice link of one of the customer's own orders. The order is read
 *                                       through woocommerce.get_order in the customer's scope, so the platform's
 *                                       access guard decides it is theirs (the channel's authenticated identity);
 *                                       its Hyp payment id (_yaadpay_id) is signed into the link. https only.
 *
 * Idempotency: read only; the signing call creates nothing. Rate limit: none documented; one call per use.
 * Connect check: Hyp documents no read-only call for these credentials, so connect checks their form only (the
 * terminal and the two secrets present and well-formed); the first real use is the live proof.
 */
import { registerAdapter, executeAdapterTool, type ProviderAdapter, type ToolDefinition } from "./integration-framework";

export const HYP_PAY_URL = "https://pay.hyp.co.il/p/";
export const HYP_TIMEOUT_MS = 10_000;
type FetchLike = (url: string, init?: any) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>;

const TOOLS: ToolDefinition[] = [
  {
    name: "yaadpay.get_order_invoice",
    description: "The invoice (tax document) of one of the customer's own orders, as a link to the business's document from its payment provider (Hyp).",
    whenToUse: "The customer asks for the invoice or receipt of an order of theirs and you have the order's id (from their order lookup this conversation).",
    whenNotToUse: "No order id from the customer's own orders: look the order up first. Never for someone else's order, never with a guessed id. Not for creating or changing an invoice.",
    category: "READ",
    riskLevel: "LOW",
    sideEffects: "None.",
    idempotencyNotes: "Read only.",
    parameters: {
      type: "object",
      properties: { order_id: { type: "string", description: "The store's order id, from the customer's order lookup." } },
      required: ["order_id"],
    },
  },
];

function creds(credentials: Record<string, any>): { masof: string; key: string; passP: string } {
  const masof = String(credentials.masof ?? credentials.Masof ?? "").trim();
  const key = String(credentials.apiKey ?? credentials.KEY ?? credentials.key ?? "").trim();
  const passP = String(credentials.passP ?? credentials.PassP ?? "").trim();
  if (!/^\d{6,12}$/.test(masof)) throw new Error("yaadpay_400: the terminal number (Masof) must be digits");
  if (!key || !passP) throw new Error("yaadpay_401: the API key and the API password are required");
  return { masof, key, passP };
}

/** The payment id the store's Hyp plugin keeps on the order. */
export function hypTransId(order: any): string | null {
  const meta: any[] = Array.isArray(order?.meta_data) ? order.meta_data : [];
  for (const k of ["_yaadpay_id", "_yaadpay_transaction_id", "yaad_transaction_id", "_transaction_id"]) {
    const v = meta.find((m) => m?.key === k)?.value;
    if (v != null && /^\d{3,20}$/.test(String(v).trim())) return String(v).trim();
  }
  const tx = String(order?.transaction_id ?? "").trim();
  return /^\d{3,20}$/.test(tx) && /yaad|hyp/i.test(String(order?.payment_method ?? "")) ? tx : null;
}

/** The signed invoice link for one payment, or null when Hyp signs none (no invoice, or refused). */
export async function hypInvoiceLink(c: { masof: string; key: string; passP: string }, transId: string, f: FetchLike = fetch as any): Promise<string | null> {
  const q = new URLSearchParams({ action: "APISign", What: "SIGN", Masof: c.masof, KEY: c.key, PassP: c.passP, TransId: transId, type: "EZCOUNT", ACTION: "PrintHesh" });
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), HYP_TIMEOUT_MS);
  try {
    const r = await f(`${HYP_PAY_URL}?${q}`, { method: "GET", signal: ctl.signal });
    if (!r.ok) throw new Error(`yaadpay_${r.status}: the payment provider refused the request`);
    const body = (await r.text()).trim();
    const p = new URLSearchParams(body);
    // Only a signed answer for THIS payment, of the invoice action, on this terminal.
    if (!p.get("signature") || p.get("TransId") !== transId || (p.get("action") ?? "").toLowerCase() !== "printhesh" || p.get("Masof") !== c.masof) return null;
    return `${HYP_PAY_URL}?${body}`;
  } finally {
    clearTimeout(timer);
  }
}

export const YaadPayAdapter: ProviderAdapter & { __fetch?: FetchLike; __readOrder?: typeof executeAdapterTool } = {
  slug: "yaadpay",
  tools: () => TOOLS,
  /** The connect check: Hyp has no read-only call for these credentials, so their form (see the header). */
  async validate({ credentials }) {
    try { creds(credentials); return { ok: true }; } catch (e: any) {
      return { ok: false, code: "CREDENTIALS_INVALID", error: /Masof/.test(String(e?.message)) ? "The terminal number must be digits." : "The API key and the API password are required." };
    }
  },
  async execute({ ctx, toolName, args, credentials }) {
    // The dispatcher passes the bare name; a prefixed one is accepted too (2026-11-30, the Baldar "unknown tool" defect).
    if (String(toolName).replace(/^yaadpay\./, "") !== "get_order_invoice") throw new Error(`yaadpay_404: unknown tool ${toolName}`);
    const c = creds(credentials);
    const orderId = String(args.order_id ?? "").trim();
    if (!/^\d{1,20}$/.test(orderId)) throw new Error("yaadpay_400: an order id from the customer's own orders is required");
    // The order through the store's own read, in the customer's scope: the access guard decides it is theirs.
    const read = YaadPayAdapter.__readOrder ?? executeAdapterTool;
    const got: any = await read({
      tenantId: ctx.tenantId, conversationId: ctx.conversationId, contactId: (ctx as any).contactId,
      toolFunctionName: "woocommerce.get_order", args: { order_id: orderId },
      accessScope: ctx.conversationId ? "customer" : "internal",
      // Its payment id is in the order's meta, which a model never sees (woo-safe-output.ts): the raw order, here only.
      keepRaw: true,
    } as any);
    if (!got?.ok) {
      const denied = /access_denied|not.*(?:yours|the customer)|identity/i.test(String(got?.reason ?? ""));
      return { found: false, reason: denied ? "not_the_customer" : "order_not_read", note: denied ? "This order is not the customer's own as far as the store knows: a person sends invoices for it." : "The order could not be read now: a person can send the invoice." };
    }
    const order = got.result;
    const transId = hypTransId(order);
    if (!transId) return { found: false, reason: "no_payment_id", order_number: order?.number ?? orderId, note: "The order has no payment of the business's provider: a person sends the invoice." };
    const url = await hypInvoiceLink(c, transId, (YaadPayAdapter.__fetch ?? fetch) as FetchLike);
    if (!url || !/^https:\/\//.test(url)) return { found: false, reason: "not_issued", order_number: order?.number ?? orderId, note: "No invoice link came back for this order: a person sends it." };
    return { found: true, order_number: order?.number ?? orderId, invoice_url: url };
  },
};

registerAdapter(YaadPayAdapter);
