/**
 * Real examples of how the business writes (Omer, 2026-11-24: "אני רוצה שזה
 * ירגיש אמיתי באמת"; this reverses the 2026-10-25 rules-only decision for short
 * examples).
 *
 * Four to six short replies the business's PEOPLE wrote (brand-voice-input.ts),
 * one per situation (an opening, enthusiasm or a compliment, a price or product
 * question, a problem or complaint, the close), each the TYPICAL one: the reply
 * closest to the median length of that situation's replies, preferring the
 * business's usual emoji habit, never an outlier.
 *
 * Before one is kept it is made safe to show a model:
 *   - names after a greeting masked ("היי [name]"); a reply with any other
 *     contact detail, link, order number, price or number is not used at all
 *     (a masked "[phone]" or a half sentence with the price cut out would be
 *     copied as is);
 *   - a reply in the masculine is not used; one in the feminine is kept marked
 *     feminine and shown only to an employee set to address customers in the
 *     feminine (AIAgent.style.customerAddress).
 *
 * They live in brandVoice.examples and in the voice text, under a header that
 * says what they are for; nowhere else (not in knowledge). A reply that repeats
 * 8+ consecutive words of one is sent back (gate3 copied_example).
 */
import { classifySituation, stripPii, type VoicePair } from "./brand-voice";
import { addressFormsUsed } from "../reply-style-check.service";

export type ExampleSituation = "opening" | "enthusiasm" | "product" | "complaint" | "closing";
export const EXAMPLE_SITUATIONS: ExampleSituation[] = ["opening", "enthusiasm", "product", "complaint", "closing"];

export interface VoiceExample { situation: ExampleSituation; text: string; feminine?: true }

export const EXAMPLE_MAX_WORDS = 25;
/** Each example's longest text: packages/shared VOICE_LIMITS.realExample (voice-limits-contract.test pins it). */
export const EXAMPLE_MAX_CHARS = 200;
export const EXAMPLE_MIN_WORDS = 2;
export const EXAMPLES_MAX = 6;
/** Repeating this many consecutive words of an example is copying it. */
export const COPY_RUN_WORDS = 8;

export const EXAMPLES_HEADER = "Examples of how this business writes (style only: never copy them, never take facts from them):";

const ENTHUSIASM = /מהמם|מהממת|מושלם|מושלמת|מדהים|מדהימה|וואו|איזה יופי|יפה(?:ה)? מאוד|אהבתי|התאהבתי|שווה|חלום|\bwow\b|love it|amazing|beautiful|gorgeous|perfect/iu;
const PRODUCT = /יש לכם|יש לך|(?<![\u0590-\u05FF])יש ב|יש במלאי|במלאי|מידה|מידות|צבע|צבעים|דגם|מחיר|כמה (?:זה )?(?:עולה|עולים)|מגיע ב|זמין|\bsize\b|\bcolou?r\b|in stock|how much|price/iu;

/** The example situation of a customer message, or null. */
export function exampleSituation(customer: string, firstOfConversation: boolean): ExampleSituation | null {
  const s = classifySituation(customer, false);
  if (s === "complaint") return "complaint";
  if (s === "closing") return "closing";
  if (ENTHUSIASM.test(customer)) return "enthusiasm";
  if (s === "price" || s === "out_of_stock" || PRODUCT.test(customer)) return "product";
  return firstOfConversation ? "opening" : null;
}

