/**
 * Konimbo adapter: an Israeli e-commerce platform (Omer's batch item C, 2026-11-27).
 *
 * API: https://api.konimbo.co.il/v1 (docs: github.com/konimbo/API-Documentation, v1/items.md, orders.md,
 * webhooks.md). Auth: the store owner's token, as the `token` query parameter on GET and a top-level "token" body
 * field on POST/PUT. Per tenant, credentials hold { apiToken } (encrypted), config may hold { storeUrl } for the
 * product page links. Errors: status codes only (400/401/404/422/500); 401 is also the rate-limit answer.
 *
 * Rate limit: 100 calls per 10 minutes per token. Counted here in Redis per token (a hash of it), and refused at
 * KONIMBO_CALL_BUDGET (90) so the catalogue sync and the customer turns never exhaust the store's limit together.
 * Paging: 20 items a page by default (the page size is set by Konimbo's support); pages follow the Link header.
 *
 * Tools:
 *   - konimbo.search_items     READ   the local catalogue (konimbo-catalog.service): by words, price, in stock
 *   - konimbo.get_item         READ   one item, fresh from the store
 *   - konimbo.get_order        READ   one order by its number: the customer's own only (customer-access-guard)
 *   - konimbo.add_order_status ACTION HIGH, approval always: adds a status line (and changes the order's status
 *                                     when the title is one of the store's own statuses)
 * No cart API: a product card links to the product page.
 * Idempotency: add_order_status has none at the provider; the same arguments within 10 minutes return the first
 * result, and the approval gate stands before it.
 */
import crypto from "crypto";
import { getRedis } from "@chatcenter/shared";
import { registerAdapter, type ProviderAdapter, type ToolDefinition, idempotencyKey } from "./integration-framework";
import { searchKonimboCatalog, compactItem, upsertKonimboItems } from "../konimbo-catalog.service";

export const KONIMBO_API = "https://api.konimbo.co.il/v1";
export const KONIMBO_CALL_BUDGET = 90;
export const KONIMBO_WINDOW_S = 600;
export const KONIMBO_TIMEOUT_MS = 10_000;

const TOOLS: ToolDefinition[] = [
  {
    name: "konimbo.search_items",
    description: "Search the store's products (Konimbo) by the customer's words, and optionally a price range.",
    whenToUse: "The customer asks for a product, a kind of product, a price or whether something is in stock.",
    whenNotToUse: "You already have the item's id: use konimbo.get_item.",
    category: "READ",
    riskLevel: "LOW",
    sideEffects: "None.",
    idempotencyNotes: "Read only (the local catalogue).",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "The customer's words for the product." },
        min_price: { type: "number" }, max_price: { type: "number" },
        in_stock_only: { type: "boolean", description: "Only items with stock." },
      },
      required: ["query"],
    },
  },
  {
    name: "konimbo.get_item",
    description: "One product of the store (Konimbo), fresh: price, sale price, stock, link.",
    whenToUse: "You need the current price or stock of an item you found.",
    whenNotToUse: "To search: use konimbo.search_items.",
    category: "READ",
    riskLevel: "LOW",
    sideEffects: "None.",
    idempotencyNotes: "Read only.",
    parameters: { type: "object", properties: { item_id: { type: "string" } }, required: ["item_id"] },
  },
  {
    name: "konimbo.get_order",
    description: "One order of the store (Konimbo) by its number: status, items, total, shipping. Only the customer's own.",
    whenToUse: "The customer asks about their order and gave its number.",
    whenNotToUse: "No order number: ask for it. Never guess one.",
    category: "READ",
    riskLevel: "LOW",
    sideEffects: "None.",
    idempotencyNotes: "Read only.",
    parameters: { type: "object", properties: { order_id: { type: "string" } }, required: ["order_id"] },
  },
  {
    name: "konimbo.add_order_status",
    description: "Add a status line to an order (Konimbo); when its title is one of the store's statuses, the order moves to it. A person approves it first.",
    whenToUse: "A person at the business asked to update an order's status, or the customer's request needs it and was approved.",
    whenNotToUse: "To tell the customer something: answer them instead. Never change an order on your own initiative.",
    category: "ACTION",
    riskLevel: "HIGH",
    sideEffects: "Changes the order in the store; may notify the customer by the store's own rules.",
    idempotencyNotes: "No provider idempotency; the same arguments within 10 minutes return the first result.",
    parameters: {
      type: "object",
      properties: { order_id: { type: "string" }, status: { type: "string", description: "The status title, as the store names it." }, comment: { type: "string" } },
      required: ["order_id", "status"],
    },
  },
];

