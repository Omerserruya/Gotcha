import { V4_HANDOFF_REASONS, V4_HUMAN_ACTIONS, type V4HandoffReason, type V4ModelOutput, type V4PolicyDecision } from "./contract";

/**
 * The ONE hand-over policy (spec item 3). Deterministic, no model call, no I/O. Both the edge shortcut (before the
 * model) and the turn's end (after the model) decide here, and both decisions are traced.
 *
 * | Case                                                    | Action                                                  |
 * | greeting, emoji, thanks, story mention                  | answer or react, never hand over                        |
 * | missing fact                                            | search first; answer the rest + owner_question           |
 * | asked for a person or a call                            | hand over, a human line + a real ETA (IL hours)          |
 * | needs human action (callback, order change/cancel,      | ALWAYS hand over with details; never dropped             |
 * |   refund, damage, reservation, special quote)           |                                                         |
 * | anger, complaint, churn                                 | apology, then hand over                                 |
 * | owner rules                                             | as written                                              |
 * | web chat with no staff                                  | capture contact, alert the owner, ETA                   |
 *
 * The cues below are the customer's own words, generic (Hebrew and English), never a tenant's.
 */

export type V4Cue = "asked_for_person" | Exclude<V4HandoffReason, "asked_for_person" | "owner_rule" | "no_staff_webchat">;

const CUES: Array<[V4Cue, RegExp]> = [
  ["callback", /(?:תחזר[וי]|תתקשר[וי]|שיחזר[וי]|שיתקשר[וי]|תצלצל[וי]|חזרו\s+אלי|להתקשר\s+אלי|שיחה\s+חוזרת|call\s+me(?:\s+back)?|call\s+back|give\s+me\s+a\s+call|phone\s+me)/iu],
  ["asked_for_person", /(?:נציג(?:ה)?|בן\s*אדם|אדם\s+אמיתי|מישהו\s+אמיתי|לדבר\s+עם\s+(?:מישהו|נציג|בעל(?:ת)?\s+העסק|מנהל|אדם)|איש\s+קשר\s+אנושי|human|real\s+person|(?:speak|talk)\s+(?:to|with)\s+(?:a\s+|an\s+|someone|somebody|the\s+)?(?:person|human|agent|representative|manager|owner|someone|somebody)|representative)/iu],
  ["order_cancel", /(?:לבטל\s+(?:את\s+)?(?:ה)?הזמנה|ביטול\s+(?:ה)?הזמנה|cancel\s+(?:my\s+|the\s+)?order)/iu],
  ["order_change", /(?:לשנות\s+(?:את\s+)?(?:ה)?(?:הזמנה|כתובת)|לעדכן\s+(?:את\s+)?(?:ה)?(?:הזמנה|כתובת)|להוסיף\s+להזמנה|change\s+(?:my\s+|the\s+)?(?:order|address)|update\s+(?:my\s+|the\s+)?(?:order|address))/iu],
  ["refund", /(?:החזר\s+כספי|זיכוי|להחזיר\s+(?:לי\s+)?(?:את\s+)?הכסף|refund|money\s+back)/iu],
  ["damage", /(?:הגיע\w*\s+(?:שבור|שבורה|פגום|פגומה|קרוע|קרועה|הפוך|רטוב)|נשבר|נשברה|פגום|פגומה|שבור|שבורה|damaged|broken|arrived\s+(?:broken|damaged)|defective)/iu],
  ["reservation", /(?:לשריין|תשריינ[וי]|שמר[וי]\s+לי|לשמור\s+לי|תשמר[וי]\s+לי|reserve|hold\s+(?:it|one|them)\s+for\s+me|put\s+(?:it|one)\s+aside)/iu],
  ["special_quote", /(?:הצעת\s+מחיר|מחיר\s+מיוחד|כמות\s+גדולה|סיטונא|price\s+quote|a\s+quote|bulk|wholesale)/iu],
  ["complaint", /(?:הפסדתם\s+אותי|לא\s+(?:אזמין|אקנה)\s+(?:מכם\s+)?(?:שוב|יותר)|שירות\s+(?:גרוע|מחורבן|על\s+הפנים|מזעזע)|מאוכזב(?:ת)?|כועס(?:ת)?|נמאס\s+לי|בושה|חוצפה|תלונה|scandal|complain|complaint|terrible\s+service|disappointed|never\s+(?:again|buying)|worst)/iu],
];

/** The customer's cues in this turn's words (a question about a refund policy is still a refund cue: the policy hands
 * over only when the model did not answer it from a doc, see decideAfterModel). */
export function cuesOf(text: string): V4Cue[] {
  const t = String(text ?? "");
  return CUES.filter(([, re]) => re.test(t)).map(([c]) => c);
}

const GREETING = /^(?:היי+|הי|שלום|אהלן|הלו|בוקר\s+טוב|ערב\s+טוב|צהריים\s+טובים|לילה\s+טוב|שבוע\s+טוב|שבת\s+שלום|מה\s+נשמע|מה\s+קורה|hi+|hello|hey+|good\s+(?:morning|evening|afternoon|night))[\s!.,?]*$/iu;
const THANKS = /^(?:תודה(?:\s+רבה)?(?:\s+לך|\s+לכם)?|תודה\s+רבה\s+רבה|תנקס|thanks?(?:\s+you)?(?:\s+so\s+much)?|thx|ty|מעולה(?:\s+תודה)?|סבבה(?:\s+תודה)?|אחלה(?:\s+תודה)?|יופי(?:\s+תודה)?|great(?:\s+thanks)?|perfect(?:\s+thanks)?|ok(?:ay)?(?:\s+thanks)?|אוקי(?:\s+תודה)?|בסדר(?:\s+תודה)?)[\s!.,?❤️🙏😊👍🌸💕]*$/iu;
const ONLY_EMOJI = /^[\p{Extended_Pictographic}\p{Emoji_Component}\u200d\ufe0f\s]+$/u;