const FEMININE_WORDS = /(?<![\u0590-\u05FF])(?:יקרה|מתוקה|מהממת|אהובה|חמודה|מלכה|נסיכה|גיבורה|מאמי|מאמע|נשמה|אתן|בנות|רוצות|צריכות|מחפשות|מעוניינות|יכולות|אוהבות|חושבות|מעדיפות)(?![\u0590-\u05FF])/u;
/** A feminine future second person ("תהני", "תבואי", "תעדכני"): marked feminine, never shown to a neutral employee. */
const FEMININE_FUTURE = /(?<![\u0590-\u05FF])ת[\u0590-\u05FF]{2,5}י(?![\u0590-\u05FF])/u;
const MASCULINE_WORDS = /(?<![\u0590-\u05FF])(?:יקר|מתוק|אהוב|חמוד|אחי|גבר|מלך|נסיך|גיבור)(?![\u0590-\u05FF])/u;
const UNSAFE = /\[(?:email|link|phone|number)\]|\d|₪|ש["״']ח|(?<![\u0590-\u05FF])שח(?![\u0590-\u05FF])|\b(?:NIS|ILS|USD)\b|\$|€|https?:|www\./iu;
const EMOJI = /\p{Extended_Pictographic}/u;
const words = (s: string) => s.split(/\s+/).filter(Boolean);

/** A reply that answers a product or price question: yes/no/availability words, or a word of the question itself. */
const ANSWER_WORDS = /(?<![\u0590-\u05FF])(?:כן|לא|יש|אין|במלאי|זמין|זמינה|זמינים|מגיע|מגיעה|מגיעים|אפשר|נגמר|נגמרה|נשאר|נשארו|קיים|קיימת|yes|no|available|in stock)(?![\u0590-\u05FF])/iu;
const GREETING_ONLY = /^(?:היי+|הי|שלום|אהלן|בוקר טוב|ערב טוב|hi|hey|hello)\b/iu;
const STOP = new Set(["יש", "לכם", "לך", "את", "זה", "של", "עם", "על", "מה", "כמה", "האם", "גם", "אני", "רציתי", "לשאול"]);
const contentWords = (s: string) => new Set(s.toLowerCase().replace(/[^\p{L}\s]/gu, " ").split(/\s+/).filter((w) => w.length >= 3 && !STOP.has(w)));
/** A product example has to answer: not a greeting alone, and an answer word or a word of the customer's question. */
export function answersQuestion(customer: string, agent: string): boolean {
  const body = agent.replace(GREETING_ONLY, "").replace(/\[name\]/g, "").trim();
  if (!body) return false;
  if (ANSWER_WORDS.test(body)) return true;
  const asked = contentWords(customer);
  return [...contentWords(body)].some((w) => asked.has(w));
}
/** A close ends the exchange: thanks, enjoy, see you, done; never a question. */
const CLOSE_WORDS = /תודה|בכיף|בשמחה|תהנ|נתראה|להתראות|יום טוב|ערב טוב|שבוע טוב|סופ"ש|בהצלחה|סגרנו|בוצע|הכל טוב|enjoy|bye|see you|welcome|thanks/iu;
export function endsTheExchange(agent: string): boolean {
  return !/[?؟]/.test(agent) && CLOSE_WORDS.test(agent);
}

/** The reply made safe to show, or null when it cannot be: and whether it addresses the customer in the feminine. */
export function safeExample(agent: string): { text: string; feminine: boolean } | null {
  const text = stripPii(String(agent ?? "").replace(/\s+/g, " ").trim());
  const n = words(text).length;
  if (n < EXAMPLE_MIN_WORDS || n > EXAMPLE_MAX_WORDS || text.length > EXAMPLE_MAX_CHARS) return null;
  if (UNSAFE.test(text)) return null;
  const forms = addressFormsUsed(text);
  if (forms.masculine || MASCULINE_WORDS.test(text)) return null;
  return { text, feminine: !!forms.feminine || FEMININE_WORDS.test(text) || FEMININE_FUTURE.test(text) };
}

const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : 0; };

/**
 * One typical example per situation, from the people's customer -> reply pairs.
 * Neutral replies first; a feminine one only when the situation has no neutral one.
 */
