/**
 * An owner's "no prices" rule, held in code (2026-12-02, Alea: the employee's rule "לא לתת מחירים של התקנה בלי לבדוק
 * איתי לפני" sat in the prompt only; the knowledge had "התקנה 400 ש״ח + מע״מ", the model quoted it, and the verifier
 * passed it because it checks a claim against its source, not against the owner's rules. Three times, 26.11 to 02.12).
 *
 * A rule bans prices when, in one of its clauses, a negation governs a price word ("לא לתת מחירים", "אין למסור הצעת
 * מחיר", "don't quote prices"; see GOVERNS), or a "never say" topic that is a price. It may name a topic ("מחירים של התקנה", "מחיר התקנה"): then only a
 * price about that topic is held (the topic named in the sentence that holds the price, or in her message).
 * A hand-over rule about a price ask ("הצעת מחיר", "כמה עולה") means the same for a price from the knowledge; a price
 * read from the store's own catalogue or order is a list price, not a quote, and is not held by it.
 * A held price never goes out: the sentences holding it are cut and the turn is an owner_rule hand-over.
 */
import type { OwnerRules } from "../owner-rules";

export interface PriceBan {
  /** The topics the rule limits prices on (word stems); empty: every price. */
  topics: string[];
  source: "rule" | "never" | "handover";
  /** The owner's words, for the trace and the hand-over reason. */
  rule: string;
  /** A hand-over rule's number (1-based), as the model cites it. */
  number?: number;
}

const H = "(?<![\\u0590-\\u05FF\\w])";
const E = "(?![\\u0590-\\u05FF\\w])";
const PRICE_WORD_SRC = `[והבלמש]{0,2}(?:מחיר|מחירים|מחירון|מחירי|הצעת\\s+מחיר|הצעות\\s+מחיר|עלות|עלויות|תמחור|כמה\\s+עול(?:ה|ות|ים))`;
const PRICE_WORD = new RegExp(`${H}${PRICE_WORD_SRC}${E}|\\b(?:prices?|pricing|quotes?|quotations?|costs?|how\\s+much)\\b`, "iu");
const NEG_SRC = `(?:${H}(?:לא|אין|אסור|בלי|ללא|אל|אף\\s+פעם)${E}|\\b(?:no|not|never|don'?t|do\\s+not|without)\\b)`;
const PRICE_ANY_SRC = `(?:${H}${PRICE_WORD_SRC}${E}|\\b(?:prices?|pricing|quotes?|quotations?|costs?|how\\s+much)\\b)`;
/**
 * The negation governs the price word (2026-12-14, AMITTA): "לא לתת מחירים", "אין למסור הצעת מחיר", "don't quote
 * prices", or the passive "מחירים לא נותנים", "prices must not be given". A negation anywhere in the rule is not
 * enough: "מחיר של מוצר זו לא הבטחה על כסף, עונים עליו לבד" lets the bot answer prices, and "...לא נשלח פעמיים ...
 * כשמדברים על מחיר" negates a link, not the price. Read clause by clause.
 */
const GOVERNS = new RegExp(`${NEG_SRC}(?:\\s+\\S+){0,3}?\\s+${PRICE_ANY_SRC}`, "iu");
const GOVERNS_PASSIVE = new RegExp(`${PRICE_ANY_SRC}(?:\\s+\\S+){0,2}?\\s+${NEG_SRC}\\s+(?:to\\s+)?(?:be\\s+)?(?:לתת|נותנים|נותנת|נותן|למסור|מוסרים|מוסרת|נמסר(?:ים|ות)?|אומרים|לומר|לציין|מציינים|שולחים|לשלוח|given|quoted|shared|disclosed|sent|told|mentioned)`, "iu");
/** A clause telling the bot to answer itself ("עונים עליו לבד", "answer it yourself"): never a ban. */
const ANSWER_SELF = new RegExp(`${H}(?:עונים|עונה|עונות|לענות|תעני|עני)${E}(?:\\s+\\S+){0,2}?\\s+לבד${E}|\\banswer\\b(?:\\s+\\S+){0,3}?\\s+(?:yourself|directly|on\\s+your\\s+own)\\b`, "iu");
const clausesOf = (rule: string) => String(rule ?? "").split(/[.,:;!?\n]+|\s-\s|\.\.\./u).map((c) => c.trim()).filter(Boolean);
/** The clause of a rule that holds prices back, or null. */
function banningClause(rule: string): string | null {
  for (const c of clausesOf(rule)) {
    if (!PRICE_WORD.test(c) || ANSWER_SELF.test(c)) continue;
    if (GOVERNS.test(c) || GOVERNS_PASSIVE.test(c)) return c;
  }
  return null;
}
/**
 * A rule about inventing or changing prices, not about giving them ("לא להמציא מחירים", "לא לתת מחיר שלא מופיע באתר",
 * "never guess a price"): the grounding rules already hold it; it bans nothing.
 */
