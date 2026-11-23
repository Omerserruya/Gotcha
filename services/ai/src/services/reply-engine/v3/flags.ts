/**
 * Reply engine v3 switch (2026-11-23, Omer): per tenant, ENGINE_V3_TENANTS (comma-separated tenant ids). Explicit ids
 * only: empty, unset or "*" is off for everyone, so a missing variable can never turn v3 on. Off means today's path.
 */
export function v3Enabled(tenantId: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const ids = String(env.ENGINE_V3_TENANTS ?? "").split(",").map((s) => s.trim()).filter((s) => s && s !== "*");
  return !!tenantId && ids.includes(tenantId);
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
  return Number.isFinite(n) && n >= 100 && n <= 10000 ? n : 1200;
}

export function v3Models(fallbackMain: string, env: NodeJS.ProcessEnv = process.env): { main: string; micro: string } {
  return {
    main: String(env.ENGINE_V3_MODEL || env.REPLY_ENGINE_MODEL || "").trim() || fallbackMain,
    // Not OPENAI_MICRO_MODEL: dev sets that to gpt-6-luna, which is no small model (checked 2026-11-23: gpt-5-nano
    // answers "היי" in Hebrew in under 1 s with minimal effort).
    micro: String(env.ENGINE_V3_MICRO_MODEL || "").trim() || "gpt-5-nano",
  };
}