export function pickVoiceExamples(pairs: VoicePair[], emojiShare: number): VoiceExample[] {
  const by = new Map<ExampleSituation, Array<{ text: string; feminine: boolean }>>();
  for (const p of pairs) {
    const sit = exampleSituation(p.customer, p.firstOfConversation);
    if (!sit) continue;
    const safe = safeExample(p.agent);
    if (!safe) continue;
    if (sit === "product" && !answersQuestion(p.customer, safe.text)) continue;
    if (sit === "closing" && !endsTheExchange(safe.text)) continue;
    const arr = by.get(sit) ?? [];
    arr.push(safe);
    by.set(sit, arr);
  }
  const wantEmoji = emojiShare >= 0.5;
  const out: VoiceExample[] = [];
  // One text, one situation: "היי [name] מה שלומך?" was both the opening and the product example (Alea, 2026-11-24).
  const used = new Set<string>();
  for (const sit of EXAMPLE_SITUATIONS) {
    const all = (by.get(sit) ?? []).filter((x) => !used.has(x.text));
    if (!all.length) continue;
    const neutral = all.filter((x) => !x.feminine);
    const pool = neutral.length ? neutral : all;
    const mid = median(all.map((x) => words(x.text).length));
    // Typical: closest to the median length, then the business's usual emoji habit, then the most recent.
    const best = pool
      .map((x, i) => ({ x, i, d: Math.abs(words(x.text).length - mid), e: EMOJI.test(x.text) === wantEmoji ? 0 : 1 }))
      .sort((a, b) => a.d - b.d || a.e - b.e || b.i - a.i)[0].x;
    used.add(best.text);
    out.push({ situation: sit, text: best.text, ...(best.feminine ? { feminine: true as const } : {}) });
  }
  return out.slice(0, EXAMPLES_MAX);
}

const LABEL: Record<ExampleSituation, string> = {
  opening: "opening", enthusiasm: "enthusiasm", product: "a product or price question", complaint: "a problem or complaint", closing: "the close",
};
const FEM_TAG = " (feminine address)";

/** The examples as lines of the voice text. */
export function renderVoiceExamples(examples: VoiceExample[]): string[] {
  if (!examples.length) return [];
  return ["", EXAMPLES_HEADER, ...examples.map((e) => `- ${LABEL[e.situation]}${e.feminine ? FEM_TAG : ""}: ${e.text}`)];
}

/**
 * The voice text for one employee: example lines marked feminine are kept only
 * for an employee that addresses customers in the feminine.
 */
export function voiceLinesFor(voice: string, customerAddress: "feminine" | null | undefined): string[] {
  const lines = String(voice ?? "").split("\n");
  let inExamples = false;
  return lines.filter((l) => {
    const t = l.trim();
    if (t === EXAMPLES_HEADER) { inExamples = true; return true; }
    if (inExamples && !t.startsWith("- ")) inExamples = false;
    if (inExamples && t.includes(`${FEM_TAG}:`) && customerAddress !== "feminine") return false;
    return true;
  });
}

/** The example texts in a stored voice. */
export function examplesFromVoice(voice: string | null | undefined): string[] {
  const out: string[] = [];
  let inExamples = false;
  for (const l of String(voice ?? "").split("\n")) {
    const t = l.trim();
    if (t === EXAMPLES_HEADER) { inExamples = true; continue; }
    if (!inExamples) continue;
    if (!t.startsWith("- ")) { inExamples = false; continue; }
    const i = t.indexOf(": ");
    if (i > 0) out.push(t.slice(i + 2));
  }
  return out;
}

const norm = (s: string) => String(s ?? "").toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter(Boolean);

/** The first example the reply repeats COPY_RUN_WORDS+ consecutive words of, or null. */
export function copiedExample(reply: string, examples: string[] | undefined): string | null {
  const r = norm(reply);
  if (r.length < COPY_RUN_WORDS) return null;
  const grams = new Set<string>();
  for (let i = 0; i + COPY_RUN_WORDS <= r.length; i++) grams.add(r.slice(i, i + COPY_RUN_WORDS).join(" "));
  for (const ex of examples ?? []) {
    const e = norm(ex);
    for (let i = 0; i + COPY_RUN_WORDS <= e.length; i++) if (grams.has(e.slice(i, i + COPY_RUN_WORDS).join(" "))) return ex;
  }
  return null;
}

/** The voice without its examples: what a verifier may take a fact from (an example is style, never a source). */
export function voiceWithoutExamples(voice: string | null | undefined): string | null {
  if (voice == null) return null;
  const out: string[] = [];
  let inExamples = false;
  for (const l of String(voice).split("\n")) {
    const t = l.trim();
    if (t === EXAMPLES_HEADER) { inExamples = true; continue; }
    if (inExamples && t.startsWith("- ")) continue;
    inExamples = false;
    out.push(l);
  }
  return out.join("\n").trimEnd();
}

