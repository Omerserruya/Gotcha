/**
 * Prod Teva 2026-12-08 (conv cmxevg9v, prompt v3.10), and a Smoovee-voice check that short answers are still capped:
 * (1) "זה לא עובד לכן אני פונה" about the club login got the stop-use line and a forced hand-over as a damaged item;
 * (2) a 21-word grounded how-to was capped at 10 words (staff median 4) and its steps were dropped.
 */
import { describe, it, expect } from "vitest";
import { damagedCase } from "../services/reply-engine/v3/edges";
import { damagedItem, useRisk } from "../services/reply-engine/gates";
import { tooLongForVoice, HOW_TO_ASK, howToLimit, tooLongLimit } from "../services/historical-intelligence/voice-examples";

const T1 = "שלום, אני מנסה להתחבר מהמספר הזה לאתר ולא מצליח לגבי חבר מועדון";
const T2 = "זה לא עובד לכן אני פונה";

describe("★ Support's audit 2026-12-15: \"it doesn't work\" after our own login or invoice reply; the stop-use line only on a risk", () => {
  it("our last reply was about logging in or the invoice: \"זה לא עובד\" is no damaged item", () => {
    expect(damagedCase(T2, [], ["מתחברים עם מספר נייד. אם התקלה נמשכת, הזמנה באשראי טלפוני תטופל ידנית."])).toBe(false);
    expect(damagedCase("זה לא עובד", [], ["החשבונית נשלחת במייל אחרי המשלוח."])).toBe(false);
    expect(damagedCase("כרטיס האשראי לא עובד", [])).toBe(false);
    // Our reply about a product: still damaged.
    expect(damagedCase("זה לא עובד", [], ["הבלנדר מגיע עם שתי כוסות."])).toBe(true);
  });
  it("a damaged delivery is no risk in use; harm and a problem in use are", () => {
    expect(useRisk(["הי השטיח הגיע פגום עם חתך הצד לכל האורך"])).toBe(false);
    expect(useRisk(["המשטח הגיע סדוק. איך מחליפים אותו?"])).toBe(false);
    expect(useRisk(["חסר צ׳ארם בהזמנה"])).toBe(false);
    expect(useRisk(["המוצר הגיע שבור"])).toBe(false);
    expect(useRisk(["כאשר אני פותחת המכסה, המכשיר מתהפך אחורה"])).toBe(true);
    expect(useRisk(["הילד נחתך מהקצה של המשטח"])).toBe(true);
    expect(useRisk(["יצא עשן מהמכשיר"])).toBe(true);
    expect(useRisk(["it caught fire"])).toBe(true);
    expect(useRisk(["it keeps slipping off the counter"])).toBe(true);
  });
});

describe("★ (1) a login that does not work is not a damaged item", () => {
  it("the Teva turn: not damaged", () => {
    expect(damagedCase(T2, [T1])).toBe(false);
  });
  it("an app, a code, a link that does not work: not damaged", () => {
    expect(damagedItem("הקוד לא עובד")).toBe(false);
    expect(damagedItem("הקישור לא עובד")).toBe(false);
    expect(damagedItem("the app is not working")).toBe(false);
  });
  it("an item that does not work still is; physical damage always is", () => {
    expect(damagedCase("המכשיר הגיע ולא עובד", [])).toBe(true);
    expect(damagedCase("זה לא עובד", ["קיבלתי את הבלנדר אתמול"])).toBe(true);
    expect(damagedItem("הגיע שבור")).toBe(true);
    expect(damagedCase("המוצר הגיע שבור", ["ניסיתי להתחבר לאתר"])).toBe(true);
  });
});

describe("★ (2) a grounded how-to keeps its steps", () => {
  const HOWTO = "מתחברים דרך הכפתור בצד ימין למטה, מזינים את מספר הנייד שרשום במועדון, ומקבלים קוד בהודעה. אם לא מזהה, נרשמים מחדש.";
  it("the ask is a how-to; the limit is at least 25 words", () => {
    expect(HOW_TO_ASK.test(T1)).toBe(true);
    expect(howToLimit(tooLongLimit(4, 8))).toBe(30);
  });
  it("★ the 21-word answer from the knowledge is not too long; not grounded, it is", () => {
    expect(HOWTO.split(/\s+/).length).toBeGreaterThanOrEqual(19);
    expect(tooLongForVoice(HOWTO, 4, { incoming: T1, floor: 8, groundedHowTo: true })).toBe(false);
    expect(tooLongForVoice(HOWTO, 4, { incoming: T1, floor: 8 })).toBe(true);
  });
  it("★ Smoovee's voice (median 5): a 22-word plain answer is still capped, how-to or not grounded", () => {
    const plain = "המשטח הזה מגיע עם ארבעה גלגלים ושני מעצורים והוא מתאים לרוב המכשירים הגדולים בבית שלכם ואפשר לנקות אותו בקלות רבה מאוד";
    expect(tooLongForVoice(plain, 5, { incoming: "יש לו גלגלים?", floor: 8 })).toBe(true);
    expect(tooLongForVoice(plain, 5, { incoming: "יש לו גלגלים?", floor: 8, groundedHowTo: false })).toBe(true);
    expect(tooLongForVoice("כן, ארבעה גלגלים ושני מעצורים.", 5, { incoming: "יש לו גלגלים?", floor: 8 })).toBe(false);
  });
});
