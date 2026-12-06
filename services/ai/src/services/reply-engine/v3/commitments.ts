/**
 * A commitment no tool or knowledge backs (2026-12-02, Omer, from a real turn: a customer asked to drop something off
 * "tomorrow around 15:00" and the bot answered that tomorrow at 15:00 works, and "see you tomorrow at 15:00", with no
 * calendar tool and nothing in the knowledge about it). The bot never says it CAN do or HAS done what no tool of this
 * turn did and no knowledge states.
 *
 * Found in code, per sentence (a question is never a commitment):
 *  - a confirmation tied to a time or a day ("מסתדר", "קבענו", "works for us" with "מחר", "ב-15:00", "tomorrow");
 *    a plain yes ("כן", "בסדר", "בטח", "sure") counts only at the sentence's start, with a time, when the customer
 *    asked to come, visit, drop off, pick up or set a time;
 *  - a meeting or a wait line with a time ("נתראה מחר", "נחכה לך ב-", "see you at");
 *  - a hold or a reservation for the customer ("שמרתי לך", "נשריין לכם", "I've reserved ... for you");
 *  - a call-back or a delivery with a time ("נחזור אלייך מחר", "יגיע ביום חמישי", "will be ready tomorrow").
 * Backed only by this turn: an action tool that succeeded, a scheduling read tool that answered, or a declared action
 * or fact claim that checks out against its source and is about that sentence. The customer's words never back it.
 *
 * Generic: no business's words. The reason starts "the reply states a" (a claim-type reason, not style): one re-ask,
 * then the sentence is cut (statesUndeclared), and a hand-over only when nothing is left.
 */
const H = "(?<![\\u0590-\\u05FF\\w])";
const E = "(?![\\u0590-\\u05FF\\w])";
const DAYS_HE = "ראשון|שני|שלישי|רביעי|חמישי|שישי|שבת";
const DAYS_EN = "monday|tuesday|wednesday|thursday|friday|saturday|sunday";

/** A time or a day in the sentence. */
export const TIME_ANCHOR = new RegExp(
  `${H}[וב]?(?:מחר|מחרתיים|היום|הערב|הבוקר|בבוקר|בצהריים|אחה["״]?צ|השבוע|בשבוע\\s+הבא|ביום\\s+(?:${DAYS_HE})|יום\\s+(?:${DAYS_HE})|בשעה|בסביבות|לקראת)${E}`
  + `|${H}ב-?\\s?\\d{1,2}(?::\\d{2})?${E}(?!\\s*(?:₪|ש["״]?ח|שקל|%|ס["״]?מ|מ["״]?מ|ק["״]?ג|גרם|יח|ליטר|מטר|צבעים|מידות|cm|mm|kg))|\\d{1,2}:\\d{2}`
  + `|\\b(?:tomorrow|today|tonight|this\\s+(?:morning|afternoon|evening|week)|next\\s+week|on\\s+(?:${DAYS_EN})|at\\s+\\d{1,2}(?::\\d{2})?|\\d{1,2}(?::\\d{2})?\\s*(?:am|pm))\\b`,
  "iu",
);

const CONFIRM_STRONG = new RegExp(
  `${H}(?:מסתדר|מסתדרת|מתאים\\s+לנו|מתאימה\\s+לנו|סגור|סגרנו|קבענו|נקבע|קבוע|אין\\s+בעיה|נשמח\\s+לקבל\\s+אות)`
  + `|\\b(?:works\\s+for\\s+us|that\\s+works|it\\s+works|confirmed|booked|no\\s+problem)\\b`,
  "iu",
);
const CONFIRM_WEAK_START = new RegExp(`^\\s*(?:[וש]?(?:כן|בסדר|בטח|מעולה|בשמחה|אפשר|ודאי|בוודאי)${E}|(?:yes|sure|ok|okay|of\\s+course|absolutely)\\b)`, "iu");
const MEET = new RegExp(
  `${H}(?:נתראה|נתראים|מחכים\\s+ל|נחכה\\s+ל|אחכה\\s+ל|נשמח\\s+לראות|נפגש|ניפגש)`
  + `|\\b(?:see\\s+you|we(?:'ll|\\s+will)\\s+(?:be\\s+)?wait|look(?:ing)?\\s+forward\\s+to\\s+seeing)\\b`,
  "iu",
);
const HOLD = new RegExp(
  `${H}[וש]?(?:שמרתי|שמרנו|נשמור|אשמור|שריינתי|שריינו|נשריין|אשריין|הנחתי\\s+בצד|נניח\\s+בצד|הפרשתי|נפריש)\\s+(?:\\S+\\s+){0,4}?(?:לך|לכם|עבורך|עבורכם|בשבילך|בשבילכם)${E}`
  + `|${H}[וש]?(?:שמרתי|שמרנו|נשמור|אשמור|שריינתי|שריינו|נשריין|אשריין)\\s+(?:לך|לכם|עבורך|עבורכם)${E}`
  + `|\\b(?:i(?:'ve|\\s+have)?|we(?:'ve|\\s+have)?|i(?:'ll|\\s+will)|we(?:'ll|\\s+will))\\s+(?:held|reserved|put\\s+aside|set\\s+aside|hold|reserve|keep)\\b[^.!?]{0,40}\\bfor\\s+you\\b`,
  "iu",
);
const CALLBACK = new RegExp(
  `${H}[וש]?(?:נחזור|נתקשר|אחזור|אתקשר|יחזרו|יתקשרו|יחזור|יתקשר|תחזור|תתקשר)\\s+(?:אלי(?:ך|יך|כם)|לך|לכם)${E}`
  + `|\\b(?:we(?:'ll|\\s+will)|i(?:'ll|\\s+will)|someone\\s+will)\\s+(?:call|get\\s+back|contact)\\b`,
  "iu",
);
const DELIVERY = new RegExp(
  `${H}[וש]?(?:יגיע|תגיע|יגיעו|תקבל|תקבלי|תקבלו|יהיה\\s+מוכן|תהיה\\s+מוכנה|יהיו\\s+מוכנים|יישלח|תישלח|יצא|תצא|נשלח\\s+לך|נשלח\\s+לכם|נביא|נגיע)${E}`
  + `|\\b(?:will\\s+(?:arrive|be\\s+ready|ship|be\\s+delivered|be\\s+there)|you(?:'ll|\\s+will)\\s+(?:get|receive)\\s+it)\\b`,
  "iu",
);
/** The customer asked to come, visit, drop off, pick up or set a time. */
const VISIT_ASK = /(?<![֐-׿\w])[וש]?(?:להגיע|לבוא|לקפוץ|להביא|להוריד|לאסוף|לתאם|לקבוע|פגישה|ביקור|אגיע|אבוא|אקפוץ|אביא|אאסוף|תור)(?![֐-׿\w])|\b(?:come|visit|drop\s+(?:it\s+)?off|pick\s+(?:it\s+)?up|meet|appointment|book|stop\s+by)\b/iu;

