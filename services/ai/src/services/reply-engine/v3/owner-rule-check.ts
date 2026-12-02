/**
 * The owner's rules beat the knowledge and the catalogue, checked on the draft (2026-12-02, Omer: "the knowledge wins
 * over the rules, and it should be the other way around"; Alea: the employee's rule "לא לתת מחירים של התקנה בלי לבדוק
 * איתי לפני" sat in the prompt, the knowledge had "התקנה 400 ש״ח + מע״מ", and the reply quoted it three times).
 *
 * The prompt already says the rule wins; the model still followed the knowledge. So the draft is checked after the
 * claim verifier by one small judge call that reads the owner's rules (rules, never-say topics, hand-over rules) by
 * their MEANING, not their words ("הצעת מחיר" covers "כמה עולה ההתקנה"), and names the sentences that break one.
 *
 *   broken, and a person decides (the rule says to check first, or it is a hand-over rule), or too little is left
 *          -> the sentences go and the turn is an owner_rule hand-over (a hand-over rule is cited by its number)
 *   broken, otherwise -> the sentences go and the rest is sent
 *   the judge fails or is late -> the reply goes as it was (marked in the trace): a judge error never blocks a turn
 *
 * Generic: no tenant's words in code. owner-price.ts stays as the deterministic first line for prices.
 * OWNER_RULE_CHECK=off turns this off.
 */
import type { OwnerRules } from "../owner-rules";

export type RuleSource = "rule" | "never" | "handover";
export interface NumberedRule { id: string; source: RuleSource; n: number; text: string }
export interface BrokenRule { rule: NumberedRule; sentences: string[]; needsPerson: boolean }
export interface RuleCheckInput { rules: NumberedRule[]; incoming: string; reply: string; locale: "he" | "en" }
/** null: the judge could not answer (error, timeout, unreadable). */
export type RuleCheck = (i: RuleCheckInput) => Promise<{ broken: BrokenRule[] } | null>;

export const ownerRuleCheckOn = (env: NodeJS.ProcessEnv = process.env) => String(env.OWNER_RULE_CHECK ?? "").trim().toLowerCase() !== "off";
export const RULE_CHECK_MS = 3_000;

/** The owner's rules with the ids the judge answers with: R1.., N1.., H1.. (H keeps the hand-over list's own number). */
export function numberedRules(o: OwnerRules | null | undefined): NumberedRule[] {
  if (!o) return [];
  return [
    ...(o.rules ?? []).map((text, i) => ({ id: `R${i + 1}`, source: "rule" as const, n: i + 1, text })),
    ...(o.never ?? []).map((text, i) => ({ id: `N${i + 1}`, source: "never" as const, n: i + 1, text })),
    ...(o.handover ?? []).map((text, i) => ({ id: `H${i + 1}`, source: "handover" as const, n: i + 1, text })),
  ].filter((r) => String(r.text ?? "").trim());
}

export const RULE_CHECK_SYSTEM = [
  "You check ONE draft reply of a business's customer-service assistant against the business owner's rules, before it is sent.",
  "The owner's rules beat the knowledge base, the store's catalogue and tool results: a rule that forbids saying or doing something, or allows it only after a condition (check with the owner first, only for some customers, only in some cases), is BROKEN when the draft says or does that thing, even when the knowledge or the catalogue has it.",
  "Match the rule's meaning, not its words: a rule about price quotes covers a reply that says what something costs; a rule about delivery promises covers a reply that names a delivery day; a rule about a topic covers any sentence that gives that topic's facts.",
  "NOT broken: a rule about inventing, guessing or changing facts, by a fact the context gives; a rule, by asking the customer a question, by declining, or by saying a person from the team will check or continue; a hand-over rule (H), by a draft that hands over or says a person will continue; a rule whose condition is not met in this conversation.",
  "A hand-over rule (H) is broken only when its situation is happening now and the draft answers it itself instead of saying a person will continue.",
  "Answer JSON only: {\"broken\":[{\"rule\":\"R1\",\"sentences\":[\"<each sentence of the draft that breaks it, copied exactly>\"],\"needs_person\":true}]}.",
  "needs_person is true when the rule says the owner or a person decides or must check first, or it is a hand-over rule; false when the rule only forbids saying something.",
  "Nothing broken: {\"broken\":[]}.",
].join("\n");

export function ruleCheckUser(i: RuleCheckInput): string {
  const label = (r: NumberedRule) => (r.source === "never" ? "never say or bring up" : r.source === "handover" ? "hand the conversation to a person when" : "rule");
  return [
    "## The owner's rules",
    ...i.rules.map((r) => `${r.id} (${label(r)}): ${r.text}`),
    "",
    "## The customer's message",
    String(i.incoming ?? "").slice(0, 1500),
    "",
    "## The draft reply",
    String(i.reply ?? "").slice(0, 3000),
  ].join("\n");
}

