/** The late-match follow-up's pre-checks (late-match.ts) and its switch (2026-12-15 contract). */
import { describe, it, expect, vi, afterEach } from "vitest";
vi.mock("@chatcenter/shared", () => ({ prisma: {} }));
vi.mock("@chatcenter/shared/src/lib/redis", () => ({ getRedis: () => ({ set: async () => "OK" }) }));
vi.mock("../services/reply-engine/v3/engine", () => {
  class LateMatchNothing extends Error { constructor(public why: string) { super(why); this.name = "LateMatchNothing"; } }
  return { runV3Turn: vi.fn(), LateMatchNothing };
});
import { runLateMatch } from "../services/reply-engine/v3/late-match";
import { lateMatchOn } from "../services/reply-engine/v3/late-match-flag";
import { LateMatchNothing } from "../services/reply-engine/v3/engine";

const IN = { tenantId: "t1", conversationId: "c1", aiAgentId: "a1", turnId: "turn1", pictureMessageId: "s1" };
const ai = (body: string, extra: any = {}) => ({ direction: "OUTBOUND", body, messageType: "text", metadata: { source: "ai_bot", inboundIds: ["s1"], ...extra } });
const db = (since: any[], pic: any = { id: "s1", createdAt: new Date() }) => ({ message: { findFirst: vi.fn(async () => pic), findMany: vi.fn(async () => since) } });
const sent = { reply: "מצאתי אותו: ג׳קט לונה חום כהה.", claims: [], handoff: null, actions: [], structuredMessages: [{ messageType: "woo_product", body: "x", metadata: {} }], auditId: "au", card: null, sideEffect: false, trace: {} as any, result: {} as any };

describe("★ the late-match switch: off, on, or a tenant list", () => {
  it("reads the same way as the worker", () => {
    expect(lateMatchOn("t1", {} as any)).toBe(false);
    expect(lateMatchOn("t1", { ENGINE_V3_LATE_MATCH: "off" } as any)).toBe(false);
    expect(lateMatchOn("t1", { ENGINE_V3_LATE_MATCH: "on" } as any)).toBe(true);
    expect(lateMatchOn("t1", { ENGINE_V3_LATE_MATCH: "t9, t1" } as any)).toBe(true);
    expect(lateMatchOn("t2", { ENGINE_V3_LATE_MATCH: "t9,t1" } as any)).toBe(false);
  });
});

describe("★ runLateMatch: once, only when nothing came after, never a hand-over", () => {
  afterEach(() => { delete process.env.ENGINE_V3_LATE_MATCH; });
  const on = () => { process.env.ENGINE_V3_LATE_MATCH = "t1"; };
  it("off: nothing read, nothing sent", async () => {
    const d = db([ai("בסטורי רואים ג׳קט חום.")]);
    expect(await runLateMatch(IN, { db: d })).toEqual({ send: false, why: "off" });
    expect(d.message.findFirst).not.toHaveBeenCalled();
  });
  it("★ the AI answered and nothing came after: one turn on the same messages, its reply and cards sent", async () => {
    on();
    const turn = vi.fn(async () => sent as any);
    const r: any = await runLateMatch(IN, { db: db([ai("בסטורי רואים ג׳קט חום.")]), once: async () => true, turn });
    expect(r.send).toBe(true);
    expect(r.reply).toContain("לונה");
    expect(r.structuredMessages).toHaveLength(1);
    expect(r.result).toBeUndefined();
    expect((turn.mock.calls[0] as any)[0]).toMatchObject({ inboundIds: ["s1"], turnId: "late-s1", lateFollowUp: { pictureMessageId: "s1", sentBodies: ["בסטורי רואים ג׳קט חום."] } });
  });
  it("★ the turn's last row is its product card (no inboundIds): the ids come from the turn's text row (P0 0b9623da)", async () => {
    on();
    const turn = vi.fn(async () => sent as any);
    const card = { direction: "OUTBOUND", body: "ג'קט - 230 ILS", messageType: "woo_product", metadata: { source: "ai_bot", turnId: "t-0b96" } };
    const r: any = await runLateMatch(IN, { db: db([ai("רואים חולצת פסים. אנחנו בודקים אותה עכשיו.", { turnId: "t-0b96" }), card]), once: async () => true, turn });
    expect(r.send).toBe(true);
    expect((turn.mock.calls[0] as any)[0]).toMatchObject({ inboundIds: ["s1"] });
  });
  it("a newer customer message, a person's reply or a close, no AI reply yet: nothing", async () => {
    on();
    const once = async () => true;
    expect(await runLateMatch(IN, { db: db([ai("א"), { direction: "INBOUND", body: "?", messageType: "text", metadata: {} }]), once })).toEqual({ send: false, why: "newer_message" });
    expect(await runLateMatch(IN, { db: db([ai("א"), { direction: "OUTBOUND", body: "היי", messageType: "text", metadata: {} }]), once })).toEqual({ send: false, why: "person_or_close" });
    expect(await runLateMatch(IN, { db: db([]), once })).toEqual({ send: false, why: "no_reply_yet" });
    expect(await runLateMatch(IN, { db: db([], null), once })).toEqual({ send: false, why: "no_picture" });
  });
  it("once per picture", async () => {
    on();
    expect(await runLateMatch(IN, { db: db([ai("א")]), once: async () => false, turn: vi.fn() as any })).toEqual({ send: false, why: "already_sent" });
  });
  it("the turn finds nothing new, would hand over, or has no reply: nothing, never a hand-over", async () => {
    on();
    const once = async () => true;
    const nothing = vi.fn(async () => { throw new (LateMatchNothing as any)("already_named"); });
    expect(await runLateMatch(IN, { db: db([ai("א")]), once, turn: nothing as any })).toEqual({ send: false, why: "already_named" });
    expect(await runLateMatch(IN, { db: db([ai("א")]), once, turn: vi.fn(async () => ({ ...sent, handoff: { reason: "x" } })) as any })).toEqual({ send: false, why: "would_hand_over" });
    expect(await runLateMatch(IN, { db: db([ai("א")]), once, turn: vi.fn(async () => ({ ...sent, reply: null })) as any })).toEqual({ send: false, why: "no_reply" });
  });
});
