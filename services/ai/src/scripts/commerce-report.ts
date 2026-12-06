/**
 * The commerce measurement report for one tenant (read-only):
 *
 *   npx tsx src/scripts/commerce-report.ts --tenant <id> --from YYYY-MM-DD --to YYYY-MM-DD [--tz Asia/Jerusalem] [--json]
 *
 * Add-to-cart count and value, failed adds, attributed orders and value, by day and by source. Ids and amounts
 * only: no phone, email or name is read into the output. Writes nothing.
 */
import { withCrossTenantAccess } from "@chatcenter/shared";
import { commerceReport, parseReportRange, type CommerceReport } from "../services/commerce-measure/report";

export function parseCommerceReportArgs(argv: string[]) {
  const get = (k: string) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
  const tenant = String(get("--tenant") ?? "").trim();
  if (!tenant || tenant.includes(",") || tenant === "*") throw new Error("--tenant <one tenant id> is required");
  const range = parseReportRange({ from: get("--from"), to: get("--to"), tz: get("--tz") });
  if ("error" in range) throw new Error(range.error);
  return { tenant, range, json: argv.includes("--json") };
}

const money = (m: Record<string, number>) => Object.entries(m).map(([c, v]) => `${v.toFixed(2)} ${c}`).join(" + ") || "0";

export function formatCommerceReport(r: CommerceReport): string {
  const out: string[] = [];
  out.push(`commerce report ${r.from} .. ${r.to} (${r.timezone})${r.stored ? "" : "  [NOT STORED: no durable store yet, every number is zero]"}`);
  out.push(`added to cart: ${r.totals.addToCart.count} (${money(r.totals.addToCart.value)}${r.totals.addToCart.noPrice ? `, ${r.totals.addToCart.noPrice} without a price` : ""})`);
  out.push(`failed adds: ${r.totals.addToCartFailed.count} ${JSON.stringify(r.totals.addToCartFailed.byCode)}`);
  out.push(`attributed orders: ${r.totals.attributedOrders.count} (${money(r.totals.attributedOrders.value)})`);
  out.push("by source:");
  for (const s of r.addToCartBySource) out.push(`  ${s.label}: ${s.count} (${money(s.value)})`);
  for (const o of r.attributedOrdersBy) out.push(`  orders, ${o.label}: ${o.count} (${money(o.value)})`);
  out.push("by day:");
  for (const d of r.byDay) out.push(`  ${d.day}  carts ${d.addToCart.count} (${money(d.addToCart.value)})  failed ${d.addToCartFailed}  orders ${d.attributedOrders.count} (${money(d.attributedOrders.value)})`);
  return out.join("\n");
}

async function main() {
  const a = parseCommerceReportArgs(process.argv.slice(2));
  const r = await withCrossTenantAccess(() => commerceReport(a.tenant, a.range));
  console.log(a.json ? JSON.stringify(r, null, 2) : formatCommerceReport(r));
}

if (require.main === module) {
  main().then(() => process.exit(0)).catch((err) => { console.error("[commerce-report] failed:", err?.message ?? err); process.exit(1); });
}
