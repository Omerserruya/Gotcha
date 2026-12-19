import { runV4Turn, type V4Deps } from "./engine";
import { redisShadowBudget } from "./budget";
import type { V4Trace } from "./contract";

/**
 * The route seams. Shadow: detached, after v3 answered, bounded by the daily cap and by how many shadow turns this
 * process runs at once (ENGINE_V4_SHADOW_CONCURRENCY, default 3: a burst of traffic never queues work behind it).
 * A shadow turn never sends, never writes conversation state, and runs every tool sandboxed (lane "shadow").
 */
let inFlight = 0;
const concurrency = () => { const n = Number(process.env.ENGINE_V4_SHADOW_CONCURRENCY); return Number.isFinite(n) && n >= 1 && n <= 20 ? Math.round(n) : 3; };

export interface ShadowArgs {
  tenantId: string; conversationId: string; aiAgentId?: string; inboundIds: string[]; turnId?: string; v3: V4Trace["v3"];
}

export function runV4Shadow(a: ShadowArgs, deps: Partial<V4Deps> = {}): Promise<void> {
  const budget = deps.budget ?? redisShadowBudget;
  const go = async () => {
    if (inFlight >= concurrency()) { console.log(`[reply-engine:v4] shadow skipped tenant=${a.tenantId} conv=${a.conversationId}: busy`); return; }
    const b = await budget.allow(a.tenantId);
    if (!b.ok) { console.log(`[reply-engine:v4] shadow skipped tenant=${a.tenantId}: daily cap (${b.used}/${b.cap})`); return; }
    inFlight++;
    try {
      const r = await runV4Turn({ ...a, mode: "shadow" }, deps);
      console.log(`[reply-engine:v4] shadow conv=${a.conversationId} turn=${a.turnId ?? "-"} outcome=${r.trace.outcome} rule=${r.trace.policy.rule} ms=${r.trace.ms} audit=${r.auditId ?? "-"}`);
    } finally { inFlight--; }
  };
  // Never in the caller's way: errors are logged, never thrown.
  return go().catch((e) => console.warn(`[reply-engine:v4] shadow failed conv=${a.conversationId}: ${String(e?.message ?? e).slice(0, 160)}`));
}

export interface OnArgs { tenantId: string; conversationId: string; aiAgentId?: string; inboundIds: string[]; turnId?: string; signal?: AbortSignal }

/**
 * "on": v4 answers. Mapped onto the shape the v3 turn pipeline (incoming-worker) already reads: reply, handoff,
 * teamAsk (the owner question), no cards, no actions. The quiet close and the idle rule ride in v4: the worker reads
 * them when it learns v4 (not wired yet: "on" is for a tenant only after the eval gate and Omer's word).
 */
export async function runV4On(a: OnArgs, deps: Partial<V4Deps> = {}) {
  const r = await runV4Turn({ ...a, mode: "on" }, deps);
  if (r.trace.outcome === "aborted") throw Object.assign(new Error("v4 turn aborted"), { name: "AbortError" });
  if (r.trace.outcome === "error") throw new Error(`v4 turn failed: ${r.trace.error ?? "unknown"}`);
  return {
    reply: r.reply,
    claims: [],
    handoff: r.handoff ? { reason: r.handoff.reason } : null,
    ...(r.ownerQuestion ? { teamAsk: { question: r.ownerQuestion } } : {}),
    actions: [],
    structuredMessages: [],
    auditId: r.auditId,
    card: null,
    sideEffect: r.sideEffect,
    trace: r.trace,
    v4: { status: r.status, awaitingCustomer: r.awaitingCustomer, closeAfterMinutes: r.closeAfterMinutes },
  };
}
