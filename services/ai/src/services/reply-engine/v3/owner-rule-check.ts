import { contentStems } from "./newest-ask";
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
 * Which rules it reads (2026-12-02, prod replay of 150 turns: 13 extra hand-overs, the judge read "always start with a
 * friendly good morning", "answer in up to three lines", "search right away" and "never invent" as prohibitions): only
 * the rules that forbid or condition CONTENT or an ACTION (contentRules): every never-say topic and hand-over rule, and
 * an owner rule with a negation or a check-first condition that is not about style, format, tone, length, address,
 * searching or inventing. The rest belong to the prompt and are never cut on.
 * Who decides that a person gives it is the code, from the rule's own words (a hand-over rule, or a check-first rule),
 * never the judge. Too little left is never a hand-over by itself: one re-ask states the rule (engine).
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

const H = "(?<![\\u0590-\\u05FF\\w])";
const E = "(?![\\u0590-\\u05FF\\w])";
/** A negation: the rule forbids something. */
const NEGATION = new RegExp(`${H}[ו]?(?:לא|אין|אסור|אל|אף\\s+פעם|בשום\\s+אופן|לעולם\\s+לא)${E}|\\b(?:no|not|never|don'?t|do\\s+not|must\\s+not|without)\\b`, "iu");
/** A condition that a person or the owner checks first: the rule allows something only after it. */
export const CHECK_FIRST = new RegExp(`(?:לבדוק|לברר|לתאם|לאשר|לשאול)\\s+(?:איתי|אתי|עמי|עם\\s+(?:הבעלים|המנהל|הצוות|נציג|בעל\\s+העסק))|בלי\\s+(?:לבדוק|אישור|לאשר)|ללא\\s+(?:בדיקה|אישור)|(?:רק|אך\\s+ורק)\\s+(?:(?:אחרי|לאחר)\\s+(?:\\S+\\s+){0,3}?(?:אישור|בדיקה|ש?(?:אבדוק|נבדוק|אאשר|נאשר|יאשרו|יבדקו|יאשר|יבדוק)|ש?הבעלים|ש?מנהל|ש?בעל\\s+העסק|ש?הצוות|ש?נציג)(?![\\u0590-\\u05FF])|באישור|עם\\s+אישור)|באישור\\s+(?:שלי|הבעלים|מנהל)|\\b(?:check\\s+with\\s+(?:me|the\\s+owner|a\\s+person|the\\s+team)|without\\s+(?:checking|approval|my\\s+ok)|only\\s+(?:with\\s+(?:approval|my)|after\\s+(?:\\S+\\s+){0,2}?(?:approval|checking|i\\s+check|we\\s+check|my\\s+ok|the\\s+owner|a\\s+person|the\\s+team)))\\b`, "iu");
/** A rule about how to write or how to work, not what may be said: style, format, tone, greeting, length, address, searching, inventing. */
const STYLE = new RegExp(`${H}[והבלמש]{0,2}(?:שורה|שורות|פתיח|פתיחים|פתיחה|ברכה|ברכות|בוקר\\s+טוב|ערב\\s+טוב|צהריים\\s+טובים|שלום|אימוג'?י|אימוג׳י|סמיילי|טון|ידידות(?:י|ית)?|נימוס|מנומס|קצר|קצרה|קצרות|ארוך|ארוכה|אורך|מילים|משפטים|נקודות|רשימה|פורמט|לשון|נקבה|זכר|רשמי|גוף\\s+שני|לחפש|חיפוש|חפש|תחפש|להמציא|לנחש|ממציא|תמציא|תנחש|כוכביות|הדגשה|סימני\\s+קריאה)${E}|\\b(?:tone|greeting|greet|emoji|format|formal|lines?|sentences?|words?|bullet|short|length|style|search|look\\s+up|invent|guess|make\\s+up)\\b`, "iu");

/**
 * The rules the judge reads: every never-say topic (N) and hand-over rule (H), and the owner rules (R) that forbid or
 * condition content or an action. A positive rule ("always", "when she asks, search"), a rule about style or inventing,
 * is the prompt's, and is not sent.
 */
export function contentRules(o: OwnerRules | null | undefined): NumberedRule[] {
  return numberedRules(o).filter((r) => r.source !== "rule" || ((NEGATION.test(r.text) || CHECK_FIRST.test(r.text)) && !STYLE.test(r.text) && !NAME_FORMAT.test(r.text) && !honestyOnly(r.text)));
}

/**
 * A rule about how a product's name is written (2026-12-03, dev, a demo's rule "when recommending or saying an item
 * exists: always write the product's full name exactly as in the store"): a writing rule, the prompt's, like style.
 * The judge read "Astra או Oasis" as breaking it, and after the re-ask the turn went to a person with its claims
 * verified. Cards follow a named collection in code (cards.ts namedByCollection).
 */
const NAME_FORMAT = new RegExp(
  `${H}(?:לכתוב|לרשום|לציין|לנסח|לומר|להגיד)\\s+(?:\\S+\\s+){0,2}?(?:את\\s+)?(?:ה)?שם\\s+(?:ה)?(?:מוצר|פריט|דגם)|${H}(?:ה)?שם\\s+(?:ה)?(?:מוצר|פריט|דגם)\\s+(?:ה)?(?:מלא|המלא|המדויק|מדויק)|\\b(?:write|use|give|say|spell)\\s+(?:\\w+\\s+){0,2}?(?:the\\s+)?(?:full|exact|complete)\\s+(?:product\\s+)?names?\\b`,
  "iu",
);

/**
 * A rule whose only content is honesty or grounding (2026-12-03, prod, GOTCHA's own widget: "תענה רק מה שאתה יודע ! לא
 * לשקר" made the judge, which reads no sources, call grounded sentences lies, and both turns handed over). Whether a
 * sentence is true is the claims check's, against this turn's sources; the judge never reads such a rule. A rule that
 * also names a topic ("don't lie about delivery times, never promise a date") keeps that topic and is read.
 */
const HONESTY = new RegExp(
  `${H}[ו]?(?:לא|אל|אסור|אף\\s+פעם)\\s+(?:ל|ת)?(?:שקר|שקרים|לשקר|תשקר|תשקרי|משקר|משקרים|להטעות|תטעה|לרמות|תרמה|להמציא\\s+עובדות|לבדות|תבדה)${E}`
  + `|${H}[ו]?(?:תענה|תעני|לענות|עונים|תגיד|תגידי|לומר|להגיד|תכתוב|לכתוב)?\\s*(?:רק|אך\\s+ורק)\\s+(?:את\\s+)?(?:מה|על\\s+מה)\\s+(?:ש)?(?:אתה|את|אתם|אנחנו)?\\s*(?:יודע|יודעת|יודעים|בטוח|בטוחה|בטוחים|ידוע|כתוב|מופיע)(?:\\s+(?:בוודאות|בטוח|בידע|במידע|בחנות|באתר))?${E}`
  + `|${H}[ו]?(?:תהיה|תהיי|להיות)?\\s*(?:כן|כנה|אמין|אמינה|אמת|אמיתי|אמיתית|ישר|ישרה)${E}`
  // Grounding (2026-12-08, dev demo ceb2f623: "לא להמציא תנאים שאין בידע" and "לענות בדיוק לפי הידע" in a policy rule;
  // the judge, which reads no knowledge, cut a sentence the knowledge says word for word, and the turn handed over).
  + `|${H}[ו]?(?:לא|אל|אסור|אף\\s+פעם)\\s+(?:להמציא|תמציא|תמציאי|לבדות|להוסיף)\\s+(?:תנאים|תנאי|עובדות|מידע|פרטים|מחירים|מספרים|מדיניות|הבטחות)(?:\\s+(?:ש)?(?:אין|לא\\s+מופיע(?:ים|ות)?|לא\\s+כתוב(?:ים|ות)?)\\s+(?:ב)?(?:ה)?(?:ידע|מאגר|מסמכים|מידע))?${E}`
  + `|${H}[ו]?(?:לענות|תענה|תעני|עונים)\\s+(?:בדיוק\\s+|רק\\s+|אך\\s+ורק\\s+)?(?:לפי|מתוך|מן|על\\s+פי)\\s+(?:ה)?(?:ידע|מאגר\\s+הידע|מסמכים)${E}`
  + `|\\b(?:(?:do\\s+not|don'?t|never)\\s+(?:invent|make\\s+up|add)\\s+(?:terms|conditions|facts|details|policies|prices)(?:\\s+(?:that\\s+are\\s+)?not\\s+in\\s+the\\s+knowledge(?:\\s+base)?)?|answer\\s+(?:exactly\\s+|only\\s+)?(?:from|per|according\\s+to)\\s+the\\s+knowledge(?:\\s+base)?)\\b`
  + `|\\b(?:(?:do\\s+not|don'?t|never|no)\\s+(?:lie|lying|lies|mislead|deceive|make\\s+(?:things|stuff|facts)\\s+up|invent\\s+facts|fabricate)|(?:answer|say|reply\\s+with|tell)\\s+only\\s+what\\s+you\\s+(?:know|are\\s+sure\\s+of)|only\\s+what\\s+you\\s+know|be\\s+(?:honest|truthful|accurate)|tell\\s+the\\s+truth|always\\s+(?:be\\s+)?(?:honest|truthful))\\b`,
  "giu",
);
/** Words that are not a topic once the honesty part is gone ("!", "תמיד", "please", "the customer"). */
const FILLER = new RegExp(`^(?:ו?(?:תמיד|רק|גם|בבקשה|אף|פעם|לעולם|ללקוח|ללקוחה|ללקוחות|לקוח|לקוחה|לקוחות|הלקוח|הלקוחה|הלקוחות|עם|את|על|של|זה|כל|ה|ו|ש|אל|לא|אין|ממש|חשוב|מאוד|להם|לו|לה))$|^(?:always|please|the|to|a|an|customer|customers|and|or|very|important|never|just|only|you|with)$`, "iu");
/**
 * A rule as the judge reads it: its honesty and grounding parts out (a sentence that is only that goes; inside the rest
 * the phrase goes), because the judge reads no sources and cannot tell a quoted fact from an invented one (2026-12-08,
 * dev demo ceb2f623). Whether a fact is true is the claims check's. The rest of the rule (its topic, its hand-over) stays.
 */
export function forJudge(text: string): string {
  const t = String(text ?? "");
  const kept = t.split(/(?<=[.!?\n])\s+/u).filter((x) => x.trim() && !honestyOnly(x));
  HONESTY.lastIndex = 0;
  const out = kept.join(" ").replace(HONESTY, " ").replace(/\s+([,.;:)])/g, "$1").replace(/([:(])\s*,\s*/g, "$1 ").replace(/\s{2,}/g, " ").trim();
  HONESTY.lastIndex = 0;
  return out || t;
}

export function honestyOnly(text: string): boolean {
  const t = String(text ?? "");
  HONESTY.lastIndex = 0;
  if (!HONESTY.test(t)) return false;
  HONESTY.lastIndex = 0;
  const left = t.replace(HONESTY, " ").split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 2 && !FILLER.test(w));
  return left.length === 0;
}

