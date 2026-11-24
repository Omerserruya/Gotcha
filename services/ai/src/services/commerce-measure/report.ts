/**
 * The commerce measurement report for one tenant and a date range (2026-11-24): add-to-cart count and value,
 * failed adds, attributed orders and their value, by day and by source. Ids and amounts only; values are summed
 * per currency (never mixed). Days are the tenant's calendar days (its timezone, default Asia/Jerusalem).
 */
import { commerceStore, type CommerceRow } from "./store";

export const MAX_REPORT_DAYS = 366;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** How each add-to-cart source reads in the report. */
export const SOURCE_LABELS: Record<string, string> = {
  "widget_card:woocommerce": "added to cart from the widget (link opened)",
  "widget_card:shopify": "added to cart from the chat (the store confirmed)",
  "chat_link:woocommerce": "added to cart from a link the bot sent",
  "chat_link:shopify": "added to cart from a link the bot sent",
};
export const MATCH_LABELS: Record<string, string> = {
  token: "the order came through a link the bot sent (token)",
  utm: "the order came through a gotcha link (utm, no token)",
  contact: "the customer talked with the AI in the 7 days before the order (phone or email)",
};

type Money = Record<string, number>;
interface Tally { count: number; value: Money; noPrice: number }
const tally = (): Tally => ({ count: 0, value: {}, noPrice: 0 });
function add(t: Tally, amount: number | null, currency: string | null) {
  t.count++;
  if (amount == null || !currency) { t.noPrice++; return; }
  t.value[currency] = Math.round(((t.value[currency] ?? 0) + amount) * 100) / 100;
}

export interface ReportRange { from: string; to: string; tz: string }

export function parseReportRange(q: { from?: unknown; to?: unknown; tz?: unknown }): ReportRange | { error: string } {
  const from = String(q.from ?? ""), to = String(q.to ?? "");
  if (!DAY.test(from) || !DAY.test(to) || from > to) return { error: "from and to must be YYYY-MM-DD days, from <= to" };
  const tz = typeof q.tz === "string" && q.tz ? q.tz : "Asia/Jerusalem";
  try { new Intl.DateTimeFormat("en-CA", { timeZone: tz }); } catch { return { error: "tz is not a timezone" }; }
  const days = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000 + 1;
  if (days > MAX_REPORT_DAYS) return { error: `at most ${MAX_REPORT_DAYS} days` };
  return { from, to, tz };
}

/** The tenant's calendar day of an instant. */
export function dayOf(at: Date, tz: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
}

/** The instants that bound the range's days in the tenant's timezone (a day of slack each side, filtered by dayOf). */
export function rangeInstants(r: ReportRange): { from: Date; to: Date } {
  return { from: new Date(Date.parse(`${r.from}T00:00:00Z`) - 86_400_000), to: new Date(Date.parse(`${r.to}T00:00:00Z`) + 2 * 86_400_000) };
}

export function buildReport(rows: CommerceRow[], r: ReportRange, stored: boolean) {
  const totals = { addToCart: tally(), addToCartFailed: { count: 0, byCode: {} as Record<string, number> }, attributedOrders: tally() };
  const byDay = new Map<string, { addToCart: Tally; addToCartFailed: number; attributedOrders: Tally }>();
  const addBySource = new Map<string, Tally>();
  const ordersBy = new Map<string, Tally>();
  for (const row of rows) {
    const day = dayOf(row.at, r.tz);
    if (day < r.from || day > r.to) continue;
    let d = byDay.get(day);
    if (!d) { d = { addToCart: tally(), addToCartFailed: 0, attributedOrders: tally() }; byDay.set(day, d); }
    if (row.kind === "add_to_cart") {
      const v = row.lineValue ?? (row.unitPrice != null && row.quantity != null ? row.unitPrice * row.quantity : null);
      add(totals.addToCart, v, row.currency);
      add(d.addToCart, v, row.currency);
      const key = `${row.source ?? "widget_card"}:${row.storePlatform}`;
      if (!addBySource.has(key)) addBySource.set(key, tally());
      add(addBySource.get(key)!, v, row.currency);
    } else if (row.kind === "add_to_cart_failed") {
      totals.addToCartFailed.count++;
      const code = row.failCode ?? "unknown";
      totals.addToCartFailed.byCode[code] = (totals.addToCartFailed.byCode[code] ?? 0) + 1;
      d.addToCartFailed++;
    } else if (row.kind === "order_attributed") {
      add(totals.attributedOrders, row.orderTotal, row.currency);
      add(d.attributedOrders, row.orderTotal, row.currency);
      const key = row.matchedBy ?? "contact";
      if (!ordersBy.has(key)) ordersBy.set(key, tally());
      add(ordersBy.get(key)!, row.orderTotal, row.currency);
    }
  }
  return {
    from: r.from,
    to: r.to,
    timezone: r.tz,
    /** False until a durable store is in place: every number is then zero because nothing is kept. */
    stored,
    totals,
    byDay: [...byDay.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([day, v]) => ({ day, ...v })),
    addToCartBySource: [...addBySource.entries()].map(([source, t]) => ({ source, label: SOURCE_LABELS[source] ?? source, ...t })),
    attributedOrdersBy: [...ordersBy.entries()].map(([matchedBy, t]) => ({ matchedBy, label: MATCH_LABELS[matchedBy] ?? matchedBy, ...t })),
  };
}

export type CommerceReport = ReturnType<typeof buildReport>;

export async function commerceReport(tenantId: string, r: ReportRange): Promise<CommerceReport> {
  const store = commerceStore();
  const { from, to } = rangeInstants(r);
  const rows = await store.rows(tenantId, from, to);
  return buildReport(rows, r, store.durable);
}