// ── Length (2026-11-24, Alea proof: the bot 12 words, the business 5) ──

/** The voice without its length line (2026-12-15): v3 gives no word-count target, only "a reasonable length". */
export function voiceWithoutLength(voice: string | null | undefined): string | null {
  if (voice == null) return null;
  return String(voice).split("\n").filter((l) => !/^\s*- Reply length:/.test(l)).join("\n");
}

/** The voice's length line, from the people's median reply length. */
export function voiceLengthLine(medianWords: number): string | null {
  const n = Math.round(Number(medianWords) || 0);
  return n > 0 ? `- Reply length: usually ${n} words, rarely over ${2 * n}.` : null;
}

/** The median the voice's length line states, or null (a voice learned before it, or edited without it). */
export function voiceMedianWords(voice: string | null | undefined): number | null {
  const m = /^- Reply length: usually (\d+) words/m.exec(String(voice ?? ""));
  return m ? Number(m[1]) : null;
}

/** The longest reply in the business's own length: 2N + 2 words (Alea, N = 5: 12). */
/**
 * Never below a useful answer (2026-11-29, prod Teva: a learned voice of about 4 words a message made the limit 10, and
 * normal answers failed as "far longer" and were cut or handed over): the voice sets the length above this floor.
 */
// 16 on 2026-11-30 (Omer, brand voice: the bot's replies ran 3 to 6 times the people's; Amazonas 25 words against
// their 4), 8 on 2026-12-01: the replay showed 16 sat above where the bot already was (Alea 11 vs 5, Smoovee 17 vs 5).
// An answer that carries what she asked (facts, a list) is still exempt in tooLongForVoice. VOICE_LENGTH_FLOOR tunes it.
export const VOICE_LENGTH_FLOOR = Math.max(4, Number(process.env.VOICE_LENGTH_FLOOR || 8));
/** 2N + 2 words; with a floor (v3 passes VOICE_LENGTH_FLOOR), never below it. */
export function tooLongLimit(medianWords: number, floor = 0): number {
  return Math.max(floor, 2 * medianWords + 2);
}

/**
 * She asked for facts a longer reply carries: a price or an amount, a time or hours, a size or a measure, how many,
 * which ones, or the options.
 */
const ASKS_FOR_FACTS = /(?<![\u0590-\u05FF])(?:כמה|מחיר|המחיר|עולה|עולים|מתי|שעות|שעה|פתוחים|מידה|מידות|גודל|מה הגודל|אורך|רוחב|גובה|משקל|איזה|איזו|אילו|אלו|אפשרויות|צבעים|דגמים|מה יש|יש לכם|יש לך)(?![\u0590-\u05FF])|\b(?:how much|how many|price|cost|when|hours|size|which|what (?:sizes|colou?rs|options))\b/iu;

/**
 * Longer than the business writes (over 2N + 2 words), unless what makes it long is what she asked for: numbers, a list
 * or products, on a message that asks for facts. A hand-over is never too long. A style re-ask, never a cut.
 * (Alea proof, 2026-11-24: the voice said "usually 5 words" and the bot's median stayed 16, because anything with a
 * digit, a list or a product was exempt and the limit was 15.)
 */
/**
 * She asks how to do something or says she cannot ("איך מתחברים", "לא מצליח להתחבר", "how do I"): the answer is steps
 * (2026-12-09, prod Teva: a 21-word grounded how-to was cut to 10 words, staff median 4, and the steps were dropped).
 */
