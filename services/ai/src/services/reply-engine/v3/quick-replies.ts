/**
 * Quick replies after a narrowing question (2026-12-03, Omer, async parity for the web chat): when the reply asks the
 * customer to choose ("which style: sneakers, boots, moccasins, sandals?"), 2 to 5 short options go beside the text,
 * and a tap sends that option as her message.
 *
 * The model proposes them (respond.quick_replies); the code keeps them only when every one is the store's own words
 * of this turn: a category, a facet value or a product word found in a product or tool source the model read, or in
 * the store's own category names. One option not found there, and none are sent: an option is never invented.
 *
 * Only on a web chat (the website widget and the Shopify chat), only for an answer that ends with a question, never
 * with a hand-over. WhatsApp and Instagram get none (for now). Generic: no business's words.
 */
export const QUICK_REPLY_CHANNELS = new Set(["WEBCHAT", "SHOPIFY_LIVE_CHAT"]);
export const QUICK_REPLIES_MIN = 2;
export const QUICK_REPLIES_MAX = 5;
export const QUICK_REPLY_MAX_LEN = 40;

const norm = (s: unknown) => String(s ?? "").toLowerCase().replace(/[֑-ׇ]/g, "").replace(/[״"׳'`]/g, "").replace(/[-_/]+/g, " ").replace(/\s+/g, " ").trim();
/** A JSON source keeps "ס" escapes and quotes: read it as text. */
const readable = (s: string) => String(s ?? "").replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));

export interface QuickReplySource { kind: string; text: string; ok?: boolean }

/** The options as the widget gets them: trimmed, one line, 1 to 40 characters, no repeats. */
export function cleanQuickReplies(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const x of raw) {
    if (typeof x !== "string") continue;
    const t = x.replace(/\s+/g, " ").trim().replace(/[.!?？,;:]+$/u, "").trim();
    if (!t || t.length > QUICK_REPLY_MAX_LEN) continue;
    const k = norm(t);
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(t);
  }
  return out;
}

/** The reply asks her something: its last sentence is a question. */
export const endsWithQuestion = (reply: string) => /[?？]\s*[\p{Emoji_Presentation}\s]*$/u.test(String(reply ?? "").trim());

/** One option is the store's own words of this turn. */
export function inStoreWords(option: string, sources: Iterable<QuickReplySource>, storeNames: string[] = []): boolean {
  const o = norm(option);
  if (o.length < 2) return false;
  // A word inside a longer word is not the option ("גב" in "גבוה"): the match is on whole words.
  const re = new RegExp(`(?<![\\p{L}\\p{N}])${o.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}])`, "u");
  for (const s of sources) {
    if (s.kind !== "product" && s.kind !== "tool") continue;
    if (s.kind === "tool" && s.ok === false) continue;
    if (re.test(norm(readable(s.text)))) return true;
  }
  return storeNames.some((n) => re.test(norm(n)));
}

export interface QuickRepliesInput {
  proposed: unknown;
  reply: string | null;
  handoff: string | null;
  channel: unknown;
  sources: Iterable<QuickReplySource>;
  storeNames?: string[] | null;
}

/** The options that go, and why none did (for the trace). */
export function groundedQuickReplies(i: QuickRepliesInput): { options: string[]; why: string } {
  const proposed = cleanQuickReplies(i.proposed);
  if (!proposed.length) return { options: [], why: "none_proposed" };
  if (!QUICK_REPLY_CHANNELS.has(String(i.channel ?? "").toUpperCase())) return { options: [], why: "channel" };
  if (i.handoff || !i.reply) return { options: [], why: "not_an_answer" };
  if (!endsWithQuestion(i.reply)) return { options: [], why: "no_question" };
  const options = proposed.slice(0, QUICK_REPLIES_MAX);
  if (options.length < QUICK_REPLIES_MIN) return { options: [], why: "too_few" };
  const sources = [...i.sources];
  if (!options.every((o) => inStoreWords(o, sources, i.storeNames ?? []))) return { options: [], why: "not_store_words" };
  return { options, why: "sent" };
}

/** What the respond tool tells the model. */
export const QUICK_REPLIES_DESCRIPTION =
  "Only when the reply ends with ONE question that asks the customer to choose between kinds (a category, a style, a size, a colour): 2 to 5 short options she can tap, each copied exactly from this turn's tool results or catalogue (a category or a filter value the store has), never invented, at most 40 characters each. Otherwise an empty list.";
