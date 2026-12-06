import { isApiError } from '@/api/client/api-error';
import { browserApi } from '@/api/client/browser-api';
import {
  actionDecisionSchema,
  type ActionBlock,
  threadDetailSchema,
} from '@/api/contracts/assistant-threads';
import { assistantEndpoints } from '@/api/endpoints/registry';
import { logger } from '@/observability/logger';

/**
 * A decision on a Command Center action (Backend, 29.11), from the browser, as
 * the thread itself is read and written (use-assistant-thread.ts).
 *
 *   text         a reply's words as edited before sending (at most 4000)
 *   confirmText  a destructive action's typed word
 */
export type ActionDecisionBody =
  | { readonly decision: 'decline' }
  | { readonly decision: 'confirm'; readonly text?: string; readonly confirmText?: string };

export const MAX_REPLY_TEXT = 4000;

/**
 * What a decision came back as, in the card's terms:
 *
 *   ok          200 / 202: the block as the server now holds it (done, failed,
 *               running, declined; on a second confirm, its current state)
 *   decided     409 action_decided: decided the other way already (another tab)
 *   expired     410 action_expired: older than 24 hours
 *   forbidden   403: this person may not do this; nothing ran
 *   mismatch    422 confirm_mismatch: the typed word is not the word
 *   unsendable  422 reply_unsendable: the block is now failed, with its reason
 *   failed      anything else; nothing is known to have run
 *
 * A refusal carries the block re-read from the thread where it can, so the
 * card shows what is true now instead of what it offered.
 */
export type ActionRefusal =
  'decided' | 'expired' | 'forbidden' | 'mismatch' | 'unsendable' | 'failed';
export type ActionDecisionResult =
  | { readonly ok: true; readonly block: ActionBlock }
  | { readonly ok: false; readonly reason: ActionRefusal; readonly block: ActionBlock | null };

export function refusalOf(cause: unknown): ActionRefusal {
  if (!isApiError(cause)) return 'failed';
  if (cause.status === 409) return 'decided';
  if (cause.status === 410) return 'expired';
  if (cause.status === 403) return 'forbidden';
  if (cause.status === 422 && cause.code === 'confirm_mismatch') return 'mismatch';
  if (cause.status === 422 && cause.code === 'reply_unsendable') return 'unsendable';
  return 'failed';
}

export async function decideAction(
  threadId: string,
  messageId: string,
  actionId: string,
  body: ActionDecisionBody,
): Promise<ActionDecisionResult> {
  try {
    const read = await browserApi.post({
      endpoint: assistantEndpoints.action(threadId, messageId, actionId),
      payload: actionDecisionSchema,
      body,
    });
    return { ok: true, block: read.block };
  } catch (cause) {
    const reason = refusalOf(cause);
    if (reason === 'failed') logger.warn('home.action_decide_failed', { cause });
    return { ok: false, reason, block: await readAction(threadId, messageId, actionId) };
  }
}

/**
 * The block as the thread holds it now (`GET /threads/:id`): for a decision
 * made in another tab, and for a long action (learning from replies) that
 * finishes after its run's stream has closed. `null`: not readable now.
 */
export async function readAction(
  threadId: string,
  messageId: string,
  actionId: string,
): Promise<ActionBlock | null> {
  try {
    const detail = await browserApi.get({
      endpoint: assistantEndpoints.thread(threadId),
      payload: threadDetailSchema,
    });
    const message = detail.messages.find((m) => m.id === messageId);
    return message?.actions.find((a) => a.actionId === actionId) ?? null;
  } catch (cause) {
    logger.warn('home.action_read_failed', { cause });
    return null;
  }
}