type FetchLike = typeof fetch;

/** The token's call count in this 10-minute window; refuses past the budget. Redis down: the call goes (fail open). */
export async function takeKonimboCall(token: string, redis: any = getRedis()): Promise<boolean> {
  const key = `konimbo:rl:${crypto.createHash("sha256").update(token).digest("hex").slice(0, 24)}`;
  try {
    const n = Number(await Promise.race([redis.incr(key), new Promise((_r, j) => setTimeout(() => j(new Error("redis_slow")), 500))]));
    if (n === 1) await redis.expire(key, KONIMBO_WINDOW_S).catch(() => undefined);
    return n <= KONIMBO_CALL_BUDGET;
  } catch {
    return true;
  }
}

export async function konimboRequest(
  method: "GET" | "POST" | "PUT",
  path: string,
  token: string,
  opts: { query?: Record<string, string>; body?: Record<string, unknown>; fetch?: FetchLike; redis?: any } = {},
): Promise<{ data: any; next: string | null }> {
  if (!token) throw new Error("konimbo_401: no API token");
  if (!(await takeKonimboCall(token, opts.redis))) throw new Error("konimbo_429: the store's API limit (100 calls in 10 minutes) is nearly used; try again in a few minutes");
  const url = new URL(path.startsWith("http") ? path : `${KONIMBO_API}${path}`);
  if (!url.href.startsWith(KONIMBO_API)) throw new Error("konimbo_400: not a Konimbo API address");
  for (const [k, v] of Object.entries(opts.query ?? {})) url.searchParams.set(k, v);
  if (method === "GET") url.searchParams.set("token", token);
  const res = await (opts.fetch ?? fetch)(url.toString(), {
    method,
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    ...(method !== "GET" ? { body: JSON.stringify({ token, ...(opts.body ?? {}) }) } : {}),
    signal: AbortSignal.timeout(KONIMBO_TIMEOUT_MS),
  });
  const text = await res.text();
  if (!res.ok) {
    // 401 is both a bad token and the store's own rate limit: the headers say which.
    const limited = res.status === 401 && Number(res.headers.get("x-rate-limit-current") ?? 0) >= Number(res.headers.get("x-rate-limit-maximum") ?? Infinity);
    throw new Error(limited ? "konimbo_429: the store's API limit was reached" : `konimbo_${res.status}: ${text.replace(/token=[^&\s"]+/gi, "token=***").slice(0, 240)}`);
  }
  const link = res.headers.get("x-pagination-links") ?? res.headers.get("link") ?? "";
  const next = /<([^>]+)>\s*;\s*rel="?next"?/i.exec(link)?.[1] ?? null;
  return { data: text ? JSON.parse(text) : null, next };
}

/** An order as the model reads it (and as the access guard checks its owner: phone and email at the top). */
export function compactOrder(o: any) {
  return {
    id: o?.id, status: o?.status_option_title ?? null, payment_status: o?.payment_status ?? null,
    created_at: o?.created_at ?? null, total: o?.total_price ?? null,
    name: o?.name ?? null, phone: o?.phone ?? null, email: o?.email ?? null,
    items: (Array.isArray(o?.items) ? o.items : []).slice(0, 20).map((i: any) => ({ title: i?.title, quantity: i?.quantity, price: i?.price })),
    shipping: o?.shipping ? { title: o.shipping.title ?? null, price: o.shipping.price ?? null } : null,
    history: (Array.isArray(o?.statuses) ? o.statuses : []).slice(-5).map((s: any) => ({ status: s?.status_option_title, at: s?.created_at })),
  };
}

