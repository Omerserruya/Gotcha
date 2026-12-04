/**
 * The newest message is answered first, and a detail already given is not asked again (2026-12-04, Supervisor's dev
 * demo: Strongful ca100be1 turn 3, Medina cb3c1f64 turn 8).
 */
import { describe, it, expect } from "vitest";
import { aboutIncoming, cutLosesNewest, asksForGiven } from "../services/reply-engine/v3/newest-ask";

describe("★ a cut never leaves a leftover in place of the newest answer", () => {
  const incoming = "מה שעות הפתיחה בגלילות?";
  const hours = "שעות הפתיחה בגלילות לא מופיעות במידע שיש לי.";
  const exchange = "אפשר להחליף דרך פורטל ההחלפות וההחזרות באתר, ההחלפה הראשונה בחינם.";
  it("the hours sentence is about the newest message, the exchange is not", () => {
    expect(aboutIncoming(hours, incoming)).toBe(true);
    expect(aboutIncoming(exchange, incoming)).toBe(false);
  });
  it("★ Strongful turn 3: cutting the hours and keeping the exchange loses the newest ask", () => {
    expect(cutLosesNewest([hours, exchange], [exchange], incoming)).toBe(true);
  });
  it("a cut that keeps an answer to the newest message is fine", () => {
    const opens = "הסניף בגלילות פתוח עד 22:00.";
    expect(cutLosesNewest([opens, "השעה המדויקת בשישי לא מצוינת.", exchange], [opens, exchange], "מה שעות הפתיחה בגלילות? ובשישי?")).toBe(false);
  });
  it("a cut of a sentence about something else is fine", () => {
    expect(cutLosesNewest(["משלוח 14.90.", "זמן ההחלפה לא מצוין."], ["משלוח 14.90."], "כמה עולה משלוח?")).toBe(false);
  });
});

describe("★ a detail already given is not asked again", () => {
  const facts = { "מועד החתונה": "ספטמבר הבא", "סגנון": "תחרה ומחוך", "_v3.openQuestion": "x" };
  it("★ Medina turn 8: the wedding date, asked as 'תאריך החתונה'", () => {
    expect(asksForGiven("תודה, נועם 🤍 כדי להעביר את פרטי התיאום לנציגה, מה תאריך החתונה המשוער שלך?", facts)).toEqual({ key: "מועד החתונה", value: "ספטמבר הבא" });
  });
  it("a confirmation that carries the value, or a request for another one, is not a re-ask", () => {
    expect(asksForGiven("החתונה בספטמבר הבא, נכון?", facts)).toBeNull();
    expect(asksForGiven("יש עוד סגנון שתרצי לראות?", facts)).toBeNull();
  });
  it("a question about something not on the card, or no question at all", () => {
    expect(asksForGiven("באיזה סטודיו נוח לך, אשדוד או תל אביב?", facts)).toBeNull();
    expect(asksForGiven("מועד החתונה ספטמבר הבא, מעולה.", facts)).toBeNull();
    expect(asksForGiven("מה מספר הטלפון שלך?", {})).toBeNull();
  });
});

import { promisesProducts } from "../services/reply-engine/v3/newest-ask";
describe("★ 'here are' products with none named (Medina turn 4)", () => {
  const titles = ["שמלת כלה COCO", "שמלת כלה DANIELLA"];
  it("'הנה עוד שמלות' beside dress titles", () => {
    expect(promisesProducts("וואו, בטח! הנה עוד שמלות עם תחרה ומחוך, כולל דגם נסיכה רומנטי.", titles)).toMatch(/^הנה עוד שמלות/);
  });
  it("a generic plural: 'הנה כמה דגמים'", () => expect(promisesProducts("הנה כמה דגמים שיכולים להתאים.", [])).not.toBeNull());
  it("not products: 'הנה הפרטים', 'הנה הקישור'", () => {
    expect(promisesProducts("הנה הפרטים של ההזמנה שלך.", titles)).toBeNull();
    expect(promisesProducts("הנה הקישור לפורטל ההחלפות.", titles)).toBeNull();
  });
});
