/**
 * v3's edge cases decided in code (the doc's "מקרי קצה", Omer's rules), before and after the model. Before: what gets
 * no answer at all (automated, personal, marketing, a person already handling it) and what goes straight to a person
 * (a person or a call asked for, a legal word or a threat, a note addressed to the team). After: a damaged item always
 * ends with the stop-use line and a hand-over. Every line here is fixed wording.
 */
import { automatedInbound, asksForPerson, damagedItem, safetyCase, noteOrThanks, addressedToTeam } from "../gates";
import { asksSomething } from "../../reply-style-check.service";

export type EdgeDecision =
  | { action: "model" }
  | { action: "silent"; why: string }
  | { action: "handoff"; why: string; lead?: { he: string; en: string } }
  /** A fixed line and no hand-over (order verification, 2026-12-04): sent exactly as written. */
  | { action: "reply"; why: string; lead: { readonly he: string; readonly en: string } };

export const CALL_ME = /(?<![֐-׿])(?:תתקשרו|תתקשרי|תתקשר|שיתקשרו|שיחזרו\s+אליי|תחזרו\s+אליי|להתקשר\s+אליי|לקבל\s+שיחה|שיחה\s+טלפונית|אפשר\s+טלפון)(?![֐-׿])|\b(?:call me|give me a call|phone me)\b/iu;
// "עו\"ד" with its quote only (2026-11-23, prod replay: "ועוד שאלה", "עוד 1", "עוד לא קיבלתי" read as a lawyer and were
// handed over); English words whole.
const LEGAL_OR_THREAT = /(?<![֐-׿])[והלבמ]?(?:עו["״]ד|עורך\s+דין|עורכת\s+דין|תביעה|אתבע|נתבע|לתבוע|בית\s+משפט|תביעות\s+קטנות|הגנת\s+הצרכן|משטרה|תלונה\s+במשטרה|הונאה|נוכלים|גנבים|רמאים|אפרסם\s+(?:אתכם|בכל)|ביקורת\s+שלילית)(?![֐-׿])|\b(?:lawyer|lawsuit|sue|court|police|fraud|scam)\b/iu;

export function beforeModel(i: {
  incoming: string;
  conversation: { channel?: string | null; customerExternalId?: string | null; relevanceCategory?: string | null; handledBy?: string | null };
  lastInbound?: { body?: string | null; metadata?: any } | null;
}): EdgeDecision {
  const t = String(i.incoming ?? "");
  const auto = automatedInbound({ channel: i.conversation.channel, sender: i.conversation.customerExternalId, body: i.lastInbound?.body ?? t, metadata: i.lastInbound?.metadata });
  if (auto) return { action: "silent", why: `automated:${auto}` };
  // Not here (2026-11-23, prod replay: 32 business turns silenced): who handles the conversation and its relevance label
  // are the worker's gates, read as of the message (relevanceHidden with its confidence and filter; a person or a
  // hand-over owns it). Read here they were the conversation's state NOW: stale on a live turn, wrong in a replay.
  if (LEGAL_OR_THREAT.test(t)) return { action: "handoff", why: "legal word or threat" };
  if (asksForPerson(t) || CALL_ME.test(t)) return { action: "handoff", why: "the customer asked for a person or a call" };
  if (addressedToTeam(t) && noteOrThanks(t, asksSomething(t), false, false)) return { action: "handoff", why: "a note addressed to the team", lead: { he: "תודה על העדכון.", en: "Thank you for letting us know." } };
  return { action: "model" };
}

export const STOP_USE_LINE = { he: "בינתיים מומלץ להפסיק להשתמש בזה.", en: "Meanwhile, it is best to stop using it." };
/** A damaged or broken item, or harm: the answer stands, the stop-use line goes with it, and a person takes over. */
/** context: our own last replies, for what "it" is in "it doesn't work" (a login, a code, a payment; damagedItem). */
export const damagedCase = (incoming: string, inbound: string[], context: string[] = []) => damagedItem(incoming, inbound, context) || safetyCase([...inbound.slice(-3), incoming]);

/**
 * The card's "do not ask again" (the doc: "שאלה על פרט שכבר נאסף נמחקת מהתשובה" in code): a question in the reply
 * about a detail the card already holds is a re-ask reason (never a deletion).
 */
const DETAIL_WORDS: Array<[RegExp, RegExp]> = [
  [/order|הזמנ/i, /(?<![֐-׿])(?:מספר\s+(?:ה)?הזמנה|מס['׳]?\s*הזמנה|order (?:number|id))/iu],
  [/size|מיד/i, /(?<![֐-׿])(?:איזו\s+מידה|באיזו\s+מידה|מה\s+(?:ה)?מידה|what size)/iu],
  [/colou?r|צבע/i, /(?<![֐-׿])(?:איזה\s+צבע|באיזה\s+צבע|מה\s+(?:ה)?צבע|what colou?r)/iu],
  [/mail|מייל/i, /(?<![֐-׿])(?:(?:ה)?מייל|כתובת\s+(?:ה)?מייל|e-?mail)/iu],
  [/phone|טלפון/i, /(?<![֐-׿])(?:מספר\s+(?:ה)?טלפון|phone number)/iu],
  [/width|depth|dimension|measure|רוחב|עומק|מידות/i, /(?<![֐-׿])(?:רוחב|עומק|המידות|dimensions)/iu],
];
export function asksCollectedAgain(reply: string, collected: Record<string, unknown>): string[] {
  const questions = (String(reply ?? "").match(/[^.!?\n]*\?/g) ?? []).join(" ");
  if (!questions) return [];
  const out: string[] = [];
  for (const [key, v] of Object.entries(collected ?? {})) {
    if (key.startsWith("_") || v == null || v === "") continue;
    const hit = DETAIL_WORDS.find(([k]) => k.test(key));
    if (hit && hit[1].test(questions)) out.push(`the card already holds ${key}=${String(v)}: do not ask for it again, use it`);
  }
  return out;
}

/** A write the card says is already waiting or done is never sent twice: refused before it runs. */
export function alreadyPending(tool: string, pending: Array<{ text?: string | null }>): string | null {
  const name = String(tool ?? "");
  return (pending ?? []).some((p) => String(p?.text ?? "").startsWith(`${name}:`))
    ? `${name} was already sent in this conversation (see the card); do not send it again: tell the customer its state`
    : null;
}
