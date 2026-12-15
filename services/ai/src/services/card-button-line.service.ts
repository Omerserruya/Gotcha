/**
 * The button line of a product card (Instagram plan, cards, Omer 2026-12-14): no fixed label. Each card's button is a
 * short line in the employee's brand voice, made from the product's title ("מכנסי נטה נייבי 💙").
 *
 * - At most 20 characters (Meta's button limit): a longer line is not cut, the card falls back to its title cut to 20.
 * - An emoji only when the business's learned voice uses them.
 * - No facts: a line with a digit, a currency or a percent falls back too; price and stock stay in the card's subtitle,
 *   from the live store read.
 * - One model call for all the products not yet cached; a line is cached per tenant and product (and its title, so a
 *   renamed product gets a new one). A fallback is never cached: the next card tries again.
 */
import crypto from "crypto";
import { prisma as defaultPrisma, getRedis } from "@chatcenter/shared";
import { generateResponse } from "./ai.service";
import { voiceWithoutExamples, voiceEmojiShare } from "./historical-intelligence/voice-examples";

export const CARD_LINE_AI_TYPE = "card_button_line";
export const CARD_LINE_MAX = 20;
const CACHE_TTL_S = 30 * 24 * 3600;
const MODEL_TIMEOUT_MS = 5000;

export interface CardLineProduct { productId: string; title: string }

export interface CardLineDeps {
  redis?: any;
  db?: any;
  model?: (args: { tenantId: string; system: string; user: string }) => Promise<string>;
}

const EMOJI = /[\p{Extended_Pictographic}\u{1F3FB}-\u{1F3FF}‍️]/gu;
const FACTS = /[0-9₪$€£%]/;
const DASHES = /[‐-―−-]/g;

const chars = (s: string) => Array.from(s);

/** The title cut to 20, by code point. */
export function fallbackLine(title: string): string {
  return chars(String(title ?? "").replace(/\s+/g, " ").trim()).slice(0, CARD_LINE_MAX).join("").trim();
}

