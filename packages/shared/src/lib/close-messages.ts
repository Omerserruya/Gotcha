/**
 * Which messages an idle auto-close sends (Omer, 2026-12-09), for the person-held sweep ("idleAutomation")
 * and the AI employee's sweep ("botIdleAutomation") alike:
 *   - "both" (the default, as before): the reminder, then the closing message.
 *   - "closing_only": no reminder (nor the follow-up template in its place); the closing message at the close.
 *   - "none": no message at all; the conversation still closes on time.
 * The saved texts are kept whatever is picked, so switching back restores them.
 *
 * The close keeps its time. A person-held conversation closes autoCloseDelayMinutes after the last message,
 * as it did. The AI employee's close counted from the reminder, so without one it comes after both delays.
 */
export const CLOSE_MESSAGES = ["both", "closing_only", "none"] as const;
export type CloseMessages = (typeof CLOSE_MESSAGES)[number];

/** Anything else (absent, unknown) is the default. */
export const closeMessagesOf = (v: unknown): CloseMessages => (v === "closing_only" || v === "none" ? v : "both");

export const sendsReminder = (m: CloseMessages) => m === "both";
export const sendsClosing = (m: CloseMessages) => m !== "none";

/** The stored mode of a settings row (JSON text), or the default. */
export function closeMessagesIn(raw: string | null | undefined): CloseMessages {
  if (!raw) return "both";
  try { return closeMessagesOf(JSON.parse(raw)?.closeMessages); } catch { return "both"; }
}

/**
 * The AI employee's rule under the mode: without the reminder step its close comes after both delays (the
 * close counted from the reminder); with "none" the closing text is dropped. Pure.
 */
export function botRuleUnder<R extends { reminderEnabled: boolean; reminderDelayMinutes: number; reminderMessage: string; autoCloseDelayMinutes: number; autoCloseMessage: string }>(rule: R, mode: CloseMessages): R {
  if (mode === "both") return rule;
  const hadReminder = rule.reminderEnabled && !!rule.reminderMessage;
  return {
    ...rule,
    reminderEnabled: false,
    autoCloseDelayMinutes: (hadReminder ? rule.reminderDelayMinutes : 0) + rule.autoCloseDelayMinutes,
    autoCloseMessage: mode === "none" ? "" : rule.autoCloseMessage,
  };
}
