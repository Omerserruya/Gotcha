/**
 * A reply that promises a person never goes without the hand-over, and a hand-over never goes without saying
 * a person takes it (2026-12-04, P0; dev Medina cb7fe208 turn 4: "...נציגת הסטודיו תמשיך איתך לתיאום הפגישה."
 * went out as an answer, the conversation stayed with the bot and nobody was told. Prod, 7 days: 8 of 86 such
 * promises had no hand-over). Decided in code on the final reply, after every other rewrite.
 *
 * A promise is a person who WILL continue, call, get back or take over ("נציג יחזור אלייך", "הצוות ייצור איתך
 * קשר", "נחזור אלייך", "a representative will get back to you", "we're transferring you"), or the transfer
 * itself ("מעבירים אותך לנציג", "הפנייה הועברה לנציג"). Not a promise: an invitation to contact the team ("אפשר
 * לפנות לצוות", "you're welcome to contact our team"), or an offer that waits for the customer ("אם תרצי, נציג
 * יחזור אלייך", "want me to pass this to the team?").
 */

// Who: a person of the business. "נציגת הסטודיו", "אחד מהצוות שלנו", "הבעלים".
// "אחד/אחת" only of the team or the representatives: "אחת השמלות תחזור למלאי" is stock, not a person.
const WHO_HE = String.raw`(?:נציג(?:ה|ת|י|ות)?|מישהו|מישהי|(?:אחד|אחת)\s+(?:מ)?(?:ה)?(?:צוות|נציגים|נציגות)|(?:ה)?צוות|(?:ה)?בעלים|(?:ה)?מנהל(?:ת)?|בעל(?:ת)?\s+העסק|(?:ה)?מומח(?:ה|ית)|(?:ה)?יועצ(?:ת)?|יועץ|(?:ה)?סוכנ(?:ת)?|סוכן|(?:ה)?מוכר(?:ת)?|(?:ה)?מעצב(?:ת)?)`;
// Will continue, call, get back, contact, take over, handle, coordinate, answer, update.
const WILL_HE = String.raw`(?:י|ת)(?:משיכ|משיך|חזור|חזרו|תקשר|תקשרו|טפל|טפלו|ענה|ענו|תאם|תאמו|עדכן|עדכנו|יקח|קח|שיב|שיבו|צור|יצור|צרו|יצרו)(?:ו)?`;
const PROMISE_HE = new RegExp(
  String.raw`(?<![֐-׿])(?:` +
    // "נציגת הסטודיו תמשיך", "הצוות שלנו יחזור", "אחד מהצוות ייצור קשר": who, up to two words, will.
    String.raw`[ושכ]?${WHO_HE}(?:\s+[֐-׿"'״׳]+){0,2}?\s+${WILL_HE}(?![֐-׿])` +
    // "נחזור אלייך", "ניצור איתך קשר", "נתקשר אלייך": the business, first person plural.
    String.raw`|(?:נחזור|ניצור|נתקשר|נעדכן)\s+(?:אלי(?:ך|כם|יך)|איתך|אתך|איתכם|קשר)` +
    // The transfer itself: "מעבירים אותך לנציג", "העברתי את השיחה לצוות", "הפנייה הועברה לנציג".
    // Up to four words between ("מעבירים אותך עכשיו לטיפול של נציג אנושי", the engine's own line).
    String.raw`|(?:מעביר|מעבירה|מעבירים|אעביר|נעביר|העברתי|העברנו)(?:\s+[^\s.!?]+){0,4}?\s+(?:ל|אל\s+|של\s+)(?:ה)?(?:נציג|נציגה|צוות|בעלים|מנהל)` +
    String.raw`|(?:ה)?(?:שיחה|פנייה)\s+(?:הועברה|תועבר)\s+(?:ל|אל\s+)(?:ה)?(?:נציג|נציגה|צוות)` +
    // Passive, anything passed on (2026-12-04, dev rerun, Medina cbb8a32b turn 8: "פרטי הפגישה יועברו לנציגה להמשך
    // תיאום."): "יועברו/יועבר/תועבר/הועברו/הועבר/הועברה" to a person, the team or the studio.
    // Present tense too (2026-12-08, dev demo c105776f: "הבירור מועבר לנציגה כדי לשמור על פרטיותך." went out as an
    // answer, nobody took it): "מועבר/מועברת/מועברים/מועברות", one word allowed between ("מועבר עכשיו לנציגה").
    String.raw`|(?:יועברו|יועבר|תועבר|תועברנה|הועברו|הועבר|הועברה|מועבר|מועברת|מועברים|מועברות)(?:\s+[֐-׿]+)?\s+(?:ל|אל\s+)(?:ה)?(?:נציג|נציגה|נציגות|נציגים|צוות|סטודיו|בעלים|מנהל|מנהלת)` +
    // Impersonal: "ייצרו איתך קשר", "יחזרו אלייך", "יתקשרו אלייך".
    String.raw`|(?:ייצרו|יצרו|יחזרו|יתקשרו)\s+(?:איתך|אתך|איתכם|אלי(?:ך|יך|כם))` +
  String.raw`)(?![֐-׿])`,
  "iu",
);
const PROMISE_EN = /\b(?:(?:a|an|our|the|one of our)\s+(?:\w+\s+){0,2}?(?:person|team(?:\s+member)?|representative|rep|human|agent|specialist|consultant|owner|manager|staff(?:\s+member)?|colleague)s?|someone(?:\s+from\s+(?:our|the)\s+team)?|they)\s+(?:will|'ll|is going to|are going to|shall)\s+(?:be\s+in\s+touch|continue|take\s+over|get\s+back|call|contact|reach\s+out|follow\s+up|handle|help\s+you\s+(?:further|from\s+here)|coordinate)\b|\bwe(?:'ll|\s+will)\s+(?:get\s+back|call\s+you|contact\s+you|be\s+in\s+touch|reach\s+out|follow\s+up)\b|\b(?:i'?m|we'?re|i\s+am|we\s+are|i\s+have|we\s+have|i'?ve|we'?ve)\s+(?:transferring|passing|connecting|transferred|passed|connected)\s+you\b/iu;

