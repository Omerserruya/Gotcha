/**
 * ONE read of ONE WooCommerce order, field names only (2026-11-29, Omer approved for Teva Market): which invoicing
 * plugin, if any, leaves its document on the order. Reads the tenant's most recent completed order through the
 * existing adapter and connection, and prints ONLY:
 *   - the order's status;
 *   - the meta_data KEYS, and for a value that is an https link, its host alone;
 *   - whether any order note mentions an invoice word (yes / no, never the text).
 * Never a name, a phone, an email, an amount, an address, a value other than a link's host, or a credential.
 *
 *   npx tsx src/scripts/woo-order-invoice-fields.ts <tenantId>
 */
import { withCrossTenantAccess } from "@chatcenter/shared";
import "../services/connectors";
import { executeAdapterTool } from "../services/connectors/integration-framework";

const INVOICE_WORD = /invoice|receipt|חשבונית|קבלה|icount|ezcount|greeninvoice|green invoice|morning|wcpdf/i;

function hostOf(v: unknown): string | null {
  if (typeof v !== "string" || !/^https:\/\//i.test(v.trim())) return null;
  try { return new URL(v.trim()).host; } catch { return null; }
}
const itemsOf = (out: any): any[] => {
  const r = out?.result ?? out;
  return Array.isArray(r) ? r : r && typeof r === "object" ? [r] : [];
};

async function main() {
  const tenantId = String(process.argv[2] ?? "").trim();
  if (!/^[a-z0-9]{20,32}$/i.test(tenantId)) { console.log("usage: woo-order-invoice-fields.ts <tenantId>"); process.exit(2); }
  await withCrossTenantAccess(async () => {
    const list = await executeAdapterTool({ tenantId, toolFunctionName: "woocommerce.list_orders", args: { status: "completed", per_page: 1 }, accessScope: "internal", keepRaw: true });
    // The error's code only (a store's error body is never printed).
    if (!(list as any)?.ok) { console.log(`order read: not ok (${/^[a-z_]+?_?\d{3}|^[a-z_]+/i.exec(String((list as any)?.reason ?? (list as any)?.error ?? "unknown"))?.[0] ?? "unknown"})`); return; }
    const order = itemsOf(list)[0];
    if (!order) { console.log("no completed order"); return; }
    console.log(`status: ${String(order.status ?? "?")}`);
    const meta: any[] = Array.isArray(order.meta_data) ? order.meta_data : [];
    console.log(`meta_data keys (${meta.length}):`);
    for (const m of meta) {
      const key = String(m?.key ?? "").slice(0, 80);
      const host = hostOf(m?.value);
      console.log(`  ${key}${host ? `  [https host: ${host}]` : ""}${INVOICE_WORD.test(key) ? "  <- invoice-like key" : ""}`);
    }
    const notes = await executeAdapterTool({ tenantId, toolFunctionName: "woocommerce.list_order_notes", args: { order_id: order.id }, accessScope: "internal" }).catch(() => null);
    const noteList = itemsOf(notes);
    const mentions = noteList.some((n: any) => INVOICE_WORD.test(String(n?.note ?? "")));
    console.log(`order notes: ${noteList.length}; any mentions an invoice word: ${mentions ? "yes" : "no"}`);
    // The links in notes, as hosts only (a plugin may write its document link into a note).
    const noteHosts = [...new Set(noteList.flatMap((n: any) => String(n?.note ?? "").match(/https:\/\/[^\s"'<>]+/gi) ?? []).map(hostOf).filter(Boolean))];
    console.log(`https hosts in notes: ${noteHosts.length ? noteHosts.join(", ") : "none"}`);
  });
}

main().then(() => process.exit(0)).catch((err) => { console.log(`failed: ${/^[a-z_]+?_?\d{3}|^[a-z_]+/i.exec(String(err?.message ?? err))?.[0] ?? "error"}`); process.exit(1); });
