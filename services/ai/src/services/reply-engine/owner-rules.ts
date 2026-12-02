/**
 * The business owner's own instructions, as the reply engine reads them (2026-11-19, Omer: what the owner
 * wrote must arrive). Three stores, each written by an owner screen and bounded where it is written:
 *  - AIAgent.customGuardrails: the employee's rules (20 at most, 280 characters each; shared lib guardrails).
 *  - AIAgent.escalationRules: when a person takes over (50 at most, a label of 300 characters). Enabled ones only.
 *  - BusinessPolicy.data.blockedTopics: what is never said (50 at most, 200 characters each).
 * Nothing is shortened below those limits: what the screen accepts is what the employee is given.
 */
import { readGuardrails, MAX_RULES, MAX_RULE_LEN } from "@chatcenter/shared";

export interface OwnerRules {
  /** The owner's rules, in the owner's words. */
  rules: string[];
  /** When the conversation goes to a person. Its order is the numbering the model cites (1-based). */
  handover: string[];
  /** What is never said or brought up. */
  never: string[];
}

// The limits of the screens that write them (ai-agents.ts escalationRules; workspace-policy.ts validateStringList).
const MAX_HANDOVER = 50;
const MAX_HANDOVER_LEN = 300;
const MAX_NEVER = 50;
const MAX_NEVER_LEN = 200;

const oneLine = (s: unknown) => String(s ?? "").replace(/\s+/g, " ").trim();

/** One hand-over rule as the owner wrote it: the label (its type when there is none), with its value when one is set. */
function handoverText(r: any): string {
  const label = oneLine(typeof r?.label === "string" && r.label.trim() ? r.label : typeof r?.type === "string" ? r.type : "").slice(0, MAX_HANDOVER_LEN);
  if (!label) return "";
  const value = r?.value == null || typeof r.value === "object" ? "" : oneLine(r.value).slice(0, 80);
  return value ? `${label} (value: ${value})` : label;
}

/** The rules of this turn, from the agent row and the business policy's data. A rule switched off is not read. */
export function readOwnerRules(agent: { customGuardrails?: unknown; escalationRules?: unknown } | null | undefined, policyData: unknown): OwnerRules {
  const rules = readGuardrails(agent?.customGuardrails).map((r) => oneLine(r).slice(0, MAX_RULE_LEN)).filter(Boolean).slice(0, MAX_RULES);
  const handover = (Array.isArray(agent?.escalationRules) ? (agent!.escalationRules as any[]) : [])
    .filter((r) => r && typeof r === "object" && r.enabled !== false)
    .map(handoverText)
    .filter(Boolean)
    .slice(0, MAX_HANDOVER);
  const topics = policyData && typeof policyData === "object" ? (policyData as any).blockedTopics : null;
  const never = (Array.isArray(topics) ? topics : [])
    .filter((t: unknown): t is string => typeof t === "string")
    .map((t: string) => oneLine(t).slice(0, MAX_NEVER_LEN))
    .filter(Boolean)
    .slice(0, MAX_NEVER);
  return { rules, handover, never };
}

export const ownerRuleCounts = (r: OwnerRules | null | undefined) => ({ rules: r?.rules.length ?? 0, handover: r?.handover.length ?? 0, never: r?.never.length ?? 0 });
export const hasOwnerRules = (r: OwnerRules | null | undefined) => !!r && r.rules.length + r.handover.length + r.never.length > 0;

/**
 * A hand-over that names one of the owner's hand-over rules loaded this turn: the number is in range.
 * Never read from the reply's text: no number, no exemption.
 */
export function citesOwnerHandover(rule: unknown, loaded: number | null | undefined): boolean {
  return typeof rule === "number" && Number.isInteger(rule) && rule >= 1 && rule <= (loaded ?? 0);
}

export const OWNER_RULES_HEADING = "# The business's own rules (written by the business owner)";
/** Who wins: the owner over playbook steps and style, never over grounding or safety. */
export const OWNER_RULES_PRECEDENCE =
  "These are this business's instructions to you, in the owner's own words. Follow every one of them in every reply, a rewritten reply included. " +
  "Where one of them differs from a playbook step, a skill or a style rule above, the business's rule wins. " +
  "They never change these: a fact, a price or a link comes only from a tool result or the knowledge, the safety rules stand, and nothing is said to be done that was not done. " +
  "The business's rules beat the knowledge and the catalogue: a rule that says not to give or mention something, or to give it only after a check, holds even when the knowledge or a tool result has it: the knowledge is what may be said, the rule decides whether it is said.";