export type SmallTalk = "greeting" | "thanks" | "emoji" | "story_mention" | null;

export function smallTalkOf(text: string, opts: { storyMention?: boolean } = {}): SmallTalk {
  const t = String(text ?? "").trim();
  if (opts.storyMention && (!t || /^\[(?:story|ig_story)[^\]]*\]$/i.test(t))) return "story_mention";
  if (!t) return null;
  if (ONLY_EMOJI.test(t) && /\p{Extended_Pictographic}/u.test(t)) return "emoji";
  if (GREETING.test(t)) return "greeting";
  if (THANKS.test(t)) return "thanks";
  return null;
}

export interface EdgeInput {
  incoming: string;
  storyMention?: boolean;
  eta: V4PolicyDecision["eta"];
}

/**
 * The edge shortcut, before any model call. It never hands over and never skips the model: small talk is answered by
 * the model under the "never hand over" rule (decideAfterModel enforces it). Null when the turn is not small talk.
 */
export function decideEdge(i: EdgeInput): V4PolicyDecision | null {
  const kind = smallTalkOf(i.incoming, { storyMention: i.storyMention });
  if (!kind) return null;
  return { rule: "small_talk", action: kind === "emoji" || kind === "story_mention" ? "react" : "answer", handoffReason: null, overrodeModel: false, stage: "edge", eta: i.eta };
}

export interface AfterModelInput {
  edge: V4PolicyDecision | null;
  cues: V4Cue[];
  output: V4ModelOutput;
  /** A doc or tool result the reply cites for a cue's subject (a refund POLICY answered from a doc is not a refund). */
  answeredFromSource: boolean;
  channel: string;
  /** No person can take the conversation on this account (its hand-over mode is "none"). */
  noStaff: boolean;
  eta: V4PolicyDecision["eta"];
}

const validReason = (r: unknown): r is V4HandoffReason => typeof r === "string" && (V4_HANDOFF_REASONS as readonly string[]).includes(r);

/** The first cue that is a needed human action, in the table's order. */
function humanActionCue(cues: V4Cue[]): V4HandoffReason | null {
  for (const c of cues) if (V4_HUMAN_ACTIONS.has(c as V4HandoffReason)) return c as V4HandoffReason;
  return null;
}

/**
 * The turn's end. Order matters: a needed human action outranks everything (never dropped); then an explicit ask for
 * a person; then a complaint; then the owner's rule; then small talk (never a hand-over); then the model's own status.
 */
export function decideAfterModel(i: AfterModelInput): V4PolicyDecision {
  const o = i.output;
  const modelReason = validReason(o.handoff_reason) ? o.handoff_reason : null;
  const modelHandsOver = o.status === "handoff";
  const handoff = (rule: V4PolicyDecision["rule"], reason: V4HandoffReason): V4PolicyDecision => {
    const webNoStaff = i.noStaff && String(i.channel).toUpperCase() === "WEBCHAT";
    const finalReason: V4HandoffReason = webNoStaff ? "no_staff_webchat" : reason;
    return {
      rule: webNoStaff ? "webchat_no_staff" : rule, action: "handoff", handoffReason: finalReason,
      overrodeModel: !(modelHandsOver && modelReason === reason), stage: "after_model", eta: i.eta,
    };
  };

  // 1. A needed human action: the model's reason, else the customer's words. A cue the reply answered from a source
  // (a policy question) is not an action request, unless the model itself handed over for it.
  const modelAction = modelReason && V4_HUMAN_ACTIONS.has(modelReason) ? modelReason : null;
  const cueAction = humanActionCue(i.cues);
  if (modelAction) return handoff("needs_human_action", modelAction);
  if (cueAction && !i.answeredFromSource) return handoff("needs_human_action", cueAction);

  // 2. The customer asked for a person or a call.
  if (modelReason === "asked_for_person" || i.cues.includes("asked_for_person")) return handoff("asked_for_person", "asked_for_person");

  // 3. Anger, a complaint, churn: the reply apologises (the prompt), then a person.
  if (modelReason === "complaint" || i.cues.includes("complaint")) return handoff("complaint", "complaint");

  // 4. The owner's written rule.
  if (modelReason === "owner_rule" && modelHandsOver) return handoff("owner_rule", "owner_rule");

  // 5. Small talk never hands over.
  if (i.edge?.rule === "small_talk") {
    return { ...i.edge, stage: "after_model", overrodeModel: modelHandsOver };
  }

  // 6. A hand-over with no valid reason is a missing fact: answer the rest and ask the owner (after a search).
  if (modelHandsOver || o.owner_question) {
    return { rule: "missing_fact", action: "owner_question", handoffReason: null, overrodeModel: modelHandsOver, stage: "after_model", eta: i.eta };
  }

  // 7. The model's own status (continue or resolved) stands.
  return { rule: "model", action: "answer", handoffReason: null, overrodeModel: false, stage: "after_model", eta: i.eta };
}
