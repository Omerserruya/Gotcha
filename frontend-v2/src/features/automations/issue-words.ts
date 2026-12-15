import { ISSUE_CODES, type Issue } from '@/api/contracts/automations';

import { MAX_HANDOVER_MESSAGE, MAX_HANDOVER_TEXT } from './handover-section';
import { PUBLIC_REPLY_MAX } from './reply-limits';

/**
 * Which `issues.*` line says an issue, and its values; `null` for a code we
 * have no words for (the server's own message is shown then).
 *
 * ★ `handover_invalid` has three causes and they need different words
 *   (Backend 39ebfd7f's `reason`): a person no longer active, a department
 *   inactive or gone, or a shape it could not read (the default, and what a
 *   /validate issue without a reason reads as).
 */
export function issueWords(
  issue: Issue,
): { readonly key: string; readonly values?: Record<string, number> } | null {
  if (!(ISSUE_CODES as readonly string[]).includes(issue.code)) return null;
  if (issue.code === 'handover_invalid') {
    const reason = (issue as { reason?: unknown }).reason;
    if (reason === 'inactive_user') return { key: 'issues.handover_inactive_user' };
    if (reason === 'inactive_department') return { key: 'issues.handover_inactive_department' };
    return { key: 'issues.handover_invalid' };
  }
  if (issue.code === 'text_too_long') {
    // The hand-over message has its own bound (Backend: `reason: "handover_message"`).
    // A comment's public reply, or one of its wordings (Backend 69325b78f: `reason: "comment_reply"`).
    const reason = (issue as { reason?: unknown }).reason;
    const max =
      reason === 'handover_message'
        ? MAX_HANDOVER_MESSAGE
        : reason === 'comment_reply'
          ? PUBLIC_REPLY_MAX
          : MAX_HANDOVER_TEXT;
    return { key: 'issues.text_too_long', values: { max } };
  }
  return { key: `issues.${issue.code}` };
}
