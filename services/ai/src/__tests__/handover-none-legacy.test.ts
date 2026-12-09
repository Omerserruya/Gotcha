/** "None" on the v2 and legacy engines (Omer, 2026-12-09): the turn's hand-over becomes its answer plus the no-person line. */
import { describe, it, expect, vi } from "vitest";
vi.mock("@chatcenter/shared", async (orig) => ({ ...((await orig()) as any) }));
import { withoutEscalationWhenOff } from "../services/ai-bot.service";

const NONE_HE = "בצ'אט הזה אין מענה של נציג אנושי, אבל אני כאן ואשמח לעזור ככל שאפשר.";
const db = (bodies: string[]) => ({ message: { findMany: vi.fn(async () => bodies.slice().reverse().map((body) => ({ body }))) } });
const base = { reply: null, escalation: null } as any;

describe("★ withoutEscalationWhenOff", () => {
  it("a v2 hand-over on a none account: its answer stays, the person promise goes, the line closes it, the ask is alerted", async () => {
    const r = await withoutEscalationWhenOff({ ...base, escalation: { reason: "ai_handoff:asked", customerLine: "יש אחריות לשנה. נציג מהצוות ימשיך איתך כאן.", announce: true } }, "T", "C", async () => true, db(["אני רוצה לדבר עם נציג"]));
    expect(r.escalation).toBeNull();
    expect(r.reply).toBe(`יש אחריות לשנה.\n${NONE_HE}`);
    expect(r.ownerAlert).toBe("asked_for_person");
  });
  it("a legacy hand-over with no line: the line alone, in the customer's language; a damaged item is alerted", async () => {
    const r = await withoutEscalationWhenOff({ ...base, escalation: { reason: "ai_decided" } }, "T", "C", async () => true, db(["the kettle arrived broken"]));
    expect(r.reply).toBe("There's no live agent on this chat, but I'm here and happy to help as much as I can.");
    expect(r.ownerAlert).toBe("damaged_item");
  });
  it("not none, a billing block, an unreadable setting or no hand-over: unchanged", async () => {
    const esc = { ...base, escalation: { reason: "ai_decided" } };
    expect(await withoutEscalationWhenOff(esc, "T", "C", async () => false, db([]))).toBe(esc);
    const billing = { ...base, escalation: { reason: "billing_blocked:x" } };
    expect(await withoutEscalationWhenOff(billing, "T", "C", async () => true, db([]))).toBe(billing);
    expect(await withoutEscalationWhenOff(esc, "T", "C", async () => { throw new Error("x"); }, db([]))).toBe(esc);
    const plain = { ...base, reply: "hi" };
    expect(await withoutEscalationWhenOff(plain, "T", "C", async () => true, db([]))).toBe(plain);
  });
});
