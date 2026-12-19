import { describe, it, expect } from "vitest";
import { extractTurns, replayBudget, replayClock } from "../services/reply-engine/v4/replay";

const T0 = Date.parse("2026-12-14T08:00:00Z");
const at = (s: number) => new Date(T0 + s * 1000);
const msg = (id: string, direction: string, s: number, body: string | null, metadata: any = null) => ({ id, direction, body, createdAt: at(s), metadata });

// One conversation: an old-engine turn, two v3 turns (the second answers two messages, its reply in two
// messages), the System escalation marker, a person's reply, and a customer message no one answered.
const messages = [
  msg("i1", "INBOUND", 0, "היי"),
  msg("o1", "OUTBOUND", 5, "היי! מה נשמע?", { source: "ai_bot", engine: "v2" }),
  msg("i2", "INBOUND", 60, "יש מגבות חוף?"),
  msg("o2", "OUTBOUND", 66, "לא מצאתי מגבות חוף.", { source: "ai_bot", engine: "v3", turnId: "tA" }),
  msg("i3", "INBOUND", 120, "ומה עם כובעים?"),
  msg("i4", "INBOUND", 125, "וגם משקפי שמש"),
  msg("o3", "OUTBOUND", 131, "יש כובע קש ב-49 ₪", { source: "ai_bot", engine: "v3", turnId: "tB" }),
  msg("o4", "OUTBOUND", 132, "ומשקפיים אין כרגע.", { source: "ai_bot", engine: "v3", turnId: "tB" }),
  msg("s1", "INBOUND", 133, "", { systemEvent: "ai_bot_escalation" }),
  msg("i5", "INBOUND", 200, "תודה, אפשר נציג?"),
  msg("p1", "OUTBOUND", 230, "היי, כאן דנה מהצוות", { source: "inbox" }),
  msg("i6", "INBOUND", 300, "מעולה"),
];
const v3Rows = [
  { id: "aud_A", createdAt: at(66), metadata: { turnId: "tA", inboundIds: ["i2"], reply: "draft A", trace: { outcome: "answered", handoffWhy: null } } },
  { id: "aud_B", createdAt: at(131), metadata: { turnId: "tB", inboundIds: ["i3", "i4"], reply: "draft B", trace: { outcome: "handoff", handoffWhy: "missing_fact" } } },
  // A v3 row whose inbound ids are not this conversation's customer messages: no turn.
  { id: "aud_X", createdAt: at(140), metadata: { turnId: "tX", inboundIds: ["s1", "nope"], reply: "x" } },
];

describe("v4 replay: turn extraction", () => {
  const turns = extractTurns("c1", messages as any, v3Rows as any);

  it("one turn per v3 row and per older-engine AI reply, in time order", () => {
    expect(turns.map((t) => t.turnId)).toEqual(["replay:o1", "replay:aud_A", "replay:aud_B"]);
    expect(turns.map((t) => t.source)).toEqual(["ai_message", "v3_audit", "v3_audit"]);
  });

  it("a v3 turn keeps v3's own inbound ids; its answer is what was sent for its turnId (all messages)", () => {
    const b = turns.find((t) => t.turnId === "replay:aud_B")!;
    expect(b.inboundIds).toEqual(["i3", "i4"]);
    expect(b.v3).toEqual({ reply: "יש כובע קש ב-49 ₪\nומשקפיים אין כרגע.", handoffWhy: "missing_fact", outcome: "handoff" });
    expect(b.at.toISOString()).toBe(at(125).toISOString()); // the newest inbound: the replay's clock
  });

  it("an older-engine turn is the customer messages since the last outbound one", () => {
    const o = turns.find((t) => t.turnId === "replay:o1")!;
    expect(o.inboundIds).toEqual(["i1"]);
    expect(o.v3.reply).toBe("היי! מה נשמע?");
  });

  it("no turn for the System marker, a person's reply, or a message no AI answered", () => {
    const all = turns.flatMap((t) => t.inboundIds);
    expect(all).not.toContain("s1");
    expect(all).not.toContain("i5");
    expect(all).not.toContain("i6");
  });

  it("the audit's reply is the answer when no message carries its turnId", () => {
    const only = extractTurns("c1", messages.filter((m) => m.id !== "o2") as any, v3Rows as any);
    expect(only.find((t) => t.turnId === "replay:aud_A")!.v3.reply).toBe("draft A");
  });
});

describe("v4 replay: the run's cap and clock", () => {
  it("counts tokens per tenant and is full at the cap", async () => {
    const b = replayBudget(1000);
    await b.spend("t1", 600);
    expect(b.full()).toBe(false);
    await b.spend("t2", 400);
    expect(b.full()).toBe(true);
    expect(b.byTenant()).toEqual({ t1: 600, t2: 400 });
    expect((await b.allow("t1")).ok).toBe(false);
  });

  it("the clock starts at the turn's time and moves with real time", () => {
    let real = Date.parse("2026-12-19T22:00:00Z");
    const clock = replayClock(at(125), () => real);
    expect(clock().toISOString()).toBe(at(125).toISOString());
    real += 4000;
    expect(clock().toISOString()).toBe(at(129).toISOString());
  });
});
