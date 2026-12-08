/**
 * A reply that promises a person is a hand-over; a hand-over says a person takes it (2026-12-04, P0: dev Medina
 * cb7fe208 turn 4 "...נציגת הסטודיו תמשיך איתך לתיאום הפגישה." went as an answer and nobody was told).
 */
import { describe, it, expect } from "vitest";
import { promisesPersonV3, promiseAndHandover } from "../services/reply-engine/v3/person-promise";

const LINE = "מעבירים אותך עכשיו לטיפול של נציג אנושי שימשיך מכאן.";

describe("★ a promise of a person", () => {
  it.each([
    "תודה רבה, קיבלתי את השם והטלפון. נציגת הסטודיו תמשיך איתך לתיאום הפגישה.",
    "נציג יחזור אלייך בהקדם.",
    "הצוות שלנו ייצור איתך קשר עוד היום.",
    "אחד מהצוות יתקשר אלייך מחר בבוקר.",
    "נחזור אלייך עם תשובה.",
    "מעבירה אותך לנציג.",
    "הפנייה הועברה לנציג אנושי.",
    "כדי שנציג יחזור אלייך, השארתי את הפרטים.",
    LINE,
    "תודה נועם, קיבלתי. פרטי הפגישה יועברו לנציגה להמשך תיאום.",
    "הפרטים יועברו לצוות הסטודיו.",
    "נציגה תיצור איתך קשר מחר.",
    "ייצרו איתך קשר בהקדם.",
    "Thanks! A representative will get back to you shortly.",
    "Someone from our team will contact you tomorrow.",
    "We'll get back to you by email.",
    "I'm transferring you to a colleague.",
  ])("%s", (r) => expect(promisesPersonV3(r)).toBe(true));
});

describe("★ not a promise", () => {
  it.each([
    "אפשר לפנות לצוות שלנו בכל שאלה.",
    "את מוזמנת ליצור קשר עם הצוות בטלפון.",
    "אם תרצי, נציג יחזור אלייך מחר.",
    "רוצה שנציג יחזור אלייך?",
    "אחת השמלות תחזור למלאי בשבוע הבא.",
    "המשלוח יגיע תוך 3 ימי עסקים.",
    "אם תרצי, הפרטים יועברו לנציגה.",
    "רוצה שהפרטים יועברו לצוות?",
    "You're welcome to contact our team anytime.",
    "If you'd like, a representative will call you.",
    "Would you like someone from the team to call you?",
  ])("%s", (r) => expect(promisesPersonV3(r)).toBe(false));
});

describe("the final reply and the hand-over agree", () => {
  it("★ the Medina line with no hand-over becomes one, the reply kept as its line", () => {
    const r = "תודה רבה, קיבלתי את השם והטלפון. נציגת הסטודיו תמשיך איתך לתיאום הפגישה.";
    expect(promiseAndHandover(r, null, LINE)).toEqual({ reply: r, handoff: "promised_person", changed: "promised_person" });
  });
  it("an invitation to contact the team stays an answer", () => {
    const r = "אפשר לפנות לצוות שלנו בכל שאלה.";
    expect(promiseAndHandover(r, null, LINE)).toEqual({ reply: r, handoff: null, changed: null });
  });
  it("★ a hand-over whose reply says nothing of a person gets the line after it", () => {
    expect(promiseAndHandover("קיבלתי את הפרטים.", "needs_human_action: x", LINE)).toEqual({ reply: `קיבלתי את הפרטים. ${LINE}`, handoff: "needs_human_action: x", changed: "line_added" });
  });
  it("a hand-over that already says it, or is the line: unchanged", () => {
    expect(promiseAndHandover(`קיבלתי. ${LINE}`, "x", LINE).changed).toBeNull();
    expect(promiseAndHandover("נציג יחזור אלייך בהקדם.", "x", LINE).changed).toBeNull();
    expect(promiseAndHandover(null, "x", LINE).changed).toBeNull();
  });
  it("English: a promise becomes a hand-over", () => {
    expect(promiseAndHandover("Got it. Our team will be in touch today.", null, "x").handoff).toBe("promised_person");
  });
});

describe("★ present-tense passive is a promise too (2026-12-08, dev demo c105776f)", () => {
  it("'הבירור מועבר לנציגה' becomes a real hand-over, the reply kept", () => {
    const reply = "תודה, יש לי את מספר ההזמנה 3414 ואת השם רונית לוי. הבירור מועבר לנציגה כדי לשמור על פרטיותך.";
    expect(promisesPersonV3(reply)).toBe(true);
    expect(promiseAndHandover(reply, null, "LINE")).toEqual({ reply, handoff: "promised_person", changed: "promised_person" });
  });
  it("the other present forms, and one word between", () => {
    for (const s of ["הפנייה מועברת לצוות.", "הפרטים מועברים לנציג להמשך טיפול.", "השאלות מועברות לנציגות.", "הבקשה מועברת עכשיו לנציגה.", "הבירור יועבר לנציגה."]) {
      expect(promisesPersonV3(s), s).toBe(true);
    }
  });
  it("an offer or a question stays an offer", () => {
    expect(promisesPersonV3("אם תרצי, הבירור מועבר לנציגה.")).toBe(false);
    expect(promisesPersonV3("שהבירור יועבר לנציגה?")).toBe(false);
  });
});