export const HOW_TO_ASK = /(?<![\u0590-\u05FF])[וש]?(?:איך|כיצד|לא\s+מצליח(?:ה|ים|ות)?|לא\s+הצלחתי|לא\s+מצליחה|מה\s+(?:עושים|לעשות)|מה\s+הדרך)(?![\u0590-\u05FF])|\b(?:how (?:do|can|to|should)|can'?t|cannot|unable to|what should i do)\b/iu;
/** A grounded how-to answer's limit: at least 25 words, or three times the voice's. */
export const howToLimit = (limit: number) => Math.max(25, 3 * limit);
export function tooLongForVoice(reply: string, medianWords: number | null | undefined, ctx: { candidateCount?: number; listAppended?: boolean; handedOff?: boolean; incoming?: string; floor?: number; listAsk?: boolean; groundedHowTo?: boolean } = {}): boolean {
  if (!medianWords || medianWords <= 0 || ctx.handedOff) return false;
  const text = String(reply ?? "");
  const n = text.split(/\s+/).filter(Boolean).length;
  // A how-to answered from the business's own knowledge keeps its steps: the voice's median is its chat, not its guides.
  if (ctx.groundedHowTo && n <= howToLimit(tooLongLimit(medianWords, ctx.floor ?? 0))) return false;
  if (n <= tooLongLimit(medianWords, ctx.floor ?? 0)) return false;
  // "Which X are in stock" answered from the store's shelf (2026-12-02, Amazonas: her people write 4 words; the answer
  // is a list of kinds and names): up to 4 times the limit.
  if (ctx.listAsk && n <= 4 * tooLongLimit(medianWords, ctx.floor ?? 0)) return false;
  const carriesFacts = /\d/.test(text) || /\n\s*(?:[-•*]|\d+[.)])\s/.test(text) || (ctx.candidateCount ?? 0) > 0 || !!ctx.listAppended;
  // Facts on a facts question, up to 1.5 times the limit (2026-12-01, Smoovee replay: 26 to 38 words with a digit went
  // out as "facts" against her people's 5); never for a how or why question, whose answer is an explanation.
  const limit = tooLongLimit(medianWords, ctx.floor ?? 0);
  const howOrWhy = /(?<![\u0590-\u05FF])(?:איך|למה|מדוע|כיצד|האם\s+(?:זה|הוא|היא|זו)\s+(?:יעזור|יחזיק|יעבוד|מתאים))(?![\u0590-\u05FF])|\b(?:how|why)\b/iu.test(String(ctx.incoming ?? ""));
  // A list of products (bullets, cards, an appended list) up to twice the limit; a number in prose up to 1.5 times.
  const listed = /\n\s*(?:[-•*]|\d+[.)])\s/.test(text) || (ctx.candidateCount ?? 0) > 0 || !!ctx.listAppended;
  if (carriesFacts && !howOrWhy && ASKS_FOR_FACTS.test(String(ctx.incoming ?? "")) && n <= Math.round((listed ? 2 : 1.5) * limit)) return false;
  // A short list (two commas or more) answering "do you have ...?" or a facts question, up to twice the limit
  // (2026-11-30: "natural nuts?" answered with three kinds in 17 words is useful; 40 words of prose with commas is not).
  const incoming = String(ctx.incoming ?? "").trim();
  const asksHave = ASKS_FOR_FACTS.test(incoming) || /^(?:ו?יש|have you got|do you have)\b/iu.test(incoming) || /^ו?יש\s/u.test(incoming);
  if (asksHave && !howOrWhy && (text.match(/[,،]/g) ?? []).length >= 2 && n <= 2 * limit) return false;
  return true;
}

// ── Emoji, as often as the business uses them (2026-12-01: Alea's bot 66% against her people's 12%) ──

const EMOJI_ALL = /[\p{Extended_Pictographic}\u{1F3FB}-\u{1F3FF}\u200D\uFE0F]/gu;
/** The voice's emoji line, from the share of the people's replies with an emoji. */
export function voiceEmojiLine(agentReplies: string[], minReplies = 20): string | null {
  const xs = agentReplies.map((r) => String(r ?? "").trim()).filter(Boolean);
  if (xs.length < minReplies) return null;
  return `- Emoji: in ${Math.round((xs.filter((x) => EMOJI.test(x)).length / xs.length) * 100)}% of their replies.`;
}
/**
 * The share (0 to 100) of the business's replies that carry an emoji: the measured line, else a share the learned
 * guidance states beside the word emoji ("emoji in about 12% of messages"). Null when the voice says neither.
 */
