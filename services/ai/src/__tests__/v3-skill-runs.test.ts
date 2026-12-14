/**
 * v3 writes skill runs (2026-12-14, Clients Onboarding bug 2): the playbook respond.skill names goes through the same
 * decision and recording as legacy. Fake deps; the real decideSkillTurn.
 */
import { describe, it, expect, vi } from "vitest";

vi.mock("../services/skill-runtime.service", async (importOriginal) => {
  const actual: any = await importOriginal();
  return { ...actual, loadSkillContext: vi.fn(), applySkillDecision: vi.fn(), settleSkillRun: vi.fn() };
});

import { recordV3SkillRun, matchedSkillId, v3TurnCalls } from "../services/reply-engine/v3/skill-runs";

const cand = (id: string, name: string): any => ({
  id, name, situation: null, whenToUse: null, examples: [], exclusions: [], steps: [{ id: "s1", title: "Open the return", tools: ["woocommerce.create_return"] }],
  rules: [], requiredInfo: [], version: 1, mode: "on", order: 0,
});
const RETURNS = cand("sk-ret", "Returns");
const skills: any[] = [
  { name: "role_support", whenToUse: "", source: "role", render: () => "" },
  { name: "Returns", whenToUse: "", source: "business", candidate: RETURNS, render: () => "" },
  { name: "size_help", whenToUse: "", source: "starter", render: () => "" },
];

function deps(ctx: any) {
  const applied: any[] = [];
  const settled: any[] = [];
  return {
    applied, settled,
    d: {
      load: async () => ctx,
      apply: async (_t: string, _c: string, _a: string, dec: any) => { applied.push(dec); return dec.active ? dec.active.runId ?? "run-new" : null; },
      settle: (async (o: any) => { settled.push(o); return { status: "active", currentStepId: null }; }) as any,
    },
  };
}
const base = { tenantId: "T", conversationId: "C", aiAgentId: "A", skills, records: [] as any[], surface: ["woocommerce.create_return"], handedOver: false };

describe("v3 skill runs", () => {
  it("★ the playbook the reply names starts a run and is settled with the turn's tool calls", async () => {
    const { d, applied, settled } = deps({ candidates: [RETURNS], openRun: null, noSkillPolicy: "x" });
    const id = await recordV3SkillRun({ ...base, named: "Returns", records: [{ tool: "woocommerce.create_return", outcome: "ok" }] }, d);
    expect(id).toBe("run-new");
    expect(applied[0]).toMatchObject({ starts: true, active: { skill: { id: "sk-ret" } } });
    expect(settled[0]).toMatchObject({ runId: "run-new", escalatedThisTurn: false, turnCalls: [{ tool: "woocommerce.create_return", decision: "executed", ok: true }] });
  });

  it("a hand-over turn settles the run as handed over", async () => {
    const { d, settled } = deps({ candidates: [RETURNS], openRun: null, noSkillPolicy: "x" });
    await recordV3SkillRun({ ...base, named: "returns", handedOver: true }, d);
    expect(settled[0].escalatedThisTurn).toBe(true);
  });

  it("no business skills and no open run: nothing is recorded", async () => {
    const { d, applied } = deps({ candidates: [], openRun: null, noSkillPolicy: "x" });
    expect(await recordV3SkillRun({ ...base, named: "role_support" }, d)).toBeNull();
    expect(applied).toEqual([]);
  });

  it("an open run stays when respond said nothing, and a turn naming none counts as missed", async () => {
    const open = { id: "run-1", skillId: "sk-ret", skillVersion: 1, mode: "on", currentStepId: "s1", missedTurns: 0, startedAt: new Date() };
    const a = deps({ candidates: [RETURNS], openRun: open, noSkillPolicy: "x" });
    await recordV3SkillRun({ ...base, named: undefined }, a.d);
    expect(a.applied[0]).toMatchObject({ starts: false, active: { runId: "run-1", missedTurns: 0 } });
    const b = deps({ candidates: [RETURNS], openRun: open, noSkillPolicy: "x" });
    await recordV3SkillRun({ ...base, named: null }, b.d);
    expect(b.applied[0]).toMatchObject({ starts: false, active: { runId: "run-1", missedTurns: 1 } });
  });

  it("only business skills match: a role or starter playbook name is none", () => {
    expect(matchedSkillId(skills, "Returns")).toBe("sk-ret");
    expect(matchedSkillId(skills, "size_help")).toBeNull();
    expect(matchedSkillId(skills, "role_support")).toBeNull();
    expect(matchedSkillId(skills, undefined)).toBeUndefined();
    expect(matchedSkillId(skills, "  ")).toBeNull();
  });

  it("v3's tool outcomes read as the run's trace reads them", () => {
    expect(v3TurnCalls([
      { tool: "a", outcome: "ok" }, { tool: "b", outcome: "error" }, { tool: "c", outcome: "approval" },
      { tool: "d", outcome: "denied" }, { tool: "e", outcome: "simulated" },
    ])).toEqual([
      { tool: "a", decision: "executed", ok: true }, { tool: "b", decision: "executed", ok: false },
      { tool: "c", decision: "awaiting_approval", ok: false }, { tool: "d", decision: "denied", ok: false },
      { tool: "e", decision: "simulated", ok: true },
    ]);
  });
});