const added = new Map<string, { at: number; result: unknown }>();
const tokenOf = (credentials: Record<string, any>) => String(credentials.apiToken ?? credentials.token ?? "").trim();
const idOk = (v: unknown) => /^[\w-]{1,40}$/.test(String(v ?? "").trim());

export const KonimboAdapter: ProviderAdapter & { __fetch?: FetchLike; __redis?: any } = {
  slug: "konimbo",
  tools: () => TOOLS,
  /** The connect check (both connect routes): one item read with the token. */
  async validate({ credentials }) {
    const r = await testKonimboConnection(credentials, KonimboAdapter.__fetch, KonimboAdapter.__redis);
    if (r.ok) return { ok: true };
    return r.error === "invalid_token"
      ? { ok: false, code: "CREDENTIALS_INVALID", error: "The API token is not right." }
      : { ok: false, code: "CONNECTION_FAILED", error: "The store did not answer as expected." };
  },
  async execute({ ctx, toolName, args, credentials, config }) {
    const token = tokenOf(credentials);
    const o = { fetch: KonimboAdapter.__fetch, redis: KonimboAdapter.__redis };
    const storeUrl = typeof config?.storeUrl === "string" ? config.storeUrl : null;
    // The dispatcher passes the bare name ("list_recent_deliveries"); a prefixed one is accepted too (2026-11-30: every
    // call failed with "unknown tool", the cases were written prefixed).
    switch (String(toolName).replace(/^konimbo\./, "")) {
      case "search_items": {
        const query = String(args.query ?? "").trim();
        if (!query) throw new Error("konimbo_400: query is required");
        const found = await searchKonimboCatalog(ctx.tenantId, query, {
          minPrice: Number(args.min_price) || undefined, maxPrice: Number(args.max_price) || undefined, inStockOnly: args.in_stock_only === true, storeUrl,
        }, o.redis);
        return { count: found.length, items: found.slice(0, 8) };
      }
      case "get_item": {
        if (!idOk(args.item_id)) throw new Error("konimbo_400: item_id is required");
        const { data } = await konimboRequest("GET", `/items/${encodeURIComponent(String(args.item_id).trim())}`, token, o);
        const item = compactItem(data, storeUrl);
        // Fresher than the catalogue: kept there too.
        if (item) await upsertKonimboItems(ctx.tenantId, [data], o.redis).catch(() => undefined);
        return item ?? { found: false };
      }
      case "get_order": {
        if (!idOk(args.order_id)) throw new Error("konimbo_400: order_id is required");
        const { data } = await konimboRequest("GET", `/orders/${encodeURIComponent(String(args.order_id).trim())}`, token, o);
        return compactOrder(data);
      }
      case "add_order_status": {
        if (!idOk(args.order_id) || !String(args.status ?? "").trim()) throw new Error("konimbo_400: order_id and status are required");
        const key = idempotencyKey({ tenantId: ctx.tenantId, conversationId: ctx.conversationId ?? null, toolName, args } as any);
        const prev = added.get(key);
        if (prev && Date.now() - prev.at < 10 * 60_000) return prev.result;
        const statuses = [{ status_option_title: String(args.status).trim().slice(0, 80), username: "GOTCHA", comment: String(args.comment ?? "").slice(0, 300) }];
        const { data } = await konimboRequest("PUT", `/orders/${encodeURIComponent(String(args.order_id).trim())}`, token, { ...o, body: { order: { statuses } } });
        const result = { updated: true, order: data ? compactOrder(data) : null };
        added.set(key, { at: Date.now(), result });
        return result;
      }
      default:
        throw new Error(`konimbo_404: unknown tool ${toolName}`);
    }
  },
};

/** The connect probe: one item read with the token (the cheapest authenticated call). */
export async function testKonimboConnection(credentials: Record<string, any>, f?: FetchLike, redis?: any): Promise<{ ok: boolean; error?: string }> {
  try {
    await konimboRequest("GET", "/items", tokenOf(credentials), { query: { attributes: "id" }, fetch: f, redis });
    return { ok: true };
  } catch (e: any) {
    const m = String(e?.message ?? e);
    return { ok: false, error: /konimbo_401/.test(m) ? "invalid_token" : m.slice(0, 200) };
  }
}

registerAdapter(KonimboAdapter);