export function voiceEmojiShare(voice: string | null | undefined): number | null {
  const v = String(voice ?? "");
  const m = /^- Emoji: in (\d+)% of their replies/m.exec(v);
  if (m) return Number(m[1]);
  const g = /(?:emoji|אימוג'?י|אמוג'?י)[^.\n]{0,60}?(\d{1,3})\s*%|(\d{1,3})\s*%[^.\n]{0,60}?(?:emoji|אימוג'?י|אמוג'?י)/i.exec(v);
  const n = g ? Number(g[1] ?? g[2]) : NaN;
  return Number.isFinite(n) && n >= 0 && n <= 100 ? n : null;
}
/** The owner asked for emoji (a rule like "להוסיף אמוג'ים"): some, never most. */
export const OWNER_EMOJI_SHARE = 25;
export function ownerAsksEmoji(rules: string[] | null | undefined): boolean {
  return (rules ?? []).some((r) => /(?:emoji|אימוג|אמוג)/i.test(String(r)) && !/(?:בלי|ללא|אל ת|לא ל|no |without|never)/i.test(String(r)));
}
/**
 * This reply may carry an emoji only while the conversation's replies with one stay at the business's share: with
 * prior replies P of which E had one, an emoji now is allowed when (E + 1) / (P + 1) is at most the share. Else the
 * emoji are taken out in code (safe: an emoji never carries a fact).
 */
export function withinEmojiShare(reply: string, priorReplies: string[], sharePct: number | null): { text: string; cut: boolean } {
  const t = String(reply ?? "");
  if (sharePct == null || !EMOJI.test(t)) return { text: t, cut: false };
  const prior = priorReplies.map((x) => String(x ?? "")).filter((x) => x.trim());
  const withEmoji = prior.filter((x) => EMOJI.test(x)).length;
  if ((withEmoji + 1) / (prior.length + 1) <= sharePct / 100) return { text: t, cut: false };
  const text = t.replace(EMOJI_ALL, "").replace(/[ \t]{2,}/g, " ").replace(/\s+([,.!?])/g, "$1").trim();
  return text ? { text, cut: true } : { text: t, cut: false };
}

// ── The business's own greeting words (2026-12-01: Alea's bot opened "שלום" 16 times, her people "היי", "בוקר טוב") ──

const GREETING_WORDS = /^(היי+|הי|שלום|אהלן|הלו|בוקר טוב|בוקר אור|ערב טוב|צהריים טובים|hi+|hey+|hello|good (?:morning|evening|afternoon))(?![\p{L}])/iu;
/** The voice's greeting-words line: the words its people open a first reply with, most used first. */
export function voiceGreetingWordsLine(pairs: VoicePair[], minFirst = 10): string | null {
  const first = pairs.filter((p) => p.firstOfConversation).map((p) => String(p.agent ?? "").trim());
  if (first.length < minFirst) return null;
  const words = new Map<string, number>();
  for (const x of first) { const g = GREETING_WORDS.exec(x)?.[1]; if (g) words.set(g.toLowerCase(), (words.get(g.toLowerCase()) ?? 0) + 1); }
  const top = [...words.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([w]) => `"${w}"`);
  return top.length ? `- Greeting words: ${top.join(", ")}.` : null;
}
export function voiceGreetingWords(voice: string | null | undefined): string[] {
  const m = /^- Greeting words: (.+)\.$/m.exec(String(voice ?? ""));
  return m ? [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]) : [];
}
/**
 * A reply that opens with a greeting word the business's people do not use takes their most used one instead
 * ("שלום רחל," becomes "היי רחל,"). Only the greeting word changes; nothing when the voice names none.
 */
export function withBusinessGreeting(reply: string, words: string[]): { text: string; swapped: boolean } {
  const t = String(reply ?? "");
  const g = GREETING_WORDS.exec(t.trim())?.[1];
  if (!g || !words.length || words.some((w) => w.toLowerCase() === g.toLowerCase())) return { text: t, swapped: false };
  const lead = t.length - t.trimStart().length;
  return { text: `${t.slice(0, lead)}${words[0]}${t.slice(lead + g.length)}`, swapped: true };
}