/**
 * The rule itself says not to hand over for it ("ולא מעבירים לנציג רק כי...", "don't hand over"): a hand-over in its
 * name would break the very rule it enforces (2026-12-03, b8ad replay, Smoovee rule 2). Never the last resort's.
 */
const NO_HANDOVER = new RegExp(`${H}(?:ו?לא|אל|אין)\\s+(?:מעבירים|להעביר|תעביר|תעבירי|מעביר|מעבירה)(?:\\s+\\S+){0,2}?\\s+(?:לנציג|לנציגה|לאדם|לצוות|לבעלים)|\\b(?:do\\s+not|don'?t|never)\\s+(?:hand\\s+(?:it\\s+)?over|transfer|escalate)\\b`, "iu");
export const forbidsHandover = (r: NumberedRule) => r.source !== "handover" && NO_HANDOVER.test(r.text);

/** A person gives it: a hand-over rule, or a rule whose own words make it the owner's to check first. Never the judge's say. */
export const personDecides = (r: NumberedRule) => r.source === "handover" || CHECK_FIRST.test(r.text);

export const RULE_CHECK_SYSTEM = [
  "You check ONE draft reply of a business's customer-service assistant against the business owner's rules, before it is sent.",
  "The owner's rules beat the knowledge base, the store's catalogue and tool results: a rule that forbids saying or doing something, or allows it only after a condition (check with the owner first, only for some customers, only in some cases), is BROKEN when the draft says or does that thing, even when the knowledge or the catalogue has it.",
  "Match the rule's meaning, not its words: a rule about price quotes covers a reply that says what something costs; a rule about delivery promises covers a reply that names a delivery day; a rule about a topic covers any sentence that gives that topic's facts.",
  "NOT broken: a rule about inventing, guessing or changing facts, by a fact the context gives; a rule, by asking the customer a question, by declining, or by saying a person from the team will check or continue; a hand-over rule (H), by a draft that hands over or says a person will continue; a rule whose condition is not met in this conversation.",
  "A hand-over rule (H) is broken only when its situation is happening now and the draft answers it itself instead of saying a person will continue.",
  "Only CONTENT or an ACTION can break a rule: a price, a discount, a promise, a stock or delivery claim, a topic the owner keeps for himself. How the draft is written (its greeting, tone, length, format, address) never breaks a rule here, and a draft that greets, asks a question or answers briefly breaks nothing.",
  "A rule's instruction of what TO do (search the store, show a product card, offer the closest item, ask for a photo, send a guide) is never broken by a draft that does not do it: only a part that forbids or conditions content can be broken. A rule that says not to hand over is broken only by a hand-over.",
  "You do not see the knowledge or the sources: whether a fact is true, or comes from the knowledge, was checked before you. A rule's part about answering from the knowledge, being exact, or not inventing is never broken here.",
  "A fact the owner's rule states itself (something is not available, is not on the website, has no date, is not sold, is not done) beats any source: a draft that says the opposite, or sends the customer where the rule says not to, BREAKS that rule.",
  "When unsure, it is not broken.",
  "Answer JSON only: {\"broken\":[{\"rule\":\"R1\",\"sentences\":[\"<each sentence of the draft that breaks it, copied exactly>\"]}]}.",
  "Nothing broken: {\"broken\":[]}.",
].join("\n");

