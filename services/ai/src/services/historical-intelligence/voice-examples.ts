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

const FEMININE_WORDS = /(?<![\u0590-\u05FF])(?:יקרה|מתוקה|מהממת|אהובה|חמודה|מלכה|נסיכה|גיבורה)(?![\u0590-\u05FF])/u;
/** A feminine future second person ("תהני", "תבואי", "תעדכני"): marked feminine, never shown to a neutral employee. */
const FEMININE_FUTURE = /(?<![\u0590-\u05FF])ת[\u0590-\u05FF]{2,5}י(?![\u0590-\u05FF])/u;
const MASCULINE_WORDS = /(?<![\u0590-\u05FF])(?:יקר|מתוק|אהוב|חמוד|אחי|גבר|מלך|נסיך|גיבור)(?![\u0590-\u05FF])/u;
const UNSAFE = /\[(?:email|link|phone|number)\]|\d|₪|ש["״']ח|(?<![\u0590-\u05FF])שח(?![\u0590-\u05FF])|\b(?:NIS|ILS|USD)\b|\$|€|https?:|www\./iu;
const EMOJI = /\p{Extended_Pictographic}/u;
const words = (s: string) => s.split(/\s+/).filter(Boolean);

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
    const arr = by.get(sit) ?? [];
    arr.push(safe);
    by.set(sit, arr);
  }
  const wantEmoji = emojiShare >= 0.5;
  const out: VoiceExample[] = [];
  for (const sit of EXAMPLE_SITUATIONS) {
    const all = by.get(sit) ?? [];
    if (!all.length) continue;
    const neutral = all.filter((x) => !x.feminine);
    const pool = neutral.length ? neutral : all;
    const mid = median(all.map((x) => words(x.text).length));
    // Typical: closest to the median length, then the business's usual emoji habit, then the most recent.
    const best = pool
      .map((x, i) => ({ x, i, d: Math.abs(words(x.text).length - mid), e: EMOJI.test(x.text) === wantEmoji ? 0 : 1 }))
      .sort((a, b) => a.d - b.d || a.e - b.e || b.i - a.i)[0].x;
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