export const OWNER_HANDOVER_HOW =
  "These are added to the \"Handing over\" list above. When one of them is the reason, set respond.handoff (a short reason) and respond.handoff_rule to that rule's number, and tell the customer a person from the team will continue here. When none of them is the reason, handoff_rule is null.";

/** The block the stable prefix ends with, or null when the owner wrote nothing. */
export function renderOwnerRules(r: OwnerRules | null | undefined): string | null {
  if (!r || !hasOwnerRules(r)) return null;
  const out: string[] = [OWNER_RULES_HEADING, OWNER_RULES_PRECEDENCE];
  if (r.rules.length) out.push(`## Rules\n${r.rules.map((x) => `- ${x}`).join("\n")}`);
  if (r.handover.length) out.push(`## Hand the conversation to a person when\n${r.handover.map((x, i) => `${i + 1}. ${x}`).join("\n")}\n${OWNER_HANDOVER_HOW}`);
  if (r.never.length) out.push(`## Never say or bring up\n${r.never.map((x) => `- ${x}`).join("\n")}`);
  return out.join("\n\n");
}

// The particles Hebrew attaches to a word ("הזול", "בזול", "ולזול"): it is still the owner's word.
const HE_ATTACHED = "ו?[הבל]?";
const plainQuotes = (s: string) => s.replace(/[\u05F4\u201C\u201D\u201E]/g, '"').replace(/[\u05F3\u2018\u2019]/g, "'");
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The never-list entries a text says (2026-11-19: never = ["זול"], and "הכי זול שמצאנו הוא ..." went out).
 * As a whole word: no letter or digit on either side ("זולת" is not "זול"); a Hebrew entry of three letters or more
 * also with an attached particle. Who used the word first does not matter: the customer's own quote excuses nothing.
 */
export function neverSaid(text: unknown, never: string[] | null | undefined): string[] {
  const t = plainQuotes(String(text ?? ""));
  if (!t.trim()) return [];
  return (never ?? []).filter((entry) => {
    const words = plainQuotes(oneLine(entry)).split(" ").filter(Boolean);
    // One letter is no entry ("a" would match every English reply).
    if ((words.join("").match(/[\p{L}\p{N}]/gu) ?? []).length < 2) return false;
    const attached = /^[\u05D0-\u05EA]{3,}/.test(words[0]) ? HE_ATTACHED : "";
    return new RegExp(`(?<![\\p{L}\\p{N}])${attached}${words.map(escapeRe).join("\\s+")}(?![\\p{L}\\p{N}])`, "iu").test(t);
  });
}

/** What the rewrite is told when the draft said a never-list entry: the entry by name, and that no one's use of it allows it. */
export const neverSaidNote = (entries: string[]) =>
  `- The business never says this: ${entries.map((e) => `"${e}"`).join(", ")}. Your reply says it. Write the reply again without ${entries.length > 1 ? "those words" : "that word or phrase"}, in other words; the customer using it does not make it yours to use.`;

