/**
 * A commitment no tool or knowledge backs (2026-12-02, Omer, from a real turn: "tomorrow at 15:00 works" and "see you
 * tomorrow at 15:00" for a drop-off, with no calendar tool and nothing in the knowledge). Generic: no business's words.
 */
import { describe, it, expect } from "vitest";
import { commitmentIn, commitmentsIn, commitmentBacked } from "../services/reply-engine/v3/commitments";
import { verifyTurn, statesUndeclared } from "../services/reply-engine/v3/verify";
import { styleOnlyFailure } from "../services/reply-engine/v3/engine";

const ASK = "אפשר להביא אליכם את זה מחר בסביבות 15:00?";
const src = (entries: Record<string, { kind?: string; text: string; ok?: boolean; action?: boolean }>) =>
  new Map(Object.entries(entries).map(([id, v]) => [id, { id, kind: (v.kind ?? "knowledge") as any, text: v.text, ok: v.ok, action: v.action }]));

describe("what is a commitment", () => {
  it.each([
    ["כן, מחר ב-15:00 מסתדר", ASK],
    ["נתראה מחר ב-15:00", ASK],
    ["מעולה, מחר בשעה 15:00 סגור.", ASK],
    ["כן, אפשר מחר בסביבות 15:00.", ASK],
    ["נחכה לך ביום חמישי בבוקר.", ""],
    ["שמרתי לך את הכיסא האחרון.", ""],
    ["נשמור לך אותו עד סוף השבוע.", ""],
    ["נחזור אלייך מחר עד 12:00.", ""],
    ["ההזמנה תהיה מוכנה מחר בצהריים.", ""],
    ["Yes, tomorrow at 3pm works for us.", "can I drop it off tomorrow at 3pm?"],
    ["See you tomorrow at 15:00!", ""],
    ["I've reserved the last one for you.", ""],
    ["We'll call you back tomorrow.", ""],
  ])("commits: %s", (reply, said) => expect(commitmentsIn(reply, said).length).toBeGreaterThan(0));

  it.each([
    ["בסדר, אשמח לעזור.", ASK],
    ["מעולה, תודה!", ""],
    ["אפשר להזמין באתר.", ""],
    ["לפי מה שכתוב אצלנו, החנות פתוחה א-ה 9:00-18:00.", ASK],
    ["המבצע בתוקף עד מחר, אפשר להזמין באתר.", ""],
    ["המשלוח מגיע תוך 3 ימי עסקים.", ""],
    ["תקבלי את זה ב-50 ש״ח.", ""],
    ["נשמור על הפרטיות שלך.", ""],
    ["מתי נוח לך להגיע מחר?", ASK],
    ["כן, מחר ב-15:00 אפשר?", ASK],
    ["Sure, happy to help.", "can I come by?"],
    ["אפשר להחזיר אם משהו לא מתאים, ואנחנו כאן מהבוקר ועד הערב.", ""],
    ["מחר ב-15:00 לא מסתדר לנו.", ASK],
  ])("no commitment: %s", (reply, said) => expect(commitmentsIn(reply, said)).toEqual([]));

  it("a plain yes with a time counts only when she asked to come or set a time", () => {
    expect(commitmentIn("כן, מחר ב-15:00.", ASK)).toBeTruthy();
    expect(commitmentIn("כן, מחר ב-15:00.", "יש לכם את זה במלאי?")).toBeNull();
  });
});

describe("what backs it", () => {
  const S = "כן, מחר ב-15:00 מסתדר";
  it("nothing of this turn, or only her words: not backed", () => {
    expect(commitmentBacked(S, src({ K1: { text: "התקנה 400 ש״ח." } }), [])).toBe(false);
  });
  it("an action tool that succeeded, or a scheduling read that answered: backed", () => {
    expect(commitmentBacked(S, src({ T1: { kind: "tool", text: "schedule_meeting ok {\"start\":\"15:00\"}", ok: true, action: true } }), [])).toBe(true);
    expect(commitmentBacked(S, src({ T1: { kind: "tool", text: "check_availability ok {\"slots\":[\"15:00\"]}", ok: true, action: false } }), [])).toBe(true);
    expect(commitmentBacked(S, src({ T1: { kind: "tool", text: "schedule_meeting error x", ok: false, action: true } }), [])).toBe(false);
    expect(commitmentBacked(S, src({ T1: { kind: "tool", text: "search_products ok []", ok: true, action: false } }), [])).toBe(false);
  });
  it("a checked claim about that sentence: backed", () => {
    expect(commitmentBacked("נחכה לך מחר עד 18:00", src({}), [{ kind: "fact", value: "קבלת קהל א-ה עד 18:00" }])).toBe(true);
    expect(commitmentBacked("נחכה לך מחר עד 18:00", src({}), [{ kind: "price", value: "18" }])).toBe(false);
  });
});

describe("in verifyTurn", () => {
  it("today's turn: a claim-type reason (not style), and salvage finds the sentence", () => {
    const v = verifyTurn({ reply: "כן, מחר ב-15:00 מסתדר. נתראה!", claims: [], sources: src({ K1: { text: "התקנה 400 ש״ח." } }), handoff: false, customerSaid: ASK });
    expect(v.ok).toBe(false);
    const r = v.failed.map((f) => f.reason).find((x) => /commitment/.test(x))!;
    expect(r).toMatch(/^the reply states a commitment no tool or knowledge of this turn backs/);
    expect(styleOnlyFailure(v)).toBe(false);
    expect(statesUndeclared(r, "כן, מחר ב-15:00 מסתדר.")).toBe(true);
    expect(statesUndeclared(r, "נשמח לעזור.")).toBe(false);
  });
  it("a hand-over does not excuse a line that still promises", () => {
    const v = verifyTurn({ reply: "נתראה מחר ב-15:00.", claims: [], sources: src({}), handoff: true, customerSaid: ASK });
    expect(v.failed.some((f) => /commitment/.test(f.reason))).toBe(true);
  });
  it("the right answers pass: the hours as written, a person coordinates, or a booking tool did it", () => {
    const K = src({ K1: { text: "שעות פתיחה: א-ה 9:00-18:00." } });
    expect(verifyTurn({ reply: "לפי מה שכתוב אצלנו, החנות פתוחה א-ה 9:00-18:00.", claims: [{ kind: "fact", value: "א-ה 9:00-18:00", sourceId: "K1" }], sources: K, handoff: false, customerSaid: ASK }).failed.filter((f) => /commitment/.test(f.reason))).toEqual([]);
    expect(verifyTurn({ reply: "מישהו מהצוות יחזור אלייך לתאם את ההגעה.", claims: [], sources: K, handoff: true, customerSaid: ASK }).failed.filter((f) => /commitment/.test(f.reason))).toEqual([]);
    const T = src({ T1: { kind: "tool", text: "schedule_meeting ok {\"start\":\"2026-12-03T15:00\"}", ok: true, action: true } });
    expect(verifyTurn({ reply: "קבענו, מחר ב-15:00.", claims: [{ kind: "action", value: "schedule_meeting", sourceId: "T1" }], sources: T, handoff: false, customerSaid: ASK }).failed.filter((f) => /commitment/.test(f.reason))).toEqual([]);
  });
});