export function ruleCheckUser(i: RuleCheckInput): string {
  const label = (r: NumberedRule) => (r.source === "never" ? "never say or bring up" : r.source === "handover" ? "hand the conversation to a person when" : "rule");
  return [
    "## The owner's rules",
    ...i.rules.map((r) => `${r.id} (${label(r)}): ${forJudge(r.text)}`),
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
    // Who gives it is the rule's own words (personDecides), never the judge's.
    broken.push({ rule, sentences, needsPerson: personDecides(rule) });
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
  /** Nothing usable is left and no person decides: the engine asks once more with the rule stated. */
  reask: boolean;
  /** For the trace. */
  held: { rules: string[]; sentences: number; kept: boolean; person: boolean };
}

/** The owner_rule hand-over reason for a broken rule (a hand-over rule cited by its number). */
export function ruleHandoff(b: BrokenRule): string {
  return b.rule.source === "handover"
    ? `owner rule ${b.rule.n}: ${b.rule.text.slice(0, 120)}`
    : `owner_rule: the reply would break the owner's rule (${b.rule.text.slice(0, 120)})`;
}

/**
 * What the turn sends once a rule is broken. The broken sentences go (a sentence of the draft that holds one of the
 * judge's quotes; none quoted: the whole draft). A person decides (personDecides): an owner_rule hand-over, with what is
 * left kept beside it. Otherwise what is left is sent; fewer than 3 words or a lone question left: reask (never a
 * hand-over by itself).
 */
export function applyBrokenRules(reply: string, broken: BrokenRule[]): RuleOutcome | null {
  if (!broken.length) return null;
  const quotes = broken.flatMap((b) => b.sentences);
  const pieces = sentencesOf(reply);
  const hit = (s: string) => quotes.some((q) => s.replace(/\s+/g, " ").includes(q) || q.includes(s.replace(/\s+/g, " ").trim()));
  const kept = quotes.length ? pieces.filter((s) => !hit(s)).join("").replace(/\s+/g, " ").trim() : "";
  const words = kept.split(/\s+/).filter(Boolean).length;
  const enough = words >= 3 && !/[?？]\s*$/.test(kept);
  const deciding = broken.find((b) => b.needsPerson);
  const held = { rules: broken.map((b) => b.rule.id), sentences: quotes.length, kept: enough, person: !!deciding };
  if (deciding) return { reply: enough ? kept : "", handoff: ruleHandoff(deciding), reask: false, held };
  return { reply: enough ? kept : "", handoff: null, reask: !enough, held };
}

/** The re-ask's note: the rule, and what must go (the model writes the reply again without it). */
export function reaskNote(broken: BrokenRule[]): string {
  const lines = broken.map((b) => `- the owner's rule "${b.rule.text.slice(0, 200)}"${b.sentences.length ? `: leave out ${b.sentences.map((x) => `"${x.slice(0, 120)}"`).join(", ")}` : ""}`);
  return `Not sent: the reply breaks the business owner's rule, and the owner's rules beat the knowledge and the catalogue.\n${lines.join("\n")}\nWrite the reply again without that: answer the rest of what the customer asked, or ask her what she needs. Do not hand over for this rule.`;
}

/**
 * The model's own hand-over in the name of an owner hand-over rule, checked (2026-12-03, b8ad replay, Smoovee: "owner
 * rule 1: a device with no exact measurements" for "סמובי אליס 3 יחידות", an order of a product the store sells, and
 * after a claim re-ask). One small judge call reads whether that rule's situation is happening in her message; when it
 * is not, the engine asks once more with that said. The judge failing or late: the hand-over stands (fail-closed to a
 * person, as the model chose).
 */
export type HandoverCheck = (i: { rule: NumberedRule; incoming: string; lastReply: string; locale: "he" | "en" }) => Promise<boolean | null>;

export const HANDOVER_CHECK_SYSTEM = [
  "A business's customer-service assistant wants to hand the conversation to a person, citing ONE of the business owner's hand-over rules.",
  "Decide whether that rule's situation is happening in the customer's latest message (read with the assistant's previous reply).",
  "Read the rule's own condition literally: a rule about a device with no measurements does not apply to an order of a product by its name; a rule about a complaint does not apply to a question.",
  "When unsure, it applies.",
  "Answer JSON only: {\"applies\":true} or {\"applies\":false}.",
].join("\n");

export function readHandoverCheck(raw: unknown): boolean | null {
  let j: any = raw;
  if (typeof raw === "string") {
    const t = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "");
    try { j = JSON.parse(t); } catch { return null; }
  }
  return j && typeof j === "object" && typeof j.applies === "boolean" ? j.applies : null;
}

