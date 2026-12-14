import { v3Enabled as sharedV3Enabled } from "@chatcenter/shared/src/lib/v3-turn";
import { PLATFORM_MICRO_MODEL, liveModelOr } from "@chatcenter/shared/src/lib/platform-models";

/**
 * Reply engine v3 switch: the shared rule (packages/shared lib/v3-turn.ts), one for ai and incoming-worker. Since
 * 2026-11-29 (Omer) v3 is every tenant's engine unless ENGINE_V3_EXCLUDE lists it ("*" = off for everyone).
 */
export function v3Enabled(tenantId: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return sharedV3Enabled(tenantId, env);
}

export type TaskType = "simple" | "fit" | "action";

/** The task budget by type: model calls and wall time (the doc's component 4). Over it: a hand-over. */
export const TASK_BUDGET: Record<TaskType, { calls: number; ms: number }> = {
  simple: { calls: 1, ms: 3000 },
  fit: { calls: 2, ms: 5000 },
  action: { calls: 4, ms: 10000 },
};

/** Each prefetch part's own timeout: a part that is late is simply left out. */
export function prefetchTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.ENGINE_V3_PREFETCH_MS);
  return Number.isFinite(n) && n >= 100 && n <= 10000 ? n : 2500;
}

export function v3Models(fallbackMain: string, env: NodeJS.ProcessEnv = process.env): { main: string; micro: string } {
  return {
    main: String(env.ENGINE_V3_MODEL || env.REPLY_ENGINE_MODEL || "").trim() || fallbackMain,
    // Not OPENAI_MICRO_MODEL: dev sets that to gpt-6-luna, which is no small model (checked 2026-11-23: gpt-5-nano
    // answers "היי" in Hebrew in under 1 s with minimal effort).
    // gpt-5-nano was retired 2026-12-11 (every micro call 404ed, greetings handed over): a retired or empty id
    // takes the platform micro model.
    micro: liveModelOr(env.ENGINE_V3_MICRO_MODEL, PLATFORM_MICRO_MODEL),
  };
}

/**
 * How long a product, stock or category ask waits for the store (2026-12-02, Omer: "שיחכה לתשובה": a slower correct
 * answer beats a fast guess; Amazonas' store answers in 1.7-2.7 s and the 2.5 s bound left the list out). The product
 * read and the product in focus wait this long; the knowledge keeps the general bound.
 */
export function productWaitMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.ENGINE_V3_PRODUCT_WAIT_MS);
  return Number.isFinite(n) && n >= 500 && n <= 15000 ? n : 8000;
}
