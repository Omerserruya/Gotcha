/** The team question line (2026-12-15, Instagram-Team contract): a system line, the team alert, an audit row; never a hand-over. */
import { describe, it, expect, vi } from "vitest";
vi.mock("./../services/notifications-emit", () => ({ emitEscalated: vi.fn() }));
import { alertTeamQuestion, DEDUPE_WINDOW_MS, teamQuestionText } from "../services/team-question-alert";

function db(existing: any[] = []) {
  const rows: any[] = [...existing];
  return {
    rows,
    conversation: { findFirst: vi.fn(async () => ({ channel: "INSTAGRAM" })), update: vi.fn(async (a: any) => a) },
    message: {
      findMany: vi.fn(async ({ where }: any) => rows.filter((r) => r.createdAt >= where.createdAt.gte)),
      create: vi.fn(async ({ data }: any) => { rows.push(data); return { id: `m${rows.length}`, ...data }; }),
    },
    auditLog: { create: vi.fn(async () => ({})) },
  };
}
const A = { tenantId: "T", conversationId: "C", question: "Does it come in 44?", aiAgentId: "AG", engine: "v3" };

describe("★ alertTeamQuestion", () => {
  it("a system line with the question, the team alert, the audit row; never assigned or handed over", async () => {
    const d = db(); const emit = vi.fn(); const publish = vi.fn(async () => {});
    expect(await alertTeamQuestion(A, { db: d, emit, publish, now: () => 1_000_000_000 })).toBe(true);
    expect(d.rows[0]).toMatchObject({ messageType: "system", body: "", metadata: { systemEvent: "team_question", teamQuestion: "Does it come in 44?", engine: "v3" } });
    expect(emit).toHaveBeenCalledWith({ tenantId: "T", conversationId: "C", agentId: "AG", reason: "team_question", summary: "Does it come in 44?" });
    const updated = (d.conversation.update.mock.calls as any[]).map((c) => c[0].data);
    expect(updated).toEqual([{ lastMessageAt: expect.any(Date) }]);
    expect(JSON.stringify(updated)).not.toMatch(/assigned|WAITING|isHandedOver|handledBy/);
    expect(publish).toHaveBeenCalledWith(expect.objectContaining({ event: "message:new" }));
    expect(publish).toHaveBeenCalledWith(expect.objectContaining({ event: "conversation:updated", data: expect.objectContaining({ teamQuestion: true }) }));
    expect(d.auditLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({ action: "ai.team_question", targetId: "C" }) });
  });

  it("the same question within 30 minutes adds no line; another question, or after the window, does", async () => {
    const t = 1_000_000_000;
    const d = db([{ createdAt: new Date(t - 60_000), metadata: { systemEvent: "team_question", teamQuestion: "does it come in 44?" } }]);
    const emit = vi.fn(); const publish = vi.fn(async () => {});
    expect(await alertTeamQuestion(A, { db: d, emit, publish, now: () => t })).toBe(false);
    expect(await alertTeamQuestion({ ...A, question: "Is there a store in Haifa?" }, { db: d, emit, publish, now: () => t })).toBe(true);
    expect(await alertTeamQuestion(A, { db: d, emit, publish, now: () => t + DEDUPE_WINDOW_MS })).toBe(true);
    expect(emit).toHaveBeenCalledTimes(2);
  });

  it("an empty question or a missing conversation does nothing", async () => {
    const d = db(); const emit = vi.fn();
    expect(await alertTeamQuestion({ ...A, question: "  " }, { db: d, emit, publish: vi.fn(async () => {}), now: () => 1 })).toBe(false);
    d.conversation.findFirst.mockResolvedValueOnce(null as any);
    expect(await alertTeamQuestion(A, { db: d, emit, publish: vi.fn(async () => {}), now: () => 1 })).toBe(false);
    expect(emit).not.toHaveBeenCalled();
  });

  it("reads teamAsk as a string or an object", () => {
    expect(teamQuestionText(" q? ")).toBe("q?");
    expect(teamQuestionText({ question: "a" })).toBe("a");
    expect(teamQuestionText({ text: "b" })).toBe("b");
    expect(teamQuestionText(null)).toBe("");
  });
});