export type AddressForm = "feminine" | "masculine";
const HE_LETTER = "\\u0590-\\u05FF";
const heWord = (alts: string) => new RegExp(`(?<![${HE_LETTER}])(?:${alts})(?![${HE_LETTER}])`, "u");
// The form, stated: "בלשון נקבה", "בנקבה", "בגוף נקבה"; "feminine form", "in the feminine".
const FORM_NAMED: Record<AddressForm, RegExp[]> = {
  feminine: [heWord("[בל]?(?:לשון|גוף)\\s+נקבה|בנקבה"), /\b(?:feminine|female)\s+(?:form|gender)\b|\bin\s+the\s+feminine\b/i],
  masculine: [heWord("[בל]?(?:לשון|גוף)\\s+זכר|בזכר"), /\b(?:masculine|male)\s+(?:form|gender)\b|\bin\s+the\s+masculine\b/i],
};
// It is about addressing the customer: the verb of address itself, or speaking or writing.
const ADDRESSES = heWord("[ושכ]?(?:ה|ב|ל)?(?:לפנות|פנייה|פניה|פונים|פונות|פנו|נפנה)");
const SPEAKS = heWord("[ושכ]?(?:לדבר|מדברים|מדברות|דברו|לכתוב|כותבים|כותבות|כתבו|לענות|עונים|עונות|ענו)");
const SPEAKS_EN = /\b(?:speak|talk|write|reply|answer|respond)\b/i;
const ADDRESSES_EN = /\b(?:address|speak to|talk to|write to|reply to|answer)\b[^.]*\b(?:customers?|clients?|shoppers?|visitors?)\b/i;
// A rule that forbids, or one about the employee's own voice, sets no address form.
const NEGATED = new RegExp(`(?<![${HE_LETTER}])(?:לא|אסור|בלי|ללא|אין)(?![${HE_LETTER}])|\\b(?:never|not|no|don'?t|without|avoid)\\b`, "iu");
const OWN_VOICE = new RegExp(`(?<![${HE_LETTER}])על\\s+עצמ|\\b(?:yourself|herself|himself|itself)\\b`, "iu");

/**
 * The address form the owner set for the customer, or null (2026-11-19: the rule "לפנות אל הלקוח בלשון נקבה בלבד",
 * and the style gate flagged the draft's "תרצי?" as a gendered address and the rewrite removed it).
 * A rule that names one form and is about how the employee speaks or writes, or about addressing the customer, sets it.
 * A rule that forbids, one about the employee's own voice ("על עצמך", "yourself"), or rules that name both forms set
 * nothing: the neutral address stays.
 */
export function ownerAddressForm(rules: string[] | null | undefined): AddressForm | null {
  const forms = new Set<AddressForm>();
  for (const raw of rules ?? []) {
    const rule = oneLine(raw);
    const named = (["feminine", "masculine"] as AddressForm[]).filter((f) => FORM_NAMED[f].some((re) => re.test(rule)));
    if (!named.length) continue;
    // Speaking or writing in a form is the customer's address unless the rule says outright that it is the employee's
    // own voice (2026-11-30, Noa: "לדבר בלשון נקבה" set nothing, and the style gate stripped every feminine address).
    const address = ADDRESSES.test(rule) || SPEAKS.test(rule) || ADDRESSES_EN.test(rule) || SPEAKS_EN.test(rule);
    if (!address || OWN_VOICE.test(rule)) continue;
    // Both forms in one rule, or a "not": no form is set, and none may be set by another rule either.
    if (named.length > 1 || NEGATED.test(rule)) return null;
    forms.add(named[0]);
  }
  return forms.size === 1 ? [...forms][0] : null;
}

/** The line the rewrite's correction ends with when the owner has rules: they hold for the rewritten reply too. */
export const OWNER_RULES_REWRITE_LINE = "The business's own rules (the last section of your instructions) still apply to the rewritten reply.";

