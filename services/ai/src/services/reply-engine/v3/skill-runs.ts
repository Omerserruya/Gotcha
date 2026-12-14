/**
 * Skill runs for v3 (2026-12-14, Clients Onboarding bug 2: v3 never wrote skill_runs, so the skills screen, its
 * analytics and the "done in this conversation" guard saw nothing once a tenant moved to v3).
 *
 * The legacy path asks a judgement which skill fits; v3 has no such call. Its signal is the model's own: `respond.skill`
 * names the playbook the reply followed. That name goes through the SAME decision and recording as legacy
 * (skill-runtime.service: decideSkillTurn, applySkillDecision, settleSkillRun), so a run starts, stays, ends on a topic
 * change or a hand-over, and completes by its tool steps exactly as it does there. Recording only: the reply is never
 * shaped by it, and it runs after the turn, off its time.
 */
import {
  loadSkillContext,
  decideSkillTurn,
  applySkillDecision,
  settleSkillRun,
  type SkillContext,
  type SkillTurnDecision,
  type TurnToolCall,
} from "../../skill-runtime.service";
import { findSkill, type EngineSkill } from "../skills";

export interface SkillRunDeps {
  load: (tenantId: string, aiAgentId: string, conversationId: string) => Promise<SkillContext | null>;
  apply: (tenantId: string, conversationId: string, aiAgentId: string, d: SkillTurnDecision) => Promise<string | null>;
  settle: typeof settleSkillRun;
}

export const liveSkillRunDeps: SkillRunDeps = { load: loadSkillContext, apply: applySkillDecision, settle: settleSkillRun };

/** v3's tool records in the shape the run's trace reads (skill-runtime outcomeOfCall). */
export function v3TurnCalls(records: Array<{ tool: string; outcome?: string; decision?: string }>): TurnToolCall[] {
  return records.map((r) => {
    const o = String(r.outcome ?? r.decision ?? "");
    if (o === "approval") return { tool: r.tool, decision: "awaiting_approval", ok: false };
    if (o === "denied") return { tool: r.tool, decision: "denied", ok: false };
    if (o === "simulated") return { tool: r.tool, decision: "simulated", ok: true };
    return { tool: r.tool, decision: "executed", ok: o === "ok" };
  });
}

/**
 * The model's pick as the decision reads it: undefined when respond said nothing (the open run stays, as legacy's "no
 * judgement"), the business skill's id when the name is one of the employee's business skills, else null (a missed
 * turn: twice in a row ends an open run). A role or starter playbook is not a business skill and records nothing.
 */
export function matchedSkillId(skills: EngineSkill[], named: unknown): string | null | undefined {
  if (named === undefined) return undefined;
  if (named === null || !String(named).trim()) return null;
  const s = findSkill(skills.filter((k) => k.source === "business"), named);
  return s?.candidate?.id ?? null;
}

export async function recordV3SkillRun(
  a: {
    tenantId: string;
    conversationId: string;
    aiAgentId: string;
    skills: EngineSkill[];
    named: unknown;
    records: Array<{ tool: string; outcome?: string; decision?: string }>;
    surface: string[];
    handedOver: boolean;
  },
  deps: SkillRunDeps = liveSkillRunDeps,
): Promise<string | null> {
  const ctx = await deps.load(a.tenantId, a.aiAgentId, a.conversationId);
  if (!ctx || (!ctx.candidates.length && !ctx.openRun)) return null;
  const decision = decideSkillTurn(ctx, matchedSkillId(a.skills, a.named));
  const runId = await deps.apply(a.tenantId, a.conversationId, a.aiAgentId, decision);
  if (!runId || !decision.active) return runId;
  await deps.settle({
    tenantId: a.tenantId,
    conversationId: a.conversationId,
    aiAgentId: a.aiAgentId,
    runId,
    skill: decision.active.skill,
    surface: a.surface,
    escalatedThisTurn: a.handedOver,
    turnCalls: v3TurnCalls(a.records),
  });
  return runId;
}
