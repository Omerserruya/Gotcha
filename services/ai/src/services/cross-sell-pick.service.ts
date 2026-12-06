/**
 * Cross-sell, the AI's pick (2026-11-24, Omer: the add-ons "throw random products in the air"). When the store links
 * nothing to the added product (cross_sells / upsell_ids), a small model chooses, from a bounded list of the store's own
 * in-stock candidates, the ones that are used WITH that product: an accessory, a refill, a complement. Never a substitute,
 * never something unrelated; none fits is none.
 *
 * - Only ids from the candidate list count; anything else the model returns is dropped.
 * - Hard timeout CROSS_SELL_PICK_TIMEOUT_MS; a failure or a timeout returns null (the caller's fallback), never throws.
 * - One answer per (tenant, product, language) for a day in Redis (an empty answer too), so a busy product costs one call.
 * - Logged like every AI call (generateResponse, metadata.type "cross_sell_pick").
 * - Runs only after the add-to-cart answer went out (offerCrossSellAfterCart), so the confirmation never waits on it.
 */
import { getRedis } from "@chatcenter/shared";
import { generateResponse } from "./ai.service";
import { v3Models } from "./reply-engine/v3/flags";

export const CROSS_SELL_PICK_TIMEOUT_MS = 2000;
export const CROSS_SELL_PICK_TTL_SECONDS = 24 * 60 * 60;
export const CROSS_SELL_PICK_MAX = 3;
export const CROSS_SELL_CANDIDATES_MAX = 40;

export interface PickProduct { id: string; name: string; categories: string[]; short?: string }
export interface PickInput { tenantId: string; anchor: PickProduct; candidates: PickProduct[]; lang: string }
export interface PickResult { ids: string[]; source: "ai" | "cache" }
export interface PickDeps {
  generate?: typeof generateResponse;
  redis?: { get(k: string): Promise<string | null>; set(k: string, v: string, mode: "EX", ttl: number): Promise<unknown> };
  model?: string;
  timeoutMs?: number;
}

export const pickCacheKey = (tenantId: string, productId: string, lang: string) => `cross-sell:pick:v1:${tenantId}:${productId}:${lang || "-"}`;

const clip = (s: unknown, n: number) => String(s ?? "").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim().slice(0, n);

export function pickPrompt(i: PickInput): Array<{ role: "system" | "user"; content: string }> {
  const line = (p: PickProduct) => `${p.id} | ${clip(p.name, 80)} | ${p.categories.map((c) => clip(c, 30)).join(", ") || "-"}`;
  return [
    {
      role: "system",
      content: [
        "You choose add-on products for an online store's chat, right after the customer added one product to the cart.",
        `Pick up to ${CROSS_SELL_PICK_MAX} products from the CANDIDATES that are used together with the added product: an accessory for it, a refill or a part for it, or a product that completes it.`,
        "Never another product of the same kind (a substitute), never something unrelated to it. When none of the candidates is really used with it, return an empty list.",
        "Use only ids from the candidates list. Answer with JSON only: {\"items\":[{\"id\":\"<candidate id>\",\"reason\":\"<one short line>\"}]}",
      ].join("\n"),
    },
    {
      role: "user",
      content: [
        `ADDED: ${line(i.anchor)}${i.anchor.short ? `\n${clip(i.anchor.short, 300)}` : ""}`,
        "CANDIDATES (id | name | categories):",
        ...i.candidates.slice(0, CROSS_SELL_CANDIDATES_MAX).map(line),
      ].join("\n"),
    },
  ];
}

/** The model's ids, only those in the candidate list, in its order, each once, capped. */
export function validPicks(raw: unknown, candidates: PickProduct[]): string[] {
  const allowed = new Set(candidates.map((c) => c.id));
  let items: any[] = [];
  try {
    const v = typeof raw === "string" ? JSON.parse(raw) : raw;
    items = Array.isArray((v as any)?.items) ? (v as any).items : Array.isArray(v) ? (v as any[]) : [];
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const it of items) {
    const id = String((it && typeof it === "object" ? it.id : it) ?? "").trim();
    if (allowed.has(id) && !out.includes(id)) out.push(id);
    if (out.length >= CROSS_SELL_PICK_MAX) break;
  }
  return out;
}

/** The related candidates, from the cache or one bounded model call; null when the call failed or ran out of time. */
export async function aiRelatedPick(i: PickInput, deps: PickDeps = {}): Promise<PickResult | null> {
  if (!i.candidates.length) return { ids: [], source: "ai" };
  const redis = deps.redis ?? (getRedis() as any);
  const key = pickCacheKey(i.tenantId, i.anchor.id, i.lang);
  try {
    const hit = await redis.get(key);
    if (hit != null) {
      const cached: string[] = JSON.parse(hit);
      // The cache is per product; this conversation's candidates may leave some out (already chosen, shown).
      const here = new Set(i.candidates.map((c) => c.id));
      return { ids: (Array.isArray(cached) ? cached : []).map(String).filter((id) => here.has(id)), source: "cache" };
    }
  } catch { /* no cache: ask */ }
  try {
    const r = await (deps.generate ?? generateResponse)({
      tenantId: i.tenantId,
      model: deps.model ?? (String(process.env.CROSS_SELL_PICK_MODEL || "").trim() || v3Models("").micro),
      messages: pickPrompt(i),
      responseFormat: { type: "json_object" },
      maxTokens: 400,
      reasoningEffort: "minimal",
      signal: AbortSignal.timeout(deps.timeoutMs ?? CROSS_SELL_PICK_TIMEOUT_MS),
      metadata: { type: "cross_sell_pick", productId: i.anchor.id },
    } as any);
    const ids = validPicks((r as any)?.content, i.candidates);
    await Promise.resolve(redis.set(key, JSON.stringify(ids), "EX", CROSS_SELL_PICK_TTL_SECONDS)).catch(() => undefined);
    return { ids, source: "ai" };
  } catch (err) {
    console.warn(`[cross-sell] pick failed tenant=${i.tenantId} product=${i.anchor.id}: ${String((err as Error)?.name ?? "")} ${String((err as Error)?.message ?? err).slice(0, 120)}`);
    return null;
  }
}
