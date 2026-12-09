/**
 * What to prefetch for this message, decided in code with no model call (the doc's component 5): keyword cues, and a
 * short embedding match against cached cue phrases for what the keywords miss. "היי" cues nothing.
 */
import { ORDER_ASK } from "../gates";
import type { TaskType } from "./flags";
import { modelTerms } from "../../model-terms";

export interface Cues { knowledge: boolean; products: boolean; orders: boolean; why: string[] }

const H = "(?<![\\u0590-\\u05FF\\w])";
const E = "(?![\\u0590-\\u05FF\\w])";
const re = (words: string) => new RegExp(`${H}(?:[והבלמש]{0,2})(?:${words})${E}`, "iu");

export const ORDER_CUE = re("הזמנה|הזמנתי|ההזמנה|הזמנות|משלוח|המשלוח|שליח|חבילה|החבילה|מעקב|הגיע|הגיעה|הגיעו|לא הגיע|החלפה|להחליף|החזרה|להחזיר|זיכוי|ביטול|לבטל|order|orders|delivery|shipping|tracking|refund|return|exchange|cancel");
// Always the business's own facts (2026-11-23, dev: "מה שעות הפעילות שלכם?" was handed over with the hours in the
// knowledge): hours, open, address, branch, phone, delivery.
export const KNOWLEDGE_CUE = re("מדיניות|תקנון|שעות|שעה|פתוחים|פתוח|פתוחה|נפתח|נסגר|סגורים|ימי|ימים|עובדים|פעילות|סניף|סניפים|כתובת|מיקום|איפה אתם|טלפון|משלוח|משלוחים|משלוחים|עלות משלוח|זמן משלוח|אחריות|החזרות|החלפות|קופון|קוד|הנחה|מבצע|תשלום|תשלומים|לשלם|משלמים|מזומן|ביט|אשראי|איסוף|policy|hours|open|warranty|coupon|discount|payment|pickup|address");
// A product's attribute is a product question (2026-11-23, prod replay: "איזה גוון יתאים לי?" read only the knowledge
// and was handed over; v2 listed the four shades from the product).
export const PRODUCT_CUE = re("מוצר|מוצרים|דגם|דגמים|מידה|מידות|צבע|צבעים|גוון|גוונים|חומר|עשוי|עשויה|עשויים|עץ|במבוק|פרספקס|פלסטיק|מתכת|עור|בד|כותנה|שקוף|שקופה|תמונה|תמונות|צילום|גודל|קטן|גדול|קומפקטי|מלאי|במלאי|מחיר|עולה|כמה עולה|יש לכם|יש לך|מחפש|מחפשת|מתאים|מתאימה|צריך|צריכה|להמליץ|תמליץ|תמליצי|ממליץ|ממליצה|ממליצים|המלצה|ערכה|ערכת|ערכות|קיט|רוחב|אורך|עומק|גובה|משקל|ס\"מ|product|size|colou?r|material|stock|price|cost|fit|recommend|is there|do you have|have you got|looking for|need");

/** Phrases whose meaning, by embedding, also cues a part (cached once per process). */
export const CUE_PHRASES: Record<"knowledge" | "products" | "orders", string[]> = {
  orders: ["where is my package", "איפה החבילה שלי", "מתי זה יגיע אליי", "I want to swap what I bought"],
  knowledge: ["what are your opening hours", "מה המדיניות שלכם", "how do I use the coupon", "האם אפשר לשלם בתשלומים"],
  products: ["I need something for my kitchen", "אני מחפשת משהו שיתאים לי", "do you have this in black", "מה ההבדל בין הדגמים"],
};

const SMALL_TALK = /^\s*(?:היי+|הי+|שלום|בוקר טוב|ערב טוב|צהריים טובים|אהלן|hello|hi+|hey|good (?:morning|evening)|תודה(?: רבה)?|thanks?|thank you|ok(?:ay)?|אוקיי?|סבבה|מעולה|כן|לא|yes|no|👍|🙏|❤️|😊)[\s!.?🙏😊❤️👍]*$/iu;
/** A greeting, thanks or yes/no alone: the small fast model, and nothing extra fetched. */
export const smallTalk = (incoming: string) => SMALL_TALK.test(String(incoming ?? "").trim());

