/**
 * ★★ send_comment_reply's targets (chatbot automation-catalog.ts ~703;
 * Instagram-Team 14.12). `replyIn` missing is "public": automations saved
 * before it existed. Anything else the route refuses (invalid_reply_in), so
 * the screen reads it as "public" too - the radio then shows what saving
 * would send, not a value no option names.
 */
export const REPLY_TARGETS = ['public', 'dm', 'both'] as const;
export type ReplyTarget = (typeof REPLY_TARGETS)[number];

/** The judge's own branch words, so both ends of a judge flow say the same thing. */
export const REPLY_TARGET_WORDS = {
  public: 'public',
  dm: 'dm',
  both: 'public_dm',
} as const satisfies Record<ReplyTarget, string>;

/** COMMENT_INSTRUCTIONS_MAX on the route. */
export const REPLY_INSTRUCTIONS_MAX = 1000;

/** The judge's texts, offered as variables to a reply step in a flow that has a judge. */
export const JUDGE_VARIABLES = ['judge.publicText', 'judge.dmText'] as const;

export function replyInOf(data: Record<string, unknown>): ReplyTarget {
  return (REPLY_TARGETS as readonly unknown[]).includes(data.replyIn)
    ? (data.replyIn as ReplyTarget)
    : 'public';
}

const empty = (v: unknown) => typeof v !== 'string' || v.trim() === '';

/**
 * What the route would refuse: text mode needs the public text for public or
 * both (text_required) and the DM for dm or both (dm_text_required); AI mode
 * needs its employee (agent_required) and instructions within 1000.
 */
export function replyIncomplete(data: Record<string, unknown>): boolean {
  if (data.mode === 'ai') {
    return (
      empty(data.agentId) ||
      (typeof data.instructions === 'string' &&
        data.instructions.trim().length > REPLY_INSTRUCTIONS_MAX)
    );
  }
  const target = replyInOf(data);
  return (target !== 'dm' && empty(data.text)) || (target !== 'public' && empty(data.dmText));
}