/** The judge's JSON, read strictly: unknown rule ids and sentences that are not in the draft are dropped. */
export function readRuleCheck(raw: unknown, rules: NumberedRule[], reply: string): { broken: BrokenRule[] } | null {
  let j: any = raw;
  if (typeof raw === "string") {
    const t = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "");
    try { j = JSON.parse(t); } catch { return null; }
  }
  if (!j || typeof j !== "object" || !Array.isArray(j.broken)) return null;
  const byId = new Map(rules.map((r) => [r.id.toUpperCase(), r]));
  const norm = (s: string) => String(s ?? "").replace(/\s+/g, " ").trim();
  const draft = norm(reply);
  const broken: BrokenRule[] = [];
  for (const b of j.broken) {
    const rule = byId.get(String(b?.rule ?? "").trim().toUpperCase());
    if (!rule) continue;
    const sentences = (Array.isArray(b?.sentences) ? b.sentences : []).map((s: unknown) => norm(String(s ?? ""))).filter((s: string) => s.length >= 2 && draft.includes(s));
    broken.push({ rule, sentences, needsPerson: b?.needs_person === true || rule.source === "handover" });
  }
  return { broken };
}

type Generate = (p: any) => Promise<{ content?: string | null; usage?: any }>;
/** The judge on a generator (the engine's own: billing, logging and the platform scope are the main call's). */
export function judgeWith(generate: Generate, base: { tenantId: string; model: string; metadata: any; signal?: AbortSignal }): RuleCheck {
  return async (i) => {
    if (!i.rules.length || !String(i.reply ?? "").trim()) return { broken: [] };
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), RULE_CHECK_MS);
    const onAbort = () => ac.abort();
    base.signal?.addEventListener("abort", onAbort);
    try {
      const r = await generate({
        tenantId: base.tenantId, model: base.model, signal: ac.signal, maxTokens: 600,
        reasoningEffort: (process.env.OWNER_RULE_CHECK_EFFORT || "minimal") as any,
        responseFormat: { type: "json_object" },
        messages: [{ role: "system", content: RULE_CHECK_SYSTEM }, { role: "user", content: ruleCheckUser(i) }],
        metadata: { ...base.metadata, step: "owner_rule_check" },
      });
      return readRuleCheck(r?.content ?? "", i.rules, i.reply);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      base.signal?.removeEventListener("abort", onAbort);
    }
  };
}

const sentencesOf = (t: string) => String(t ?? "").match(/(?:https?:\/\/\S+|[^.!?？\n]|(?<=\d)\.(?=\d))+[.!?？]*\s*/g) ?? [];

export interface RuleOutcome {
  reply: string;
  handoff: string | null;
  /** For the trace. */
  held: { rules: string[]; sentences: number; kept: boolean; person: boolean };
}

/**
 * What the turn sends once a rule is broken. The broken sentences go (a sentence of the draft that holds one of the
 * judge's quotes; none quoted: the whole draft). A person decides, or fewer than 3 words or a lone question are left:
 * an owner_rule hand-over, with what is left kept beside it.
 */
export function applyBrokenRules(reply: string, broken: BrokenRule[]): RuleOutcome | null {
  if (!broken.length) return null;
  const quotes = broken.flatMap((b) => b.sentences);
  const pieces = sentencesOf(reply);
  const hit = (s: string) => quotes.some((q) => s.replace(/\s+/g, " ").includes(q) || q.includes(s.replace(/\s+/g, " ").trim()));
  const kept = quotes.length ? pieces.filter((s) => !hit(s)).join("").replace(/\s+/g, " ").trim() : "";
  const words = kept.split(/\s+/).filter(Boolean).length;
  const enough = words >= 3 && !/[?？]\s*$/.test(kept);
  const person = broken.some((b) => b.needsPerson);
  const first = broken.find((b) => b.rule.source === "handover") ?? broken[0];
  const handoff = person || !enough
    ? first.rule.source === "handover"
      ? `owner rule ${first.rule.n}: ${first.rule.text.slice(0, 120)}`
      : `owner_rule: the reply would break the owner's rule (${first.rule.text.slice(0, 120)})`
    : null;
  return {
    reply: enough ? kept : "",
    handoff,
    held: { rules: broken.map((b) => b.rule.id), sentences: quotes.length, kept: enough, person },
  };
}