export function keywordCues(incoming: string, card?: { stage?: string | null; pendingOrder?: boolean }): Cues {
  const t = String(incoming ?? "");
  const why: string[] = [];
  if (smallTalk(t)) return { knowledge: false, products: false, orders: false, why: ["small_talk"] };
  // The engine's own order words too (Smoovee 2026-11-24: "מגיעים ההזמנות ? יש לי 2 בדרך" had no order cue).
  const orders = ORDER_CUE.test(t) || ORDER_ASK.test(t) || !!card?.pendingOrder || /order|החלפה|החזרה|משלוח/i.test(String(card?.stage ?? ""));
  // Any question reads the knowledge, an order question too (2026-11-23, prod replay: "נשמח להגיע לנשר, האם שם ניתן לשלם
  // במקום?" cued orders on "להגיע" and so no knowledge, and the policy that answers it was never fetched).
  const asked = KNOWLEDGE_CUE.test(t) || /\?|מה|איך|למה|האם|מתי|כמה|אפשר|ניתן|what|how|why|when|can i/i.test(t);
  // A model the customer names ("תמי 4", "iPhone 15"): the store and the knowledge are read for it (2026-12-09, prod
  // Smoovee: the voice note "בוא ננסה לבדוק על משטח לטמי 4" read nothing at all).
  const model = modelTerms(t).length > 0;
  // A worded statement with no question mark (a voice note's transcript, "זה לא עובד לכן אני פונה") is still an ask:
  // three words or more read the knowledge.
  const worded = (t.replace(/\[[^\]]*\]/g, " ").match(/[\p{L}]{2,}/gu) ?? []).length >= 3;
  const knowledge = asked || model || worded;
  const products = PRODUCT_CUE.test(t) || model;
  if (orders) why.push("orders:kw");
  if (knowledge) why.push(asked ? "knowledge:kw" : model ? "knowledge:model" : "knowledge:worded");
  if (products) why.push(PRODUCT_CUE.test(t) ? "products:kw" : "products:model");
  return { knowledge, products, orders, why };
}

const cos = (a: number[], b: number[]) => {
  let d = 0, na = 0, nb = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) { d += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? d / Math.sqrt(na * nb) : 0;
};
let cached: Promise<Record<string, number[][]>> | null = null;
export function resetCueCache() { cached = null; }

/**
 * Adds what the keywords missed, from an embedding of the message against the cue phrases; never removes a cue.
 * Bounded by `ms`: late or failed, the keyword cues stand.
 */
export async function embeddingCues(
  incoming: string,
  base: Cues,
  embed: (inputs: string[]) => Promise<number[][]>,
  ms: number,
  threshold = 0.55,
): Promise<Cues> {
  if (base.why.includes("small_talk") || (base.knowledge && base.products && base.orders)) return base;
  const run = async () => {
    cached ??= (async () => {
      const keys = Object.keys(CUE_PHRASES) as Array<keyof typeof CUE_PHRASES>;
      const vecs = await embed(keys.flatMap((k) => CUE_PHRASES[k]));
      let i = 0;
      return Object.fromEntries(keys.map((k) => [k, CUE_PHRASES[k].map(() => vecs[i++])]));
    })().catch((e) => { cached = null; throw e; });
    const [phr, [v]] = await Promise.all([cached, embed([String(incoming ?? "").slice(0, 400)])]);
    const out: Cues = { ...base, why: [...base.why] };
    for (const k of ["knowledge", "products", "orders"] as const) {
      if (out[k]) continue;
      if ((phr[k] ?? []).some((p) => cos(p, v) >= threshold)) { out[k] = true; out.why.push(`${k}:emb`); }
    }
    return out;
  };
  return await Promise.race([run(), new Promise<Cues>((r) => setTimeout(() => r(base), ms))]).catch(() => base);
}

const ACTION_CUE = re("לבטל|ביטול|להחליף|החלפה|להחזיר|החזרה|זיכוי|לשנות|שינוי כתובת|לעדכן|תבטלו|cancel|refund|exchange|return|change address");

/** The task type that sets the budget. */
export function taskType(incoming: string, cues: Cues): TaskType {
  const t = String(incoming ?? "");
  if (ACTION_CUE.test(t)) return "action";
  if (cues.products || cues.orders) return "fit";
  return "simple";
}
