/**
 * The customer's newest message is answered first (2026-12-04, Supervisor's dev demo, Strongful ca100be1 turn 3:
 * "מה שעות הפתיחה בגלילות?" got only the exchange half left over from turn 2. The draft said the hours are not stated
 * AND gave the exchange; the not-stated cut removed the hours sentence and sent the leftover as the whole answer).
 *
 * A sentence is "about" the newest message when it shares a content word with it (Hebrew prefixes ו/ה/ב/ל/מ/ש/כ
 * stripped, short and function words ignored). Lexical and deliberately simple: used only to stop a cut from leaving
 * an answer to something else in place of the answer to what was just asked.
 */

const STOP = new Set([
  "מה", "איך", "כמה", "מתי", "איפה", "למה", "האם", "יש", "אין", "את", "של", "על", "עם", "גם", "אבל", "או", "זה", "זו", "זאת",
  "אני", "אתם", "אתן", "אתה", "לי", "לך", "לכם", "שלי", "שלך", "שלכם", "אפשר", "רוצה", "רציתי", "תודה", "בבקשה", "היי", "שלום",
  "עוד", "כל", "רק", "שלנו", "לנו", "אותו", "אותה", "אותם", "כן", "לא", "הוא", "היא", "הם", "הן", "שם", "פה", "כאן", "אצלכם", "אצלך", "מאוד", "יותר", "פחות",
  "the", "and", "for", "you", "your", "what", "how", "when", "where", "which", "can", "does", "is", "are", "do", "have", "with",
  "about", "please", "thanks", "there", "this", "that",
]);

