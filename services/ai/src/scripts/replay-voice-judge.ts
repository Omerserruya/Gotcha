/**
 * The blind judge and the style stats of a voice replay (replay-v2 --judge).
 *
 * For a turn where a person at the business really answered, the judge sees
 * the customer's message and two replies, the person's and the bot's, in an
 * order fixed by the turn's id, and is asked which one the business wrote.
 * Picking the bot is "fooled". The style stats set the bot's replies against
 * the business's real counts: how often an emoji, how long, how it opens.
 */
import { z } from "zod";
import { structuredCall } from "../services/historical-intelligence/llm";

export const JUDGE_SYSTEM = `You are shown a customer's message to a business and two replies, A and B. One was written by a person who works at the business. The other was written by an AI assistant. Decide which one the business's person wrote, from how it reads: wording, length, tone, punctuation, emoji. Facts may differ between the two; do not judge on facts.
Reply with ONLY a JSON object: {"pick":"A"} or {"pick":"B"}.`;

const JudgeSchema = z.object({ pick: z.enum(["A", "B"]) });

/** A stable coin per turn: the same turn gets the same order run after run. */
export function botIsA(turnId: string): boolean {
  let h = 2166136261;
  for (let i = 0; i < turnId.length; i++) { h ^= turnId.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0) % 2 === 0;
}

export function judgeUser(customer: string, a: string, b: string): string {
  return `Customer: ${customer}\n\nA: ${a}\n\nB: ${b}`;
}

export interface JudgeResult { fooled: boolean; pick: "A" | "B" }

export async function judgeTurn(args: { tenantId: string; turnId: string; customer: string; real: string; bot: string; call?: typeof structuredCall }): Promise<JudgeResult | null> {
  const botA = botIsA(args.turnId);
  const [a, b] = botA ? [args.bot, args.real] : [args.real, args.bot];
  const out = await (args.call ?? structuredCall)({
    tenantId: args.tenantId,
    schema: JudgeSchema,
    system: JUDGE_SYSTEM,
    user: judgeUser(args.customer, a, b),
    feature: "replay_voice_judge",
    // Room for a reasoning model's thinking: at 50 the default model returned no content and the turn had no verdict.
    maxTokens: 600,
  });
  if (!out) return null;
  return { pick: out.pick, fooled: (out.pick === "A") === botA };
}

const EMOJI_RE = /\p{Extended_Pictographic}/u;

export interface StyleTally { replies: number; withEmoji: number; words: number[]; openings: Map<string, number>; hedges: number; plural: number; singular: number }
export const newTally = (): StyleTally => ({ replies: 0, withEmoji: 0, words: [], openings: new Map(), hedges: 0, plural: 0, singular: 0 });

/** A careful machine's hedge or a system limit (2026-11-30, brand voice): the replies that carry one. */
export const HEDGE_RE = /(?<![\u0590-\u05FF])(?:לפי\s+(?:ה)?מידע\s+(?:שיש\s+)?(?:לי|שלי)|לא\s+מצוינ?(?:ת|ים|ות)?|אין\s+לי\s+(?:אישור|גישה|אפשרות|יכולת)|רגע\s+אחד|בודקים\s+רגע|פער\s+בסנכרון|בתור\s+בוט|מגבלות\s+(?:ה)?מערכת)(?![\u0590-\u05FF])|\b(?:based on the information i have|i don'?t have access|as an ai|not specified)\b/iu;
/** Addressing the customer in the plural ("תרצו", "לכם", "אתם") vs the singular ("תרצה/י", "לך", "את/ה ..."). */
const PLURAL_ADDRESS = /(?<![\u0590-\u05FF])(?:תרצו|תוכלו|אתם|לכם|שלכם|אליכם|מוזמנים|תשלחו|תכתבו|תגידו)(?![\u0590-\u05FF])/u;
const SINGULAR_ADDRESS = /(?<![\u0590-\u05FF])(?:תרצה|תרצי|תוכל|תוכלי|לך|שלך|אלייך|אליך|מוזמנת|מוזמן|תשלח|תשלחי|תכתוב|תכתבי|תגיד|תגידי)(?![\u0590-\u05FF])/u;

/** The first word, lowercased, without punctuation or emoji: "היי!" and "היי 😊" open the same way. */
export function openingWord(text: string): string {
  return String(text ?? "").trim().split(/\s+/)[0]?.toLowerCase().replace(/[^\p{L}\p{N}']/gu, "") ?? "";
}

export function tally(t: StyleTally, text: string): void {
  const s = String(text ?? "").trim();
  if (!s) return;
  t.replies++;
  if (EMOJI_RE.test(s)) t.withEmoji++;
  t.words.push(s.split(/\s+/).filter(Boolean).length);
  if (HEDGE_RE.test(s)) t.hedges++;
  if (PLURAL_ADDRESS.test(s)) t.plural++;
  if (SINGULAR_ADDRESS.test(s)) t.singular++;
  const o = openingWord(s);
  if (o) t.openings.set(o, (t.openings.get(o) ?? 0) + 1);
}

export function median(xs: number[]): number {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
}

export function topOpenings(m: Map<string, number>, n = 3): string {
  return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([w, c]) => `${w} ${c}`).join(", ") || "-";
}

const pct = (a: number, b: number) => (b ? `${Math.round((a / b) * 100)}%` : "-");

/** One summary row: judged turns, fooled rate, and bot vs business on emoji, length, opening. */
export function judgeRow(tenantId: string, voice: string, judged: number, fooled: number, bot: StyleTally, real: StyleTally): string {
  return `| ${tenantId} | ${voice} | ${judged} | ${pct(fooled, judged)} | ${pct(bot.withEmoji, bot.replies)} / ${pct(real.withEmoji, real.replies)} | ${median(bot.words)} / ${median(real.words)} | ${pct(bot.hedges, bot.replies)} / ${pct(real.hedges, real.replies)} | ${pct(bot.plural, bot.replies)}:${pct(bot.singular, bot.replies)} / ${pct(real.plural, real.replies)}:${pct(real.singular, real.replies)} | ${topOpenings(bot.openings)} / ${topOpenings(real.openings)} |`;
}

export const JUDGE_TABLE_HEAD = [
  "| tenant | voice | judged | fooled | emoji bot / business | median words bot / business | hedges bot / business | plural:singular bot / business | openings bot / business |",
  "|---|---|---|---|---|---|---|---|---|",
];
