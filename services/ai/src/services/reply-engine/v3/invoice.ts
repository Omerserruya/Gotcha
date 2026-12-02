/**
 * An invoice for the customer's order, read by the code before the model (2026-12-02, Omer, Teva Market: a customer
 * asked five times for a proper tax invoice; the bot said "it is sent by mail", never looked the order up, added the
 * stop-use line and handed over, while the invoice link sat on the order itself).
 *
 * The source chain (Omer's rule): the order's own invoice link first (`invoice_url`, the store's invoice meta, made
 * clean by woo-safe-output.ts); then each connected system with an invoice tool (`<slug>.get_order_invoice`), the one
 * the business elected for payments first; only then a person. The order is always read in the customer's scope, so
 * the access guard decides it is hers: a link goes only to the verified owner of that order.
 */
import type { PartSystem } from "../../connectors/part-systems";

const H = "(?<![\\u0590-\\u05FF\\w])";
const E = "(?![\\u0590-\\u05FF\\w])";
/** She asks for, or about, an invoice or a receipt. */
export const INVOICE_WORD = new RegExp(`${H}[והבלמש]{0,2}(?:חשבונית|חשבוניות|חשבונית\\s+מס|קבלה|קבלות)${E}|\\b(?:invoice|invoices|receipt|receipts|tax\\s+invoice)\\b`, "iu");
/** A follow-up about "the document" in a conversation already about the invoice ("מסמך לא תקין"). */
const DOCUMENT_WORD = new RegExp(`${H}[והבלמש]{0,2}(?:מסמך|מסמכים|מס\\s*ך)${E}|\\b(?:document|documents)\\b`, "iu");

/** This turn is about the invoice of her order: her words now, or "the document" right after an invoice ask. */
export function invoiceAsk(incoming: string, recentInbound: string[]): boolean {
  const t = String(incoming ?? "");
  if (INVOICE_WORD.test(t)) return true;
  return DOCUMENT_WORD.test(t) && recentInbound.slice(-4).some((m) => INVOICE_WORD.test(String(m ?? "")));
}

/** The connected systems that serve an invoice by tool, the payments system the business elected (or the only one) first. */
export function invoiceToolsInOrder(connected: string[], toolsOf: (slug: string) => string[], coreMap: PartSystem[]): string[] {
  const paying = coreMap.find((m) => m.part === "payments")?.slug ?? null;
  const tools = [...new Set(connected)].flatMap((slug) => toolsOf(slug).filter((t) => t === `${slug}.get_order_invoice`));
  return tools.sort((a, b) => Number(b.startsWith(`${paying}.`)) - Number(a.startsWith(`${paying}.`)));
}

export interface InvoiceChainDeps {
  /** One order of hers by number, in the customer's scope. */
  readOrder: (orderNumber: string) => Promise<any>;
  /** Her latest orders, in the customer's scope (newest first). */
  listOrders: () => Promise<any>;
  /** One invoice tool call. */
  callTool: (tool: string, args: Record<string, unknown>) => Promise<any>;
}

export interface InvoiceChainResult {
  /** "order": the link on the order; a tool name: that system gave it; null: none. */
  source: string | null;
  url: string | null;
  orderNumber: string | null;
  orderId: string | null;
  /** What was tried, in order, for the trace and the model's note. */
  tried: string[];
  /** Why there is no link: no_order (none of hers found), not_hers (the guard refused), no_source. */
  reason?: "no_order" | "not_hers" | "no_source";
}

const httpsLink = (v: unknown): string | null => {
  const t = typeof v === "string" ? v.trim() : "";
  try { return new URL(t).protocol === "https:" ? t : null; } catch { return null; }
};
const rowsOf = (out: any): any[] => {
  const r = out?.result ?? out;
  return Array.isArray(r) ? r : r && typeof r === "object" && Array.isArray(r.orders) ? r.orders : r && typeof r === "object" && r.id != null ? [r] : [];
};

/** The chain. Never throws: a failed read is one more thing tried. */
export async function invoiceChain(i: { orderNumber: string | null; tools: string[]; deps: InvoiceChainDeps }): Promise<InvoiceChainResult> {
  const tried: string[] = [];
  let order: any = null;
  if (i.orderNumber) {
    tried.push("order_by_number");
    const got = await i.deps.readOrder(i.orderNumber).catch(() => null);
    if (got && got.ok === false) {
      const denied = /access_denied/i.test(String(got.reason ?? ""));
      if (denied) return { source: null, url: null, orderNumber: i.orderNumber, orderId: null, tried, reason: "not_hers" };
    }
    order = got?.ok ? rowsOf(got)[0] ?? null : null;
  }
  if (!order) {
    tried.push("her_latest_order");
    const got = await i.deps.listOrders().catch(() => null);
    order = got?.ok ? rowsOf(got)[0] ?? null : null;
  }
  if (!order) return { source: null, url: null, orderNumber: i.orderNumber, orderId: null, tried, reason: "no_order" };
  const orderNumber = String(order.number ?? order.id ?? "") || null;
  const orderId = order.id != null ? String(order.id) : null;
  tried.push("invoice_on_order");
  const own = httpsLink(order.invoice_url);
  if (own) return { source: "order", url: own, orderNumber, orderId, tried };
  for (const tool of i.tools) {
    if (!orderId) break;
    tried.push(tool);
    const got = await i.deps.callTool(tool, { order_id: orderId }).catch(() => null);
    const r = got?.ok ? got.result : null;
    const url = r?.found ? httpsLink(r.invoice_url) : null;
    if (url) return { source: tool, url, orderNumber, orderId, tried };
  }
  return { source: null, url: null, orderNumber, orderId, tried, reason: "no_source" };
}

/** What the model reads about it (a system block; source I1 when there is a link). */
export function invoiceNote(r: InvoiceChainResult, alreadySent = false): string {
  // The link already went to her in this conversation and she still says the document is wrong: a person checks it
  // (sending the same link again is no answer, and "it does not open" is not what she said).
  if (r.url && alreadySent) return `## The invoice of the customer's order ${r.orderNumber ?? ""} (read now; source I1 for your claims)\ninvoice_url: ${r.url}\nThis link was already sent to her in this conversation. If she says the document is still not right, do not send it again and do not guess what is wrong with it: hand over (needs_human_action: the invoice of order ${r.orderNumber ?? ""}). If she asks for the link again, send it.`;
  if (r.url) return `## The invoice of the customer's order ${r.orderNumber ?? ""} (read now; source I1 for your claims)\ninvoice_url: ${r.url}\nThe customer asked for her invoice: send her this link in the reply, in a short sentence. It is her own order's document. Do not say how invoices are usually sent, and do not hand over.`;
  if (r.reason === "not_hers") return "## The customer's invoice\nThe order number she gave is not hers as far as the store knows. Do not show anything about it. Ask her for the number of an order of her own, or hand over (needs_human_action).";
  if (r.reason === "no_order") return "## The customer's invoice\nNo order of hers was found by the identity of this chat. Ask her for her order number (one question). Do not say how invoices are usually sent.";
  return `## The customer's invoice\nHer order ${r.orderNumber ?? ""} was read: it carries no invoice link, and no connected system gave one (tried: ${r.tried.join(", ")}). Hand over (needs_human_action: the invoice of order ${r.orderNumber ?? ""}). Do not say how invoices are usually sent.`;
}
