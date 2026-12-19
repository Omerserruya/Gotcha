import { getRedis } from "@chatcenter/shared/src/lib/redis";

/**
 * The shadow's own daily spend cap per tenant (Supervisor 12-19: the 11.11 replay once cut live AI through the daily
 * cap). Shadow calls are platform-paid (platformPaidScope), so they never count against the tenant's AI units or its
 * daily token cap; THIS counter bounds what the platform spends on a tenant's shadow.
 *
 * Counted in model tokens (input + output) per tenant per Israel day, in Redis (v4:shadow:<tenant>:<YYYY-MM-DD>,
 * 48 h TTL). A turn starts only while the counter is under ENGINE_V4_SHADOW_DAILY_TOKENS (default 300000); the turn's
 * tokens are added when it ends. Redis down: the shadow does not run (fail closed).
 */
export function shadowDailyTokens(env: NodeJS.ProcessEnv = process.env): number {
  const raw = String(env.ENGINE_V4_SHADOW_DAILY_TOKENS ?? "").trim();
  if (!raw) return 300_000; // blank = the default, never 0 (a compose `${X:-}` line passes "")
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : 300_000;
}

export function ilDay(now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jerusalem", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

const key = (tenantId: string, now: Date) => `v4:shadow:${tenantId}:${ilDay(now)}`;
const bounded = <T>(p: Promise<T>, fallback: T, ms = 1000): Promise<T> =>
  Promise.race([p.catch(() => fallback), new Promise<T>((r) => setTimeout(() => r(fallback), ms).unref?.())]);

export interface ShadowBudget {
  /** May a shadow turn start for this tenant now? */
  allow: (tenantId: string, now?: Date) => Promise<{ ok: boolean; used: number; cap: number }>;
  /** Add a finished turn's tokens. */
  spend: (tenantId: string, tokens: number, now?: Date) => Promise<void>;
}

export const redisShadowBudget: ShadowBudget = {
  async allow(tenantId, now = new Date()) {
    const cap = shadowDailyTokens();
    if (cap <= 0) return { ok: false, used: 0, cap };
    const raw = await bounded(getRedis().get(key(tenantId, now)), "__down__" as string | null);
    if (raw === "__down__") return { ok: false, used: -1, cap };
    const used = Number(raw ?? 0) || 0;
    return { ok: used < cap, used, cap };
  },
  async spend(tenantId, tokens, now = new Date()) {
    if (!(tokens > 0)) return;
    const k = key(tenantId, now);
    await bounded((async () => { await getRedis().incrby(k, Math.round(tokens)); await getRedis().expire(k, 48 * 3600); })(), undefined);
  },
};