// ── The owner's opener (2026-11-30, Alea: "תמיד להתחיל שיחה בצורה ידידותית עם בוקר טוב , צהריים טובים , ערב טוב או
// שלום יקירה", Noa: "לפתוח שיחות כמו היי איזה כיף!! וכדומה אפשר גם להוסיף :)": neither opened a single first reply) ──
const OPENER_WORD = new RegExp(`(?<![${HE_LETTER}])(?:ל?פתוח|פתח|פתחי|תפתח|תפתחי|פתיחה|להתחיל|התחל|התחילי|תתחיל|תתחילי)(?![${HE_LETTER}])|\\b(?:start|open|begin)\\s+(?:with|by|like)\\b|\\bopener\\b`, "iu");
// Double quotes first ("״“” and the plain one), then single ('׳‘’).
const QUOTED = [/["\u05F4\u201C\u201D\u201E]([^"\u05F4\u201C\u201D\u201E]{2,60})["\u05F4\u201C\u201D\u201E]/gu, /['\u05F3\u2018\u2019]([^'\u05F3\u2018\u2019]{2,60})['\u05F3\u2018\u2019]/gu];
// Where the words start once the opening is named: after "עם", "כמו", "למשל", a colon, "with", "like", "such as".
const WORDS_FROM = new RegExp(`(?:(?<![${HE_LETTER}])(?:עם|כמו|למשל)(?![${HE_LETTER}])|:|\\b(?:with|like|such as)\\b)\\s*`, "iu");
// Where they end: "וכדומה", "וכו", "אפשר ...", "etc", "or similar", or the end of the rule.
const WORDS_TO = new RegExp(`(?:(?<![${HE_LETTER}])(?:וכדומה|וכו׳?|וכו'|אפשר|או\\s+משהו\\s+דומה)(?![${HE_LETTER}])|\\b(?:etc\\.?|or similar|and so on)\\b)`, "iu");
// "כמו ... וכדומה": an example of the kind, not the exact words.
const LIKE_THIS = new RegExp(`(?<![${HE_LETTER}])(?:כמו|וכדומה|למשל)(?![${HE_LETTER}])|\\b(?:like|such as|or similar)\\b`, "iu");
/** The time-of-day greetings and their hours (local): a business that lists them greets by the clock. */
const TIME_GREETINGS: Array<{ re: RegExp; from: number; to: number }> = [
  { re: /^בוקר\s+טוב|^good\s+morning/iu, from: 5, to: 12 },
  { re: /^צהריים\s+טובים|^צהרים\s+טובים|^good\s+afternoon/iu, from: 12, to: 17 },
  { re: /^ערב\s+טוב|^good\s+evening/iu, from: 17, to: 23 },
];

export interface OwnerOpener {
  /** The owner's words, each a whole opener ("בוקר טוב", "שלום יקירה"). */
  options: string[];
  /** The rule gives an example of the kind ("כמו ... וכדומה"): an opener of the same kind the draft wrote stands. */
  likeThis: boolean;
}

/**
 * The opener the owner wants on a conversation's first reply, or null. A rule that names opening and either quotes the
 * words or gives them after "עם", "כמו", "למשל" or a colon, up to "וכדומה", "אפשר" or its end, split on commas and
 * "או". A rule that forbids, or two rules with openers, set none.
 */
export function ownerOpener(rules: string[] | null | undefined): OwnerOpener | null {
  const found: OwnerOpener[] = [];
  for (const raw of rules ?? []) {
    const rule = oneLine(raw);
    const named = OPENER_WORD.exec(rule);
    if (!named || NEGATED.test(rule)) continue;
    let options = QUOTED.flatMap((re) => [...rule.matchAll(re)].map((m) => m[1].trim()));
    if (!options.length) {
      const after = rule.slice(named.index + named[0].length);
      const from = WORDS_FROM.exec(after);
      if (!from) continue;
      let words = after.slice(from.index + from[0].length);
      const to = WORDS_TO.exec(words);
      if (to) words = words.slice(0, to.index);
      options = words.split(/\s*,\s*|\s+או\s+|\s+or\s+/u).map((x) => x.replace(/^[\s\-:]+|[\s\-,]+$/gu, "").trim());
    }
    options = options.filter((x) => /\p{L}/u.test(x) && x.length <= 40 && x.split(/\s+/).length <= 6);
    if (options.length) found.push({ options: [...new Set(options)], likeThis: LIKE_THIS.test(rule) });
  }
  return found.length === 1 ? found[0] : null;
}

/** The opener for this moment: the time-of-day one when the owner listed it, else the first that is not one. */
export function openerFor(o: OwnerOpener, now: number, timeZone: string): string {
  let hour = new Date(now).getUTCHours();
  try { hour = Number(new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", hour12: false }).format(now)) % 24; } catch { /* the UTC hour */ }
  const timed = o.options.find((x) => TIME_GREETINGS.some((g) => g.re.test(x) && hour >= g.from && hour < g.to));
  return timed ?? o.options.find((x) => !TIME_GREETINGS.some((g) => g.re.test(x))) ?? o.options[0];
}

const letters = (s: string) => String(s ?? "").normalize("NFC").replace(/[^\p{L}\p{N}]+/gu, "").toLowerCase();
/** The reply already opens with the words (punctuation, emoji and spacing aside). */
export const opensWith = (reply: string, opener: string) => !!letters(opener) && letters(reply).startsWith(letters(opener));
/** The reply opens the way the owner's example does: its first word ("היי ..." for "היי איזה כיף!!"). */
export const opensLike = (reply: string, o: OwnerOpener) =>
  o.options.some((x) => { const w = letters(x.split(/\s+/)[0]); return !!w && letters(reply).startsWith(w); });

// ── The owner's question list (2026-11-30, Noa: "אם אתה שואל שאלות תכתוב בנקודות ... 1. 2. 3.", and 7 of 7 replies with
// several questions sent them as one long sentence) ──
const LIST_WORD = new RegExp(`(?<![${HE_LETTER}])(?:ב?נקודות|ברשימה|רשימה|ממוספר(?:ת|ים|ות)?|במספור|מספור|בולטים)(?![${HE_LETTER}])|\\b(?:bullet(?:s|ed)?|numbered|as a list|in a list)\\b|(?:^|\\s)1\\s*[.)]\\s*2\\s*[.)]`, "iu");
const QUESTION_WORD = new RegExp(`(?<![${HE_LETTER}])[ושכ]?(?:ה)?(?:שאלה|שאלות|שואל|שואלת|שואלים|שואלות|לשאול|שאל|שאלי)(?![${HE_LETTER}])|\\bquestions?\\b|\\basks?\\b`, "iu");
const NUMBERED = new RegExp(`(?:^|\\s)1\\s*[.)]|(?<![${HE_LETTER}])(?:ממוספר(?:ת|ים|ות)?|במספור|מספור)(?![${HE_LETTER}])|\\bnumbered\\b`, "iu");

export interface OwnerQuestionList { numbered: boolean }
/** The owner wants several questions as a list (numbered when the rule numbers them), or null. A "not" sets none. */
export function ownerQuestionList(rules: string[] | null | undefined): OwnerQuestionList | null {
  for (const raw of rules ?? []) {
    const rule = oneLine(raw);
    if (LIST_WORD.test(rule) && QUESTION_WORD.test(rule) && !NEGATED.test(rule)) return { numbered: NUMBERED.test(rule) };
  }
  return null;
}

/** Sentences, a link or a decimal kept whole; each with its own end mark. */
const sentencesOf = (t: string) => (t.match(/(?:https?:\/\/\S+|[^.!?？\n]|(?<=\d)\.(?=\d))+[.!?？]*/gu) ?? []).map((x) => x.trim()).filter(Boolean);
const isQuestion = (x: string) => /[?？]\s*$/.test(x);
/** The reply already has its questions one per line, each marked. */
export function questionsListed(reply: string): boolean {
  const lines = String(reply ?? "").split("\n").map((x) => x.trim()).filter(Boolean);
  const asks = lines.filter((l) => /[?？]/.test(l));
  return asks.length >= 2 && asks.every((l) => /^(?:\d+[.)]|[-*•])\s/.test(l));
}
/**
 * Two questions or more, as the owner's list: what the reply says first, then each question on its own line (numbered
 * when the rule numbers them), then whatever followed the last question. One question, or a list already, is kept.
 */
export function withQuestionList(reply: string, o: OwnerQuestionList | null): string {
  const t = String(reply ?? "").trim();
  if (!o || !t || questionsListed(t)) return String(reply ?? "");
  const parts = sentencesOf(t);
  const asks = parts.filter(isQuestion);
  if (asks.length < 2) return String(reply ?? "");
  const lastAsk = parts.lastIndexOf(asks[asks.length - 1]);
  const before = parts.slice(0, lastAsk + 1).filter((x) => !isQuestion(x)).join(" ");
  const after = parts.slice(lastAsk + 1).join(" ");
  const list = asks.map((q, i) => `${o.numbered ? `${i + 1}.` : "•"} ${q.replace(/^(?:\d+[.)]|[-*•])\s*/u, "")}`).join("\n");
  return [before, list, after].filter(Boolean).join("\n");
}
/** The line the turn's context carries when the owner wants a list: the model writes the questions apart. */
export const questionListNote = (o: OwnerQuestionList) =>
  `## The business's rule for questions\nWhen you ask more than one question, write each as its own short question on its own line, ${o.numbered ? "numbered 1. 2. 3." : "as a bulleted list"}; never join them into one sentence.`;