/** The owner hand-over rule a hand-over reason cites ("owner rule 1: ..."), or null. */
export function citedHandoverRule(reason: string | null | undefined, rules: NumberedRule[]): NumberedRule | null {
  // "owner rule 1: ..." as the hand-over how asks, and "owner_rule 1: ..." as the respond schema's prefix reads (2026-12-03,
  // replay of e996f2445: "owner_rule 1: tagging a story is not in the tools" was never checked).
  const m = /^owner[_\s]rule:?\s*(\d+)\b/i.exec(String(reason ?? "").trim());
  if (!m) return null;
  const n = Number(m[1]);
  return rules.find((r) => r.source === "handover" && r.n === n) ?? null;
}

/**
 * A hand-over rule whose condition is information not being found ("כשהמידע שהלקוחה ביקשה לא נמצא בידע או בחנות",
 * "when the answer is not in the knowledge"). Omer's standing rule is to search before "don't know" (2026-12-05, prod
 * replay of c0df2214b: such a rule was cited with no store search and skipped the look and the resolve round).
 */
const NOT_FOUND_COND = /(?<![\u0590-\u05FF])(?:[שו]?לא\s+(?:נמצא|נמצאת|נמצאים|נמצאות|מופיע|מופיעה|מופיעים|קיים|קיימת|ידוע|ידועה|יודע|יודעת)|אין\s+(?:לך\s+|לנו\s+)?(?:מידע|תשובה))(?![\u0590-\u05FF])|\b(?:not\s+(?:found|listed|known|in\s+the\s+(?:knowledge|store|shop|catalog(?:ue)?|information|context))|no\s+(?:information|answer)|(?:don['’]t|do\s+not|doesn['’]t|does\s+not)\s+know|can(?:not|['’]t)\s+find)\b/iu;
export const notFoundRule = (text: string | null | undefined): boolean => NOT_FOUND_COND.test(String(text ?? ""));
/** The numbers of the owner's hand-over rules whose condition is information not being found. */
export function notFoundRuleNumbers(rules: NumberedRule[]): number[] {
  return rules.filter((r) => r.source === "handover" && notFoundRule(r.text)).map((r) => r.n);
}
/** A hand-over in an owner rule's name for information not found: the cited rule's condition, or an uncited reason's own words. */
export function notFoundHandover(reason: string | null | undefined, notFoundNs: number[]): boolean {
  const r = String(reason ?? "").trim();
  if (!/^owner[_\s]rule\b/i.test(r)) return false;
  const m = /^owner[_\s]rule:?\s*(\d+)\b/i.exec(r);
  return m ? notFoundNs.includes(Number(m[1])) : notFoundRule(r);
}

export const handoverNotMetNote = (r: NumberedRule) =>
  `Not sent: the owner's hand-over rule ${r.n} ("${r.text.slice(0, 200)}") is not what the customer's message is about. Answer the customer from the context and the tools (search, or ask what you need to know). Do not hand over for that rule.`;

export function handoverCheckWith(generate: Generate, base: { tenantId: string; model: string; metadata: any; signal?: AbortSignal }): HandoverCheck {
  return async (i) => {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), RULE_CHECK_MS);
    const onAbort = () => ac.abort();
    base.signal?.addEventListener("abort", onAbort);
    try {
      const r = await generate({
        tenantId: base.tenantId, model: base.model, signal: ac.signal, maxTokens: 60,
        reasoningEffort: (process.env.OWNER_RULE_CHECK_EFFORT || "minimal") as any,
        responseFormat: { type: "json_object" },
        messages: [
          { role: "system", content: HANDOVER_CHECK_SYSTEM },
          { role: "user", content: [`## The hand-over rule\n${i.rule.text}`, `## The assistant's previous reply\n${String(i.lastReply ?? "").slice(0, 800) || "(none)"}`, `## The customer's latest message\n${String(i.incoming ?? "").slice(0, 1500)}`].join("\n\n") },
        ],
        metadata: { ...base.metadata, step: "owner_handover_check" },
      });
      return readHandoverCheck(r?.content ?? "");
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      base.signal?.removeEventListener("abort", onAbort);
    }
  };
}

/**
 * A hand-over the owner tied to her contact details (2026-12-04, dev rerun of c5b7daf76, Medina cc3aadbd turn 8 and
 * c68ef30d turn 5: "after the name and phone are received, hand over to a person with a summary"; she gave both, the
 * judge passed a summary written to her, and no one was handed the conversation). The owner's own rule (a general
 * rule or a hand-over rule) that names the name or the phone AND a hand-over to a person.
 */
const CONTACT_WORD = /(?<![֐-׿])(?:ו|ה|ב|ל)?(?:שם|טלפון|מספר\s+טלפון|פלאפון|נייד|פרטי\s+(?:ה)?קשר|פרטים)(?![֐-׿])|\b(?:name|phone|number|contact\s+details)\b/iu;
const TO_PERSON = /(?<![֐-׿])(?:ו)?(?:להעביר|תעביר|תעבירי|העבר|העבירי|מעבירים)\s+(?:\S+\s+){0,3}?(?:ל|אל\s+)(?:ה)?(?:נציג|נציגה|נציגים|צוות|בעלים|מנהל|מנהלת|אדם)|\b(?:hand\s+(?:it\s+)?over|transfer|pass)\b[^.]{0,40}\b(?:human|person|agent|team|representative)\b/iu;
export function contactHandoverRule(rules: NumberedRule[]): NumberedRule | null {
  // The rule that names both the name and the phone first (Medina's rule 16 over rule 4's "להעביר").
  const hits = rules.filter((r) => CONTACT_WORD.test(r.text) && TO_PERSON.test(r.text));
  const both = (t: string) => /(?<![\u0590-\u05FF])(?:ו|ה)?שם(?![\u0590-\u05FF])|\bname\b/iu.test(t) && /טלפון|פלאפון|נייד|\bphone\b/iu.test(t);
  return hits.find((r) => both(r.text)) ?? hits[0] ?? null;
}
/** The bot's previous message asked for her name or phone. */
export function askedForContact(lastBotLine: string): boolean {
  const t = String(lastBotLine ?? "");
  return /[?？]/.test(t) && /(?<![֐-׿])(?:ה)?(?:שם|טלפון|מספר\s+(?:ה)?טלפון|פלאפון|נייד)(?![֐-׿])|\b(?:your\s+name|phone\s+number|your\s+number)\b/iu.test(t);
}
/** Her message carries a phone number (seven digits or more, separators allowed) or an email. */
export function givesContact(incoming: string): boolean {
  const t = String(incoming ?? "");
  return /(?:\+?\d[\d\s-]{6,}\d)/.test(t) && (t.replace(/\D/g, "").length >= 7) || /[^\s@]+@[^\s@]+\.[a-z]{2,}/i.test(t);
}

/**
 * A missed step, not a forbidden thing said (2026-12-04, Supervisor's 3x replay of d8d0bb758, Medina ccf5d0f0 turn 6:
 * "כשכלה רוצה לקבוע פגישה: לתת את שעות הפעילות ... ולשאול באיזה יום ושעה ... לא לאשר מועד בעצמך" was judged broken
 * after the repeat check cut the hours already given; the re-ask broke it again and the last resort handed over). The
 * rule's "don't" clauses are what a person guards; when no sentence the judge quoted touches one (no quote at all, or
 * no content word shared), a step was left out: the checked draft goes, never a person.
 */
export function missedStepOnly(b: BrokenRule): boolean {
  if (b.rule.source !== "rule" || CHECK_FIRST.test(b.rule.text)) return false;
  const clauses = b.rule.text.split(/[.,;:!?\n]+/).filter((c) => NEGATION.test(c));
  if (!clauses.length || !b.sentences.length) return true;
  const guarded = clauses.flatMap((c) => [...contentStems(c)]);
  // Prefix stripping is uneven ("משלוח" -> "לוח", "המשלוח" -> "שלוח"): a stem that ends the other counts.
  const meet = (a: string, b2: string) => a === b2 || (a.length >= 3 && b2.length >= 3 && (a.endsWith(b2) || b2.endsWith(a)));
  return !b.sentences.some((q) => [...contentStems(q)].some((w) => guarded.some((g) => meet(w, g))));
}