const ABOUT_INVENTING = new RegExp(`${H}(?:להמציא|לנחש|לשנות|לעגל|ממציא|תמציא|תנחש)${E}|${H}(?:ש|ה)?(?:לא\\s+מופיע|לא\\s+כתוב|לא\\s+קיים|מופיע(?:ים|ות)?\\s+(?:רק\\s+)?ב)|רק\\s+(?:לפי|מ)|\\b(?:invent|make\\s+up|guess|made[-\\s]up|only\\s+(?:from|as)|not\\s+(?:listed|on\\s+the))\\b`, "iu");
/** The topic word right after the price word: "מחירים של התקנה", "מחיר התקנה", "price of installation". */
const TOPIC_AFTER = new RegExp(`${H}${PRICE_WORD_SRC}(?:\\s+(?:של|על|עבור|ל|for|of|on))?\\s+([\\u0590-\\u05FFA-Za-z]{3,})`, "iu");
const NOT_A_TOPIC = /^(?:בלי|ללא|לפני|אחרי|אם|עד|כי|או|וגם|את|זה|זו|ללקוח|ללקוחות|לקוח|לקוחות|באתר|בצאט|בצ'אט|בטלפון|מראש|בכלל|לבד|without|before|unless|to|the|customers?|until|any)$/iu;

const root = (w: string) => w.replace(/^[והבלמשכ]{1,2}(?=[֐-׿]{3,})/u, "").replace(/(?:ות|ים|ה|ת)$/u, "").toLowerCase();

function topicsOf(text: string): string[] {
  const m = TOPIC_AFTER.exec(text);
  const w = m?.[1] ?? "";
  if (!w || NOT_A_TOPIC.test(w)) return [];
  const r = root(w);
  return r.length >= 2 ? [r] : [];
}

/** The owner's rules that hold prices back. */
export function ownerPriceBans(owner: OwnerRules | null | undefined): PriceBan[] {
  if (!owner) return [];
  const out: PriceBan[] = [];
  for (const rule of owner.rules ?? []) {
    if (!PRICE_WORD.test(rule) || ABOUT_INVENTING.test(rule)) continue;
    const clause = banningClause(rule);
    if (clause) out.push({ topics: topicsOf(clause), source: "rule", rule });
  }
  for (const rule of owner.never ?? []) if (PRICE_WORD.test(rule)) out.push({ topics: topicsOf(rule), source: "never", rule });
  (owner.handover ?? []).forEach((rule, i) => { if (PRICE_WORD.test(rule)) out.push({ topics: topicsOf(rule), source: "handover", rule, number: i + 1 }); });
  return out;
}

/** An amount of money: "400 ש״ח", "₪400", "400 + מע״מ", "$40", "40 NIS". */
const MONEY = /\d[\d,.]*\s*(?:₪|ש["״׳']?ח|שקל(?:ים)?|ils\b|nis\b|\$|usd\b)|₪\s*\d|\$\s*\d|\d[\d,.]*\s*\+\s*מע["״׳']?מ/iu;
const sentencesOf = (t: string) => String(t ?? "").match(/(?:https?:\/\/\S+|[^.!?？\n]|(?<=\d)\.(?=\d))+[.!?？]*\s*/g) ?? [];
const mentions = (text: string, topics: string[]) => {
  const words = String(text ?? "").split(/[^֐-׿A-Za-z]+/u).filter((w) => w.length >= 2).map(root);
  return topics.some((t) => words.some((w) => w === t || (t.length >= 3 && w.startsWith(t))));
};

export interface HeldPrice {
  ban: PriceBan;
  /** The reply without the sentences that hold the price. */
  cut: string;
  /** The amounts held, for the trace. */
  held: string[];
}

/**
 * The reply's prices an owner rule holds back, or null. `storeSourced(sentence)` says the amount in that sentence was
 * read from the store's catalogue or an order (a list price): a hand-over rule about quotes does not hold it.
 */
export function heldPrice(reply: string, incoming: string, bans: PriceBan[], storeSourced: (sentence: string) => boolean = () => false): HeldPrice | null {
  if (!bans.length || !MONEY.test(String(reply ?? ""))) return null;
  const sentences = sentencesOf(reply);
  for (const ban of bans) {
    const hit = sentences.filter((s) => MONEY.test(s)
      && (!ban.topics.length || mentions(s, ban.topics) || mentions(incoming, ban.topics))
      && !(ban.source === "handover" && storeSourced(s)));
    if (hit.length) {
      const cut = sentences.filter((s) => !hit.includes(s)).join("").replace(/\s+/g, " ").trim();
      return { ban, cut, held: hit.map((s) => MONEY.exec(s)?.[0] ?? "").filter(Boolean) };
    }
  }
  return null;
}

/** The hand-over reason for a held price (never shown to the customer). */
export function heldPriceReason(h: HeldPrice): string {
  const what = h.ban.topics.length ? `a price of ${h.ban.topics.join("/")}` : "a price";
  return h.ban.number ? `owner rule ${h.ban.number}: ${what} goes to a person` : `owner_rule: ${what} is the owner's to give (${h.ban.rule.slice(0, 120)})`;
}