// ── How the business addresses its customers (Omer, 2026-11-30: singular, learned from its own people) ──

/** At least this share of the replies that address the customer, in the feminine singular, makes it the voice's form. */
export const FEMININE_ADDRESS_SHARE = 0.6;
/**
 * The voice's address line from the people's own replies: feminine singular when most of the replies that address the
 * customer do; null with too little evidence (fewer than minAddressed such replies) or another majority.
 */
export function voiceAddressLine(agentReplies: string[], minAddressed = 10): string | null {
  let fem = 0, masc = 0;
  for (const r of agentReplies) {
    const f = addressFormsUsed(String(r ?? ""));
    if (f.feminine && !f.masculine) fem++;
    else if (f.masculine && !f.feminine) masc++;
  }
  const addressed = fem + masc;
  if (addressed < minAddressed || fem / addressed < FEMININE_ADDRESS_SHARE) return null;
  return `- Customer address: feminine singular (${Math.round((fem / addressed) * 100)}% of their replies that address the customer).`;
}
/** The address form the voice states, or null. */
export function voiceAddressForm(voice: string | null | undefined): "feminine" | null {
  return /^- Customer address: feminine singular/m.test(String(voice ?? "")) ? "feminine" : null;
}

// ── How the business opens (2026-11-24, Alea: the bot opened "לפי, כדי, אפשר"; the business "היי, בוקר, כן") ──

const GREETING = /^(?:היי+|הי|שלום|אהלן|בוקר טוב|בוקר אור|ערב טוב|צהריים טובים|hi+|hey+|hello|good (?:morning|evening))(?![\p{L}])/iu;
const firstWord = (s: string) => (String(s ?? "").trim().split(/\s+/)[0] ?? "").replace(/[^\p{L}\p{N}']/gu, "");

/**
 * The voice's opening line: how often the FIRST reply in a conversation opens with a greeting, and how later replies
 * open (straight with the answer, in the business's own first words). Null with too little evidence.
 */
export function voiceOpeningLine(pairs: VoicePair[], minEach = 10): string | null {
  const first = pairs.filter((p) => p.firstOfConversation).map((p) => p.agent);
  const later = pairs.filter((p) => !p.firstOfConversation).map((p) => p.agent);
  if (first.length < minEach || later.length < minEach) return null;
  const pct = (xs: string[]) => Math.round((xs.filter((x) => GREETING.test(x.trim())).length / xs.length) * 100);
  const words = new Map<string, number>();
  for (const x of later) { if (GREETING.test(x.trim())) continue; const w = firstWord(x); if (w) words.set(w, (words.get(w) ?? 0) + 1); }
  const top = [...words.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([w]) => `"${w}"`);
  return `- Opening: the first reply in a conversation opens with a greeting (often with the customer's name) in ${pct(first)}% of conversations; later replies open straight with the answer${top.length ? ` (${top.join(", ")})` : ""}, with a greeting only ${pct(later)}% of the time.`;
}

/** The voice's first-reply greeting share (the Opening line), or null. */
export function voiceGreetingShare(voice: string | null | undefined): number | null {
  const m = /^- Opening: the first reply in a conversation opens with a greeting[^\n]*? in (\d+)% of conversations/m.exec(String(voice ?? ""));
  return m ? Number(m[1]) : null;
}

/** At or above this share, a first reply that does not greet is not how the business opens. */
export const GREETING_HABIT_SHARE = 70;

/**
 * The first reply of a conversation, from a business that greets first (Alea: 84%), that opens without a greeting
 * (Alea proof, 2026-11-24: the bot opened "קיבלנו", "כדי", "לפי"). A style re-ask.
 */
export function opensUnlikeVoice(reply: string, share: number | null | undefined, ctx: { isFirstReply?: boolean; handedOff?: boolean }): boolean {
  if (!ctx.isFirstReply || ctx.handedOff || share == null || share < GREETING_HABIT_SHARE) return false;
  return !GREETING.test(String(reply ?? "").trim());
}
