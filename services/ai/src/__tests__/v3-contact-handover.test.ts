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
