/**
 * A fact asked again that the customer cannot give (2026-12-01, Omer's Smoovee test by voice: the base's width and
 * depth were asked four times, after "לא יודע", after "מה אתה רציני תמי 4", and after the photo the bot itself asked
 * for). Once a fact was asked and the customer could not give it (said they do not know, or sent what was asked and it
 * did not resolve it), or it was already asked twice, it is never asked again: the business's fallback, a person,
 * takes it. Generic: a question is the same fact by its content words, never by a business's words.
 */

/** "I don't know" in the customer's words. */
export const DONT_KNOW = /(?<![֐-׿])(?:לא\s+(?:יודע|יודעת|יודעים|בטוח|בטוחה|זוכר|זוכרת)|אין\s+לי\s+(?:מושג|מידע|דרך\s+לדעת)|אין\s+(?:לי\s+)?(?:מטר|סרגל))(?![֐-׿])|\b(?:i\s+(?:don'?t|do\s+not)\s+know|no\s+idea|not\s+sure|can'?t\s+(?:measure|check))\b/iu;
/** Words that say nothing about which fact is asked. */
const STOP = new Set(["מה", "האם", "איך", "איזה", "איזו", "אילו", "כמה", "אפשר", "תוכל", "תוכלי", "תוכלו", "לשלוח", "שלח", "שלחי", "לי", "לך", "לכם", "את", "של", "על", "עם", "אם", "או", "גם", "זה", "זו", "יש", "כדי", "לוודא", "התאמה", "בבקשה", "בדיוק", "המכשיר", "מכשיר", "שלך", "שלכם", "the", "and", "you", "your", "can", "could", "please", "what", "which", "how", "send", "for", "with", "that", "this", "is", "are"]);

/** The questions a text asks (its sentences ending in "?"). */
export function questionsOf(text: string): string[] {
  return (String(text ?? "").match(/[^.!?？\n]*[?？]/g) ?? []).map((q) => q.trim()).filter((q) => q.length > 2);
}

/** A question's content words: three letters or more, one Hebrew prefix letter off a long word, no stop word. */
export function factWords(question: string): Set<string> {
  const out = new Set<string>();
  for (const raw of String(question ?? "").toLowerCase().match(/[\p{L}][\p{L}'׳"״]*/gu) ?? []) {
    let w = raw.replace(/['׳"״]/g, "");
    if (/^[א-ת]{5,}$/.test(w) && /^[והבלמש]/.test(w)) w = w.slice(1);
    if (w.length >= 3 && !STOP.has(w)) out.add(w);
  }
  return out;
}

/** The same fact: two content words shared, or most of the shorter question's. */
export function sameFact(a: Set<string>, b: Set<string>): boolean {
  if (!a.size || !b.size) return false;
  let shared = 0;
  for (const w of a) if (b.has(w)) shared++;
  return shared >= 2 || shared >= Math.ceil(Math.min(a.size, b.size) * 0.6);
}

export interface HistoryRow { direction: string; body?: string | null; messageType?: string | null; senderName?: string | null; metadata?: any }
export interface RepeatedAsk { question: string; times: number; why: "cannot_give" | "sent_and_unresolved" | "asked_twice" }

const MEDIA = new Set(["image", "document", "video", "photo"]);

/**
 * The reply asks again for a fact the customer cannot give. `history` is the conversation, oldest first, this turn's
 * inbound included. Only the bot's own lines count as asks (a person's are theirs). Null when it is not such a re-ask.
 */
export function repeatedAsk(reply: string | null, history: HistoryRow[], recentBotLines = 6): RepeatedAsk | null {
  const asked = questionsOf(String(reply ?? ""));
  if (!asked.length) return null;
  const rows = history ?? [];
  const botIdx = rows.map((m, i) => ({ m, i })).filter(({ m }) => m.direction === "OUTBOUND" && !String(m.senderName ?? "").includes("@") && m?.metadata?.source !== "whatsapp_business_app").slice(-recentBotLines);
  for (const q of asked) {
    const fq = factWords(q);
    if (fq.size < 1) continue;
    const earlier = botIdx.filter(({ m }) => questionsOf(String(m.body ?? "")).some((x) => sameFact(factWords(x), fq)));
    if (!earlier.length) continue;
    const after = rows.slice(earlier[0].i + 1).filter((m) => m.direction === "INBOUND");
    if (after.some((m) => DONT_KNOW.test(String(m.body ?? "")))) return { question: q, times: earlier.length + 1, why: "cannot_give" };
    if (after.some((m) => MEDIA.has(String(m.messageType ?? "").toLowerCase()))) return { question: q, times: earlier.length + 1, why: "sent_and_unresolved" };
    if (earlier.length >= 2) return { question: q, times: earlier.length + 1, why: "asked_twice" };
  }
  return null;
}

/**
 * The reply without its questions that ask again for what the customer cannot give (each judged as repeatedAsk
 * judges it); its other sentences as they were. The same text when it has none.
 */
export function withoutRepeatedAsk(reply: string, history: HistoryRow[]): string {
  const text = String(reply ?? "");
  const pieces = text.match(/[^.!?？\n]+[.!?？]*\s*/g) ?? [];
  const kept = pieces.filter((p) => !(/[?？]/.test(p) && repeatedAsk(p.trim(), history)));
  return kept.length === pieces.length ? text : kept.join("").trim();
}
