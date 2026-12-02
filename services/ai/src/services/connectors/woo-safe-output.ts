/**
 * A WooCommerce answer as a model may read it (2026-12-02, Teva Market): an order's `meta_data` is whatever every
 * plugin on the store keeps there, and on a Hyp store that is the payment token (`_yaadpay_token`), the card's last
 * digits and expiry (`yaad_credit_card_payment`) and the whole payment query string with the buyer's name
 * (`yaad_query_string`). It reached the model whole: the courier prefetch put the order's JSON in a system message,
 * and the model's own order reads came back raw, with their first 500 characters kept on the audit row.
 *
 * So the order loses its meta and the fields a reply never needs (the buyer's IP and browser, the cart hash, the
 * transaction id, the REST links), and gains the one meta value a customer does need, cleanly: `invoice_url`, from the
 * known invoice-link keys, https only. A line item keeps its shown options (size, colour) and nothing hidden.
 *
 * Server code that needs the raw order (the Hyp adapter reads its payment id from the meta) asks for it with
 * `keepRaw` on executeAdapterTool, an option of the caller's code, never of the tool's args.
 */

/** Order meta keys whose value is the order's own invoice link (verified on real orders; add only verified keys). */
export const INVOICE_LINK_META_KEYS: readonly string[] = ["yaad_invoice_link"];

/** Order fields no reply needs and some are private. */
const DROP_ORDER_KEYS = new Set(["meta_data", "customer_ip_address", "customer_user_agent", "cart_hash", "transaction_id", "_links", "order_key"]);

const isOrder = (v: any) => !!v && typeof v === "object" && !Array.isArray(v) && Array.isArray(v.line_items) && ("meta_data" in v || "status" in v);

/** The order's invoice link from its meta, https only, or null. */
export function invoiceUrlOf(order: any): string | null {
  const meta: any[] = Array.isArray(order?.meta_data) ? order.meta_data : [];
  for (const k of INVOICE_LINK_META_KEYS) {
    const v = meta.find((m) => m?.key === k)?.value;
    if (typeof v !== "string") continue;
    const t = v.trim();
    try {
      const u = new URL(t);
      if (u.protocol === "https:" && u.hostname) return t;
    } catch { /* not a link */ }
  }
  return null;
}

/** A line item's options as the shopper saw them; hidden (underscore) keys and raw objects dropped. */
function safeLineItem(li: any): any {
  if (!li || typeof li !== "object") return li;
  const { meta_data, _links, ...rest } = li;
  const shown = (Array.isArray(meta_data) ? meta_data : [])
    .filter((m: any) => m && typeof m.key === "string" && !m.key.startsWith("_") && (typeof (m.display_value ?? m.value) === "string" || typeof (m.display_value ?? m.value) === "number"))
    .map((m: any) => ({ key: String(m.display_key ?? m.key), value: String(m.display_value ?? m.value).slice(0, 200) }));
  return shown.length ? { ...rest, meta_data: shown } : rest;
}

/** One order, safe for a model. */
export function safeWooOrder(order: any): any {
  if (!isOrder(order)) return order;
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(order)) if (!DROP_ORDER_KEYS.has(k)) out[k] = v;
  out.line_items = (order.line_items as any[]).map(safeLineItem);
  const invoice = invoiceUrlOf(order);
  if (invoice) out.invoice_url = invoice;
  return out;
}

/** Any WooCommerce tool result: an order, a list of orders, or an object holding them; everything else as it was. */
export function redactPrivateWooData(result: any): any {
  if (Array.isArray(result)) return result.map((x) => (isOrder(x) ? safeWooOrder(x) : x));
  if (isOrder(result)) return safeWooOrder(result);
  if (result && typeof result === "object") {
    let changed = false;
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(result)) {
      const s = Array.isArray(v) && v.some(isOrder) ? v.map((x) => (isOrder(x) ? safeWooOrder(x) : x)) : isOrder(v) ? safeWooOrder(v) : v;
      if (s !== v) changed = true;
      out[k] = s;
    }
    return changed ? out : result;
  }
  return result;
}
