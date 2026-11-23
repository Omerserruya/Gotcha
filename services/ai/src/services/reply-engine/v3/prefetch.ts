/**
 * The prefetch (the doc's component 5): in parallel, each part under its own timeout; a part that is late or fails is
 * left out. Knowledge, products and orders run only on their cue. Each block carries an id the claims cite.
 */
import type { Cues } from "./cues";
import type { ContextBlock } from "./prompt";
import type { V3Source } from "./verify";

export interface PrefetchDeps {
  knowledge: (query: string) => Promise<string>;
  products: ((query: string) => Promise<any>) | null;
  orders: (() => Promise<any>) | null;
}
export interface PrefetchResult { blocks: ContextBlock[]; sources: Map<string, V3Source>; ms: Record<string, number>; late: string[]; shown: Array<{ ref: string; title: string }> }

export function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | typeof LATE> {
  return Promise.race([p, new Promise<typeof LATE>((r) => setTimeout(() => r(LATE), ms))]);
}
export const LATE = Symbol("late");

const KEEP = ["id", "name", "title", "price", "regular_price", "sale_price", "currency", "stock_status", "stock_quantity", "inventory_quantity", "availableForSale",
  "permalink", "url", "handle", "short_description", "description", "attributes", "variants", "options", "categories", "status", "number", "order_number",
  "date_created", "created_at", "total", "line_items", "shipping", "tracking", "fulfillment_status", "financial_status", "date_paid", "date_completed"];
const strip = (s: string) => String(s ?? "").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
function compact(v: any, depth = 0): any {
  if (v == null || depth > 3) return undefined;
  if (typeof v === "string") return strip(v).slice(0, 400);
  if (typeof v !== "object") return v;
  if (Array.isArray(v)) return v.slice(0, 8).map((x) => compact(x, depth + 1)).filter((x) => x !== undefined);
  const out: Record<string, any> = {};
  for (const k of Object.keys(v)) if (depth > 0 || KEEP.includes(k)) { const c = compact(v[k], depth + 1); if (c !== undefined && c !== "") out[k] = c; }
  return out;
}
/** The list inside an adapter result: { ok, result: [...] } or an array, or one object. */
export function itemsOf(out: any): any[] {
  const r = out?.result ?? out?.data ?? out;
  if (Array.isArray(r)) return r;
  if (Array.isArray(r?.products)) return r.products;
  if (Array.isArray(r?.orders)) return r.orders;
  if (Array.isArray(r?.items)) return r.items;
  return r && typeof r === "object" && out?.ok !== false ? [r] : [];
}

export async function prefetch(i: { cues: Cues; query: string; timeoutMs: number; deps: PrefetchDeps }): Promise<PrefetchResult> {
  const blocks: ContextBlock[] = [];
  const sources = new Map<string, V3Source>();
  const ms: Record<string, number> = {};
  const late: string[] = [];
  const shown: PrefetchResult["shown"] = [];
  const timed = async <T,>(k: string, run: () => Promise<T>) => {
    const t0 = Date.now();
    const r = await withTimeout(run().catch(() => LATE as any), i.timeoutMs);
    ms[k] = Date.now() - t0;
    if (r === LATE) { late.push(k); return null; }
    return r as T;
  };
  const [kn, pr, or] = await Promise.all([
    i.cues.knowledge || i.cues.products ? timed("knowledge", () => i.deps.knowledge(i.query)) : Promise.resolve(null),
    i.cues.products && i.deps.products ? timed("products", () => i.deps.products!(i.query)) : Promise.resolve(null),
    i.cues.orders && i.deps.orders ? timed("orders", () => i.deps.orders!()) : Promise.resolve(null),
  ]);
  if (typeof kn === "string" && kn.trim()) {
    blocks.push({ id: "K1", title: "The business's knowledge", text: kn.slice(0, 6000) });
    sources.set("K1", { id: "K1", kind: "knowledge", text: kn });
  }
  itemsOf(pr).slice(0, 8).forEach((p: any, n: number) => {
    const id = `P${n + 1}`;
    const text = JSON.stringify(compact(p));
    blocks.push({ id, title: `Product: ${strip(p?.name ?? p?.title ?? "")}`.slice(0, 120), text: text.slice(0, 1500) });
    sources.set(id, { id, kind: "product", text });
    shown.push({ ref: String(p?.id ?? id), title: strip(p?.name ?? p?.title ?? "") });
  });
  itemsOf(or).slice(0, 3).forEach((o: any, n: number) => {
    const id = `O${n + 1}`;
    const text = JSON.stringify(compact(o));
    blocks.push({ id, title: `The customer's order ${o?.number ?? o?.order_number ?? o?.id ?? ""}`.trim(), text: text.slice(0, 1800) });
    sources.set(id, { id, kind: "order", text });
  });
  return { blocks, sources, ms, late, shown };
}