// An offer or a condition: the customer decides, nothing is promised yet.
const OFFER_HE = /(?<![֐-׿])(?:אם\s+(?:תרצ|תרצי|תרצו|תרצה|את\s+רוצה|אתה\s+רוצה|זה\s+בסדר|מתאים)|רוצה\s+ש|רוצים\s+ש|תרצי\s+ש|תרצה\s+ש|תרצו\s+ש|האם\s+(?:תרצ|לה?עביר))/u;
const OFFER_EN = /\b(?:if\s+you(?:'d)?\s+(?:like|want|prefer)|would\s+you\s+like|do\s+you\s+want|want\s+me\s+to|shall\s+i)\b/i;

/** The reply's sentences ("." "!" "?" and line breaks end one). */
function sentences(text: string): string[] {
  return String(text ?? "").split(/(?<=[.!?。])\s+|\n+/u).map((s) => s.trim()).filter(Boolean);
}

/** The reply promises that a person will take it (one sentence says so, and it is not an offer or a question). */
export function promisesPersonV3(reply: string | null | undefined): boolean {
  return sentences(String(reply ?? "")).some((s) => (PROMISE_HE.test(s) || PROMISE_EN.test(s)) && !OFFER_HE.test(s) && !OFFER_EN.test(s) && !/[?？]\s*$/.test(s));
}

/**
 * The final reply and hand-over, made to agree. A promise with no hand-over becomes one ("promised_person"), the
 * reply kept as its line. A hand-over whose reply says nothing of a person gets the standard line after it.
 */
export function promiseAndHandover(reply: string | null, handoff: string | null, line: string): { reply: string | null; handoff: string | null; changed: null | "promised_person" | "line_added" } {
  if (!handoff && reply && promisesPersonV3(reply)) return { reply, handoff: "promised_person", changed: "promised_person" };
  if (handoff && reply && reply.trim() && !reply.includes(line) && !promisesPersonV3(reply)) {
    return { reply: `${reply.trim()} ${line}`, handoff, changed: "line_added" };
  }
  return { reply, handoff, changed: null };
}
