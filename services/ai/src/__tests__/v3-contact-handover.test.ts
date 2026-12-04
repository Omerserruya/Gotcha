/** The owner's hand-over tied to her contact details (dev rerun of c5b7daf76, Medina cc3aadbd turn 8, c68ef30d turn 5). */
import { describe, it, expect } from "vitest";
import { contactHandoverRule, askedForContact, givesContact, numberedRules } from "../services/reply-engine/v3/owner-rule-check";

const rules = (texts: string[]) => numberedRules({ rules: texts, handover: [], never: [] });
describe("contactHandoverRule", () => {
  it.each([
    "אחרי שהתקבלו שם וטלפון לקביעת פגישה או לשיחה עם הצוות, להודות בחום ולהעביר לנציג אנושי עם סיכום.",
    "תקציב מתחת ל-15,000 ₪: להציע שיחת טלפון עם הצוות, לבקש שם ומספר טלפון, ולהעביר לנציגה אנושית עם סיכום שכולל את התקציב.",
    "כשכלה רוצה לקבוע פגישה: לשאול באיזה יום ושעה. אחרי שענתה, לבקש שם וטלפון ולהעביר את השיחה לנציגה עם סיכום.",
    "After you get her name and phone, hand over to a human with a summary.",
  ])("%s", (t) => expect(contactHandoverRule(rules([t]))?.id).toBe("R1"));
  it.each([
    "לפנות לכלה בלשון נקבה.",
    "לבקש שם וטלפון לפני ששולחים הצעת מחיר.",
    "מקרה חריג או פריט פגום: להעביר לנציגה עם סיכום.",
  ])("not: %s", (t) => expect(contactHandoverRule(rules([t]))).toBeNull());
});
describe("askedForContact / givesContact", () => {
  it("the bot asked", () => {
    expect(askedForContact("וואו, ראשון בצהריים בתל אביב נשמע כיף 🤍 מה השם שלך ומספר הטלפון שלך?")).toBe(true);
    expect(askedForContact("איזה סגנון את אוהבת?")).toBe(false);
    expect(askedForContact("השם של השמלה הוא LIEL.")).toBe(false);
  });
  it("she gave", () => {
    expect(givesContact("נועם כהן 0501234567")).toBe(true);
    expect(givesContact("שני, 052-123-4567")).toBe(true);
    expect(givesContact("noa@example.com")).toBe(true);
    expect(givesContact("נועם כהן")).toBe(false);
    expect(givesContact("התקציב שלי עד 10 אלף")).toBe(false);
    expect(givesContact("התקציב 15000")).toBe(false);
  });
});

import { missedStepOnly } from "../services/reply-engine/v3/owner-rule-check";
describe("★ a missed step of a flow rule is no person's (Supervisor's 3x replay of d8d0bb758, ccf5d0f0 turn 6)", () => {
  const R7 = "כשכלה רוצה לקבוע פגישה: לתת את שעות הפעילות (ראשון עד חמישי 9:00 עד 17:30) ואת שני הסטודיואים, ולשאול באיזה יום ושעה ובאיזה סטודיו נוח לה. אחרי שענתה, לבקש שם וטלפון ולהעביר את השיחה לנציגה אנושית עם סיכום. לא לאשר מועד בעצמך.";
  const b = (sentences: string[], text = R7, source: any = "rule") => ({ rule: { id: "R7", source, n: 7, text }, sentences, needsPerson: false }) as any;
  it("the hours left out, the day asked: a missed step", () => {
    expect(missedStepOnly(b(["כדי לתאם מדידה, באיזה יום ושעה ובאיזה סטודיו נוח לך?"]))).toBe(true);
    expect(missedStepOnly(b([]))).toBe(true);
  });
  it("a date confirmed by the bot: the rule's 'don't', not a missed step", () => {
    expect(missedStepOnly(b(["מאשרת לך את המועד ביום ראשון ב-12:00."]))).toBe(false);
  });
  it("a hand-over rule or a check-first rule: never", () => {
    expect(missedStepOnly(b([], R7, "handover"))).toBe(false);
    expect(missedStepOnly(b([], "לא לתת מחירים של התקנה בלי לבדוק איתי לפני"))).toBe(false);
  });
});
