/**
 * The comment judge's rules (Instagram plan P4 / B5.4b, 2026-12-14): data on the automation step, checked in code
 * before any model call. The first rule whose conditions all hold decides; none holds, the model decides.
 *
 * A rule: { id, when: { intents?, keywords?, postIds?, knownCustomer?, openDm?, hours? }, then: { outcome?, action? } }
 * - intents: price | size | stock | link | complaint | spam, each a fixed keyword list (Hebrew and English);
 *   keywords: the business's own words. Either list matches when ANY of its words is in the comment.
 * - hours: { from, to } in the business's hour of day (0 to 23), wrapping past midnight.
 * - then.outcome forces one of the judge's outcomes; then.action is dm_to_ai (move to DM, the AI employee takes it),
 *   never_public (the model decides, but never a public reply) or person.
 */

export type JudgeOutcome = "none" | "public" | "public_dm" | "dm" | "hide" | "person";
export const JUDGE_OUTCOMES: readonly JudgeOutcome[] = ["none", "public", "public_dm", "dm", "hide", "person"];
export type JudgeIntent = "price" | "size" | "stock" | "link" | "complaint" | "spam";

export const INTENT_WORDS: Record<JudgeIntent, string[]> = {
  price: ["כמה עולה", "כמה זה", "מחיר", "מחירים", "עלות", "כמה עולים", "price", "how much", "cost"],
  size: ["מידה", "מידות", "גודל", "סייז", "size", "sizes", "fit"],
  stock: ["במלאי", "מלאי", "נשאר", "יש עוד", "חזר", "יחזור", "stock", "available", "sold out", "restock"],
  link: ["לינק", "קישור", "איפה קונים", "איך מזמינים", "link", "where to buy", "how to order"],
  complaint: ["לא הגיע", "לא קיבלתי", "תלונה", "גרוע", "מאוכזב", "מאוכזבת", "החזר", "פגום", "never arrived", "refund", "complaint", "terrible", "damaged"],
  spam: ["בדקו את הפרופיל", "check my profile", "dm me for", "followers", "עוקבים בחינם", "crypto", "קריפטו", "bitcoin", "promo code at", "click the link in my bio"],
};

export interface JudgeRule {
  id: string;
  when?: {
    intents?: JudgeIntent[];
    keywords?: string[];
    postIds?: string[];
    knownCustomer?: boolean;
    openDm?: boolean;
    hours?: { from: number; to: number };
  };
  then: { outcome?: JudgeOutcome; action?: "dm_to_ai" | "never_public" | "person" };
}

export interface RuleFacts { text: string; postId: string; knownCustomer: boolean; openDm: boolean; hour: number }

export interface RuleDecision { ruleId: string; outcome?: JudgeOutcome; action?: "dm_to_ai" | "never_public" | "person" }

const norm = (s: string) => String(s ?? "").toLowerCase().replace(/\s+/g, " ").trim();
const hasAny = (text: string, words: string[]) => words.some((w) => w && text.includes(norm(w)));

export function intentsOf(text: string): JudgeIntent[] {
  const t = norm(text);
  return (Object.keys(INTENT_WORDS) as JudgeIntent[]).filter((k) => hasAny(t, INTENT_WORDS[k]));
}

function inHours(hour: number, h: { from: number; to: number }): boolean {
  const from = Number(h.from), to = Number(h.to);
  if (!Number.isFinite(from) || !Number.isFinite(to)) return true;
  return from <= to ? hour >= from && hour < to : hour >= from || hour < to;
}

function holds(rule: JudgeRule, f: RuleFacts): boolean {
  const w = rule.when ?? {};
  const t = norm(f.text);
  if (w.intents?.length && !w.intents.some((i) => INTENT_WORDS[i] && hasAny(t, INTENT_WORDS[i]))) return false;
  if (w.keywords?.length && !hasAny(t, w.keywords)) return false;
  if (w.postIds?.length && !w.postIds.includes(f.postId)) return false;
  if (typeof w.knownCustomer === "boolean" && w.knownCustomer !== f.knownCustomer) return false;
  if (typeof w.openDm === "boolean" && w.openDm !== f.openDm) return false;
  if (w.hours && !inHours(f.hour, w.hours)) return false;
  return true;
}

/** The first rule that holds, as a decision; null when none does (the model decides). Malformed rules are skipped. */
export function firstRule(rules: unknown, f: RuleFacts): RuleDecision | null {
  if (!Array.isArray(rules)) return null;
  for (const r of rules as JudgeRule[]) {
    if (!r || typeof r !== "object" || !r.then) continue;
    const outcome = r.then.outcome && JUDGE_OUTCOMES.includes(r.then.outcome) ? r.then.outcome : undefined;
    const action = ["dm_to_ai", "never_public", "person"].includes(String(r.then.action)) ? r.then.action : undefined;
    if (!outcome && !action) continue;
    if (holds(r, f)) return { ruleId: String(r.id ?? ""), ...(outcome ? { outcome } : {}), ...(action ? { action } : {}) };
  }
  return null;
}
