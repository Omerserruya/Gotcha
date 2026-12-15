/** The late-match follow-up (2026-12-15, Instagram-Team contract): one try, a busy lock drops it, never a hand-over. */
import { describe, it, expect, vi } from "vitest";
vi.mock("@chatcenter/shared", () => ({
  acquireConversationLock: vi.fn(), releaseConversationLock: vi.fn(), getInternalServiceKey: () => "k",
  v3Enabled: (t: string, env: any) => !String(env?.ENGINE_V3_EXCLUDE ?? "").split(",").includes(t),
}));
import { runLateMatchJob, lateMatchEnabled, lateTurnId, type LateMatchEffects } from "../workers/v3-late-match";

const JOB = { tenantId: "T", conversationId: "C", aiAgentId: "A", turnId: "turn1", pictureMessageId: "pic9" };
function fx(o: Partial<LateMatchEffects> = {}) {
  const calls = { outbox: [] as any[], unlock: 0, lockTtl: 0, logs: [] as string[] };
  const f: LateMatchEffects = {
    stillOurs: async () => true,
    lock: async (_c, _o, ttl) => { calls.lockTtl = ttl; return true; },
    unlock: async () => { calls.unlock++; },
    ask: async () => ({ reply: "מצאתי! זה הדגם", structuredMessages: [{ messageType: "card", body: "", metadata: { id: 1 } }] }),
    writeOutbox: async (a) => { calls.outbox.push(a); return "out1"; },
    timeoutMs: () => 40_000,
    log: (l) => calls.logs.push(l),
    ...o,
  };
  return { f, calls };
}

describe("★ the late-match job", () => {
  it("sends the reply as a v3 reply under late-<picture>, the cards on its row, and releases the lock", async () => {
    const { f, calls } = fx();
    expect(await runLateMatchJob(JOB, f)).toBe("sent");
    expect(calls.outbox).toEqual([expect.objectContaining({ turnId: "late-pic9", body: "מצאתי! זה הדגם", part: 0, metadata: expect.objectContaining({ engine: "v3", turnId: "late-pic9", v3Cards: [{ messageType: "card", body: "", metadata: { id: 1 } }], lateMatch: { pictureMessageId: "pic9", afterTurnId: "turn1" } }) })]);
    expect(calls.unlock).toBe(1);
    expect(calls.lockTtl).toBe(50_000);
    expect(lateTurnId("pic9")).toBe("late-pic9");
  });
  it("not the AI's: dropped before the lock", async () => {
    const lock = vi.fn(async () => true);
    const { f, calls } = fx({ stillOurs: async () => false, lock });
    expect(await runLateMatchJob(JOB, f)).toBe("not_ours");
    expect(lock).not.toHaveBeenCalled();
    expect(calls.outbox).toEqual([]);
  });
  it("a busy lock: dropped, no call", async () => {
    const ask = vi.fn();
    const { f, calls } = fx({ lock: async () => false, ask });
    expect(await runLateMatchJob(JOB, f)).toBe("busy");
    expect(ask).not.toHaveBeenCalled();
    expect(calls.unlock).toBe(0);
  });
  it("send:false, an error, or no text: nothing sent, the lock released, no retry", async () => {
    for (const [ask, out] of [
      [async () => ({ send: false, why: "already named" }), "declined"],
      [async () => { throw new Error("timeout"); }, "failed"],
      [async () => ({ reply: null, structuredMessages: [{ messageType: "card", body: "", metadata: {} }] }), "nothing"],
      [async () => ({ reply: "  " }), "nothing"],
    ] as const) {
      const { f, calls } = fx({ ask: ask as any });
      expect(await runLateMatchJob(JOB, f)).toBe(out);
      expect(calls.outbox).toEqual([]);
      expect(calls.unlock).toBe(1);
    }
  });
});

describe("★ the gate", () => {
  it("off unless ENGINE_V3_LATE_MATCH is on or lists the tenant; never for a tenant off v3", () => {
    expect(lateMatchEnabled("T", {} as any)).toBe(false);
    expect(lateMatchEnabled("T", { ENGINE_V3_LATE_MATCH: "off" } as any)).toBe(false);
    expect(lateMatchEnabled("T", { ENGINE_V3_LATE_MATCH: "on" } as any)).toBe(true);
    expect(lateMatchEnabled("T", { ENGINE_V3_LATE_MATCH: "X,T" } as any)).toBe(true);
    expect(lateMatchEnabled("T", { ENGINE_V3_LATE_MATCH: "X" } as any)).toBe(false);
    expect(lateMatchEnabled("T", { ENGINE_V3_LATE_MATCH: "on", ENGINE_V3_EXCLUDE: "T" } as any)).toBe(false);
  });
});