const sentencesOf = (s: string) => (String(s ?? "").match(/(?:https?:\/\/\S+|[^.!?\n]|(?<=\d)\.(?=\d))+[.!?]*/g) ?? []).map((x) => x.trim()).filter(Boolean);

/** The commitment a sentence makes, or null. */
export function commitmentIn(sentence: string, customerSaid = ""): string | null {
  const s = String(sentence ?? "").trim();
  if (!s || /[?？]\s*$/.test(s)) return null;
  const timed = TIME_ANCHOR.test(s);
  const hold = HOLD.exec(s);
  if (hold) return hold[0];
  if (!timed) return null;
  // "לא מסתדר" / "not booked" declines; it promises nothing.
  const strong = CONFIRM_STRONG.exec(s);
  const declined = strong && /(?:^|[\s,])(?:לא|אין|not|n't)\s*$/iu.test(s.slice(0, strong.index));
  const m = (declined ? null : strong) ?? MEET.exec(s) ?? CALLBACK.exec(s) ?? DELIVERY.exec(s)
    ?? (VISIT_ASK.test(customerSaid) ? CONFIRM_WEAK_START.exec(s) : null);
  return m ? s.slice(0, 80) : null;
}

/** Every sentence of a reply that commits, with what it committed to. */
export function commitmentsIn(reply: string, customerSaid = ""): Array<{ sentence: string; match: string }> {
  return sentencesOf(reply).map((sentence) => ({ sentence, match: commitmentIn(sentence, customerSaid) })).filter((x): x is { sentence: string; match: string } => !!x.match);
}

interface Src { id: string; kind: string; text: string; ok?: boolean; action?: boolean }
const SCHEDULING_TOOL = /availability|calendar|slot|schedul|booking|appointment|meeting|reserv/i;
const norm = (s: string) => String(s ?? "").toLowerCase().replace(/[֑-ׇ]/g, "").replace(/[״"׳']/g, "").replace(/\s+/g, " ").trim();

/**
 * Backed by this turn: an action tool that succeeded, a scheduling read tool that answered, or a declared action or
 * fact claim that checked out and shares the sentence's words or numbers.
 */
export function commitmentBacked(sentence: string, sources: Map<string, Src>, verifiedClaims: Array<{ kind: string; value: string }>): boolean {
  for (const s of sources.values()) {
    if (s.kind !== "tool" || !s.ok) continue;
    if (s.action) return true;
    if (SCHEDULING_TOOL.test(String(s.text ?? "").split(/\s/)[0] ?? "")) return true;
  }
  const sent = norm(sentence);
  return verifiedClaims.some((c) => {
    if (c.kind !== "action" && c.kind !== "fact") return false;
    const v = norm(c.value);
    if (!v) return false;
    const nums = v.match(/\d+(?::\d+)?/g) ?? [];
    if (nums.length && nums.every((n) => sent.includes(n))) return true;
    const ws = v.split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 3);
    return ws.length > 0 && ws.filter((w) => sent.includes(w)).length / ws.length >= 0.5;
  });
}

export const COMMITMENT_REASON = /^the reply states a commitment no tool or knowledge of this turn backs \("(.+?)"\)/;
export const commitmentReason = (match: string) =>
  `the reply states a commitment no tool or knowledge of this turn backs ("${match.replace(/"/g, "'").slice(0, 80)}"): do not confirm or promise a time, a visit, a pickup, a hold, a reservation or a call-back; say what a source of this turn says (the opening hours as written, for example), or say a person from the team will get back to coordinate and set handoff`;
