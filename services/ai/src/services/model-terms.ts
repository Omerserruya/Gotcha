/** The models a message names (pure; knowledge.service and the v3 cues both read it). */
import { soundFold } from "./sound-alike";

/** A word before a number that is a measure or a count, never a model ("עד 4", "פי 2", "גיל 3"). */
const NOT_A_MODEL = new Set(["עד", "פי", "גיל", "בגיל", "מעל", "מתחת", "תוך", "כל", "בן", "בת", "שעה", "שעות", "יום", "ימים", "שבוע", "שבועות", "חודש", "חודשים", "שנה", "שנים", "מספר", "מס", "הזמנה", "קומה", "דירה", "רחוב", "מידה", "גודל", "מחיר", "שקל", "שח", "ש״ח", "אחוז", "up", "to", "for", "size", "order", "no", "number", "age", "under", "over", "than", "about", "and", "or", "the", "of"]);
/**
 * The models the ask names: a word and a number ("תמי 4", "iPhone 15", "לטמי 4"), the word without a one-letter
 * prefix, each sound-folded ("טמי 4" and "תמי 4" are one). A chunk that names the customer's model is a strong hit
 * (2026-12-09, prod Smoovee: "תמי 4 רגיל" lost to five general vector matches; the "4" was dropped as a term).
 */
export function modelTerms(query: string): string[] {
  const out = new Set<string>();
  for (const m of String(query ?? "").matchAll(/(?<![\p{L}\d])(\p{L}{2,})[\s\u05BE-]?(\d{1,4})(?![\d.,:\/])/gu)) {
    let w = m[1].toLowerCase();
    if (NOT_A_MODEL.has(w)) continue;
    if (w.length > 3 && /^[הובלמשכ]/.test(w) && /[\u0590-\u05FF]/.test(w)) w = w.slice(1);
    // A Hebrew model word has three letters or more ("לי 2" in "יש לי 2 בדרך" is not a model).
    if (NOT_A_MODEL.has(w) || w.length < 2 || (/[\u0590-\u05FF]/.test(w) && w.length < 3)) continue;
    out.add(`${soundFold(w)} ${m[2]}`);
  }
  return [...out].slice(0, 4);
}
/** Whether a text names one of these models, as words (folded; "תמי 4" in "תמי 4 פרימו", never in "תמי 45"). */
export function namesModel(text: string, models: string[]): boolean {
  if (!models.length) return false;
  const t = soundFold(String(text ?? "").toLowerCase());
  return models.some((m) => {
    const [w, n] = [m.slice(0, m.lastIndexOf(" ")), m.slice(m.lastIndexOf(" ") + 1)];
    const esc = w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?<![\\p{L}\\d])[הובלמשכ]?${esc}[\\s\\u05BE-]?${n}(?![\\d])`, "u").test(t);
  });
}