/** A model's line as it may go on the button, or null (the card then uses its fallback). */
export function acceptLine(raw: unknown, emojiAllowed: boolean): string | null {
  if (typeof raw !== "string") return null;
  let s = raw.replace(DASHES, " ").replace(/["“”׳״]/g, "").replace(/\s+/g, " ").trim();
  if (!emojiAllowed) s = s.replace(EMOJI, "").replace(/\s+/g, " ").trim();
  if (!s || FACTS.test(s)) return null;
  return chars(s).length <= CARD_LINE_MAX ? s : null;
}

const cacheKey = (tenantId: string, p: CardLineProduct) =>
  `card:btn:${tenantId}:${p.productId}:${crypto.createHash("sha256").update(p.title).digest("hex").slice(0, 12)}`;

export function lineSystemPrompt(voice: string | null, emojiAllowed: boolean): string {
  return [
    "You write the text of a product card's button for an online store, one per product.",
    `Each is at most ${CARD_LINE_MAX} characters including spaces: a short, warm way to name the product, in the language of its title.`,
    "Only words: no price, no number, no size, no stock, no promise, no dash, no quotes.",
    emojiAllowed ? "At most one emoji, only where it fits the way this business writes." : "No emoji.",
    ...(voice ? [`How this business writes (follow its tone, never copy its sentences):\n${voice.slice(0, 1500)}`] : []),
    'Answer JSON only: {"lines": {"<product id>": "<text>"}}.',
  ].join("\n");
}

const defaultModel: NonNullable<CardLineDeps["model"]> = async ({ tenantId, system, user }) => {
  const r = await Promise.race([
    generateResponse({
      tenantId,
      model: process.env.CARD_LINE_MODEL || undefined,
      temperature: 0.4,
      maxTokens: 400,
      responseFormat: { type: "json_object" },
      metadata: { type: CARD_LINE_AI_TYPE },
      messages: [{ role: "system", content: system }, { role: "user", content: user }],
    } as any),
    new Promise<never>((_, rej) => setTimeout(() => rej(new Error("card_line_timeout")), MODEL_TIMEOUT_MS)),
  ]);
  return String((r as any)?.content ?? "");
};

/**
 * The button line for each product, by product id: cached, else made now, else the title cut to 20. Never throws.
 */
export async function cardButtonLines(tenantId: string, products: CardLineProduct[], deps: CardLineDeps = {}): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const list = products.filter((p) => p?.productId && String(p.title ?? "").trim()).map((p) => ({ productId: String(p.productId), title: String(p.title).trim() }));
  for (const p of list) out.set(p.productId, fallbackLine(p.title));
  if (!list.length) return out;

  const redis = deps.redis ?? getRedis();
  const cached = await Promise.all(list.map((p) => Promise.resolve(redis.get(cacheKey(tenantId, p))).catch(() => null)));
  const missing = list.filter((p, i) => {
    if (typeof cached[i] === "string" && cached[i]) { out.set(p.productId, cached[i] as string); return false; }
    return true;
  });
  if (!missing.length) return out;

  try {
    const db = deps.db ?? defaultPrisma;
    const profile = await db.businessProfile.findUnique({ where: { tenantId }, select: { observedVoice: true } }).catch(() => null);
    const share = voiceEmojiShare(profile?.observedVoice ?? null);
    const emojiAllowed = share != null && share > 0;
    const system = lineSystemPrompt(voiceWithoutExamples(profile?.observedVoice ?? null), emojiAllowed);
    const user = JSON.stringify({ products: missing.map((p) => ({ id: p.productId, title: p.title })) });
    const raw = await (deps.model ?? defaultModel)({ tenantId, system, user });
    const lines = (JSON.parse(raw)?.lines ?? {}) as Record<string, unknown>;
    for (const p of missing) {
      const line = acceptLine(lines[p.productId], emojiAllowed);
      if (!line) continue;
      out.set(p.productId, line);
      await Promise.resolve(redis.set(cacheKey(tenantId, p), line, "EX", CACHE_TTL_S)).catch(() => null);
    }
  } catch (err: any) {
    console.warn(`[card-button-line] tenant=${tenantId} products=${missing.length}: fallback to titles (${String(err?.message ?? err).slice(0, 80)})`);
  }
  return out;
}

// ─── Made ahead (Supervisor 2026-12-14): the first card already has its line ─────────────────────────────────────
//
// The hourly catalogue job (visual-describe) makes the lines of indexed products with a photo, for tenants that can
// show channel cards (a connected Instagram or Messenger account), so the 1.2 s live wait is only the fallback.
// Products already cached are skipped; at most CARD_LINE_BATCH per model call, and at most the daily cap of lines per
// tenant (the describe cap, VISUAL_DESCRIBE_DAILY_CAP), counted in Redis per day.

export const CARD_LINE_BATCH = 20;
export const CARD_LINE_CHANNELS = ["INSTAGRAM", "MESSENGER"] as const;

export interface PrecomputeResult { candidates: number; made: number; capped: boolean }

export async function precomputeCardLines(tenantId: string, cap: number, deps: CardLineDeps & { now?: () => number } = {}): Promise<PrecomputeResult> {
  const db = deps.db ?? defaultPrisma;
  const redis = deps.redis ?? getRedis();
  const rows: Array<{ productId: string; title: string }> = await db.productIndex.findMany({
    where: { tenantId, imageUrl: { not: null } },
    select: { productId: true, title: true },
    orderBy: { productId: "asc" },
  });
  const list = rows.filter((r) => r.productId && String(r.title ?? "").trim()).map((r) => ({ productId: String(r.productId), title: String(r.title).trim() }));
  const cached = await Promise.all(list.map((p) => Promise.resolve(redis.get(cacheKey(tenantId, p))).catch(() => null)));
  const todo = list.filter((_, i) => !cached[i]);
  const day = new Date(deps.now ? deps.now() : Date.now()).toISOString().slice(0, 10);
  const dayKey = `card:btn:day:${tenantId}:${day}`;
  let used = Number(await Promise.resolve(redis.get(dayKey)).catch(() => 0)) || 0;
  let made = 0;
  for (let i = 0; i < todo.length; i += CARD_LINE_BATCH) {
    const batch = todo.slice(i, i + CARD_LINE_BATCH);
    if (used + batch.length > cap) return { candidates: todo.length, made, capped: true };
    used += batch.length;
    await Promise.resolve(redis.set(dayKey, String(used), "EX", 2 * 24 * 3600)).catch(() => null);
    const out = await cardButtonLines(tenantId, batch, deps);
    made += batch.filter((p) => out.get(p.productId) !== fallbackLine(p.title)).length;
  }
  return { candidates: todo.length, made, capped: false };
}
