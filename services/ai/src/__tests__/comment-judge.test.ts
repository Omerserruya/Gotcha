/**
 * ★ The comment judge (P4, 2026-12-14): the model picks one outcome and writes the texts; the policy is enforced in code.
 */
import { describe, it, expect, vi } from "vitest";
vi.mock("../services/ai.service", () => ({ generateResponse: vi.fn() }));
import { judgeComment, enforcePolicy, hasPrice, judgeSystemPrompt, PUBLIC_MAX } from "../services/comment-judge.service";

const db = (voice: string | null = null) => ({ businessProfile: { findUnique: vi.fn(async () => ({ observedVoice: voice })) } });
const answer = (o: Record<string, unknown>) => vi.fn(async () => JSON.stringify(o));
const base = { tenantId: "t1", comment: "כמה עולה?" };

describe("★ hasPrice: price shapes, not any number (Backend-Team)", () => {
  it.each(["עולה 120 ש\"ח", "₪149.90", "המחיר 99", "price 45", "costs $30", "20% הנחה", "120 שקל"])("a price: %s", (t) => expect(hasPrice(t)).toBe(true));
  it.each(["יש במידה 38", "מגיע ב2 צבעים", "נפתח ב10:30", "שלחתי לך הודעה 💌", "size 38 is back"])("not a price: %s", (t) => expect(hasPrice(t)).toBe(false));
});

describe("★ enforcePolicy", () => {
  it("a price in the public text: never posted, it becomes a DM with the facts", () => {
    expect(enforcePolicy({ outcome: "public", publicText: "עולה 120 ש\"ח", dmText: null, reason: "price" })).toEqual({ outcome: "dm", publicText: null, dmText: "עולה 120 ש\"ח", reason: "price", policy: ["price_moved_to_dm"] });
    expect(enforcePolicy({ outcome: "public_dm", publicText: "₪99 בלבד", dmText: "שלחתי פרטים", reason: "x" }).outcome).toBe("dm");
  });
  it("a size answer stays public", () => {
    expect(enforcePolicy({ outcome: "public", publicText: "יש במידה 38 ובשני צבעים 🤍", dmText: null, reason: "size" })).toEqual({ outcome: "public", publicText: "יש במידה 38 ובשני צבעים 🤍", dmText: null, reason: "size" });
  });
  it("the field off: a price may be public", () => {
    expect(enforcePolicy({ outcome: "public", publicText: "עולה 120 ש\"ח", dmText: null, reason: "x" }, { noPricesInPublic: false }).outcome).toBe("public");
  });
  it("a missing text never sends an empty message; no-text outcomes carry no text", () => {
    expect(enforcePolicy({ outcome: "public", publicText: null, dmText: null, reason: "x" }).outcome).toBe("person");
    expect(enforcePolicy({ outcome: "public_dm", publicText: "שלחתי הודעה", dmText: null, reason: "x" })).toMatchObject({ outcome: "public", dmText: null });
    expect(enforcePolicy({ outcome: "hide", publicText: "x", dmText: "y", reason: "spam" })).toMatchObject({ outcome: "hide", publicText: null, dmText: null });
    expect(enforcePolicy({ outcome: "weird" as any, publicText: null, dmText: null, reason: "x" }).outcome).toBe("person");
  });
});

describe("★ judgeComment", () => {
  it("the model's outcome and texts, under the policy; the public text cut at a word", async () => {
    const long = ("מעולה תודה רבה ".repeat(40)).trim();
    const r = await judgeComment(base, { db: db(), model: answer({ outcome: "public", publicText: long, dmText: null, reason: "thanks" }) });
    expect(r.outcome).toBe("public");
    expect(Array.from(r.publicText!).length).toBeLessThanOrEqual(PUBLIC_MAX);
    expect(r.publicText!.endsWith(" ")).toBe(false);
  });
  it("a price question: public_dm with the price only in the DM", async () => {
    const r = await judgeComment(base, { db: db(), model: answer({ outcome: "public_dm", publicText: "שלחתי לך הודעה 💌", dmText: "היי! המחיר באתר, אשמח לעזור", reason: "price" }) });
    expect(r).toMatchObject({ outcome: "public_dm", publicText: "שלחתי לך הודעה 💌" });
  });
  it("a rule's forced outcome: the model only writes its texts", async () => {
    const model = vi.fn(async (a: any) => { expect(a.system).toContain('The outcome is decided: "dm"'); return JSON.stringify({ outcome: "public", publicText: "x", dmText: "בואי נמשיך בהודעה", reason: "r" }); });
    expect((await judgeComment({ ...base, forcedOutcome: "dm" }, { db: db(), model })).outcome).toBe("dm");
  });
  it("the model fails or answers junk: none, with error; never a reply, never a hand-over", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await judgeComment(base, { db: db(), model: async () => { throw new Error("quota"); } })).toEqual({ outcome: "none", publicText: null, dmText: null, reason: "judge_unavailable", error: true });
    expect((await judgeComment(base, { db: db(), model: async () => "not json" })).outcome).toBe("none");
    warn.mockRestore();
  });
  it("the prompt: no prices in public, the instruction and the voice, no dashes", () => {
    const p = judgeSystemPrompt({ voice: "- Tone: warm", instruction: "תמיד להזמין להודעה פרטית", noPrices: true, forced: null });
    expect(p).toContain("Never write a price");
    expect(p).toContain("תמיד להזמין להודעה פרטית");
    expect(p).toContain("- Tone: warm");
    expect(judgeSystemPrompt({ voice: null, instruction: null, noPrices: false, forced: null })).not.toContain("Never write a price");
  });
});