function stem(w: string): string {
  let s = w.toLowerCase().replace(/["'״׳]/g, "");
  // Hebrew: up to two one-letter prefixes (ו, ה, ב, ל, מ, ש, כ), keeping at least three letters.
  for (let i = 0; i < 2 && /^[והבלמשכ][֐-׿]{3,}$/u.test(s); i++) s = s.slice(1);
  // Final forms and a plural or feminine ending, so "שעות"/"שעה", "פתיחה"/"פתיחת" meet.
  s = s.replace(/ך$/u, "כ").replace(/ם$/u, "מ").replace(/ן$/u, "נ").replace(/ף$/u, "פ").replace(/ץ$/u, "צ");
  if (/^[֐-׿]{4,}$/u.test(s)) s = s.replace(/(?:ות|ימ|ה|ת)$/u, ""); // after the final forms, "ים" is "ימ"
  if (/^[a-z]{5,}$/.test(s)) s = s.replace(/(?:ing|es|s)$/, "");
  return s;
}

export function contentStems(text: string): Set<string> {
  const out = new Set<string>();
  for (const w of String(text ?? "").split(/[^\p{L}\p{N}"'״׳]+/u)) {
    // A question word with "ו" before it is still a question word ("ואיך", "ומה", 2026-12-08, dev demo ceb2f623).
    if (!w || STOP.has(w.toLowerCase()) || /^ו[֐-׿]{2,}$/u.test(w) && STOP.has(w.slice(1))) continue;
    const s = stem(w);
    if (s.length >= 3 && !STOP.has(s)) out.add(s);
  }
  return out;
}

/** The sentence shares a content word with the newest message. */
export function aboutIncoming(sentence: string, incoming: string): boolean {
  const want = contentStems(incoming);
  if (!want.size) return false;
  for (const s of contentStems(sentence)) if (want.has(s)) return true;
  return false;
}

/**
 * A cut that drops the only sentences about the newest message, leaving sentences about something else: the newest
 * ask would go unanswered while the reply looks like an answer.
 */
/** The newest message asks something: a question mark, or a question word or request opening one of its sentences. */
export function asksSomething(incoming: string): boolean {
  const t = String(incoming ?? "");
  if (/[?？]/.test(t)) return true;
  return t.split(/[.!\n]+/).some((x) => /^\s*(?:ו?(?:מה|מי|איך|כמה|מתי|איפה|היכן|למה|מדוע|האם|יש\s+לכם|אפשר|אפשרי|ניתן|תוכלו|תוכלי|תוכל|מעניין\s+אותי)|what|how|when|where|why|which|who|is\s+there|are\s+there|do\s+you|can\s+i|could\s+you)(?![\u0590-\u05FF\w])/iu.test(x));
}

export function cutLosesNewest(before: string[], after: string[], incoming: string, answers?: (sentence: string) => boolean): boolean {
  // Only a message that asks something can lose its answer (2026-12-04, dev rerun, Medina ccf5d0f0 turn 8: a name and a
  // phone carried "only a leftover remained").
  if (!asksSomething(incoming) || !contentStems(incoming).size) return false;
  const dropped = before.filter((s) => !after.includes(s));
  // A sentence that answers it in the data's own words also answers it (2026-12-05, dev 3x of c04017327, c6e76097 turn
  // 3: "יש בחום?" answered "יש בצבע מוקה" from the variations read this turn; only the cut "מוקה, שהוא גוון חום" shared
  // her word, so the answer left was read as a leftover and handed over).
  return dropped.some((s) => aboutIncoming(s, incoming)) && !after.some((s) => aboutIncoming(s, incoming) || !!answers?.(s));
}

/**
 * The reply asks for a detail the conversation card already holds (2026-12-04, Supervisor's dev demo, Medina cb3c1f64
 * turn 8: "מה תאריך החתונה המשוער שלך?" with "מועד החתונה=ספטמבר הבא" on the card since turn 2). A question sentence that
 * shares a content word with a collected detail's name, does not already carry its value (a confirmation), and does
 * not ask for another one ("עוד", "נוסף", "another"). Returns the detail, for a re-ask that names it.
 */
export function asksForGiven(reply: string, facts: Record<string, unknown> | null | undefined): { key: string; value: string } | null {
  const questions = String(reply ?? "").match(/[^.!?？\n]*[?？]/gu) ?? [];
  if (!questions.length) return null;
  const given = Object.entries(facts ?? {}).filter(([k, v]) => k && !k.startsWith("_") && String(v ?? "").trim());
  for (const q of questions) {
    if (/(?<![֐-׿])(?:עוד|נוסף|נוספת|נוספים|נוספות|אחר|אחרת|אחרים)(?![֐-׿])|\b(?:another|else|other|more)\b/iu.test(q)) continue;
    const qs = contentStems(q);
    for (const [k, v] of given) {
      const value = String(v);
      if (contentStems(value).size && [...contentStems(value)].every((s) => qs.has(s))) continue;
      if ([...contentStems(k)].some((s) => qs.has(s))) return { key: k, value };
    }
  }
  return null;
}

/**
 * "Here are" products with none named (2026-12-04, Supervisor's dev demo, Medina turn 4: "הנה עוד שמלות עם תחרה
 * ומחוך..." and no card, because no product was named). "הנה"/"here are" followed, within two words, by a plural
 * product word: a generic one (דגמים, מוצרים, פריטים, אפשרויות) or a plural whose stem starts a word of the turn's
 * product names ("שמלות" beside "שמלת כלה COCO"). Null when it names a product (the caller checks that) or says none.
 */
const SHOW_HE = /(?<![֐-׿])(?:הנה|הינה)((?:\s+[֐-׿"'״׳A-Za-z0-9-]+){1,3})/gu;
const INFO_PLURAL = new Set(["פרטים", "שעות", "הוראות", "תנאים", "דרכים", "שלבים", "כתובות", "טיפים", "הסברים", "קישורים", "תשובות", "שאלות", "מועדים", "תאריכים", "ימים", "אפשרויותיך", "מחירים", "עלויות", "זמנים", "סניפים", "חנויות"]);
const GENERIC_PLURAL = new Set(["דגמים", "מוצרים", "פריטים", "אפשרויות", "סגנונות", "צבעים", "מידות"]);
export function promisesProducts(reply: string, titles: string[]): string | null {
  const titleWords = titles.flatMap((t) => String(t ?? "").toLowerCase().split(/[^\p{L}\p{N}]+/u)).filter((w) => w.length >= 3);
  for (const m of String(reply ?? "").matchAll(SHOW_HE)) {
    const words = m[1].trim().split(/\s+/).map((w) => w.replace(/^[ה]/u, ""));
    // The broad plural reads only the first word after "הנה" that is not a filler ("עוד", "כמה", "את").
    const firstContent = words.find((w) => !/^(?:עוד|כמה|את|לך|לכם|גם|שוב|כאן|פה|מספר)$/u.test(w)) ?? "";
    for (const w of words.slice(0, 3)) {
      if (GENERIC_PLURAL.has(w)) return m[0].trim();
      const pl = /^([֐-׿]{2,})(?:ות|ים)$/u.exec(w);
      if (pl && titleWords.some((t) => t.startsWith(pl[1]))) return m[0].trim();
      // Any plural noun shown "here" that is not information (2026-12-05, live rerun of 4a1bcae81, Medina c16e62a7
      // turn 4: "הנה עוד שמלות עם תחרה ומחוך, כולל דגם עם צווארון גבוה" beside titles that are names only, "LIEL").
      if (pl && w.length >= 4 && !INFO_PLURAL.has(w) && w === firstContent) return m[0].trim();
    }
  }
  const en = /\bhere (?:are|is) (?:some|a few|more|several|our)\b[^.!?]*/i.exec(String(reply ?? ""));
  return en ? en[0] : null;
}

/**
 * She asks to see products (2026-12-05, dev 3x replay of 99914b2db, Medina cc3aadbd turn 4: "אפשר לראות שמלות?"
 * answered "בטח! אחרי שתסתכלי, אפשר לתאם פגישה" with forty dresses read and none named, so no card could follow).
 * "Can I see", "show me": a request to be shown products, not a question about one. "יש תמונה לכל גוון?" asks whether a
 * picture exists, about a product: not this (the c30d7395 case).
 */
const SEE_ASK_HE = /(?:^|[^\u0590-\u05FF])(?:(?:אפשר|אפשרי|ניתן|רוצה|רציתי|אשמח|בא\s+לי)\s+(?:גם\s+|עוד\s+)?(?:לראות|לקבל\s+תמונ)|(?:ת|ה)רא(?:י|ה|ו)\s+לי|(?:ל)?הראות\s+לי)(?![\u0590-\u05FF])/u;
const SEE_ASK_EN = /\b(?:show\s+me|can\s+i\s+see|could\s+i\s+see|let\s+me\s+see)\b/i;
export function asksToSee(text: string): boolean {
  const t = String(text ?? "");
  return SEE_ASK_HE.test(t) || SEE_ASK_EN.test(t);
}
