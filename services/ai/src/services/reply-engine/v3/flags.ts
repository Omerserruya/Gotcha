import { v3Enabled as sharedV3Enabled } from "@chatcenter/shared/src/lib/v3-turn";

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
    micro: String(env.ENGINE_V3_MICRO_MODEL || "").trim() || "gpt-5-nano",
  };
}
