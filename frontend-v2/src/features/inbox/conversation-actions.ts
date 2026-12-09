'use server';

import { revalidatePath } from 'next/cache';

import { isApiError } from '@/api/client/api-error';
import { serverApi } from '@/api/client/server-api';
import { senderRuleOf, type SenderRule } from '@/api/contracts/relevance-mark';
import { inboxEndpoints } from '@/api/endpoints/registry';
import { logger } from '@/observability/logger';
import { z } from 'zod';
import { signInIfSignedOut } from '@/api/client/signed-out';

/**
 * The three routes answer `{ data: conversation }` and nothing here reads it:
 * the screen re-renders from `revalidatePath`, which re-reads the list and
 * the stream, so a shape parsed here would be a second, unused contract for
 * the same object.
 *
 * `z.unknown()` rather than a real schema is a deliberate, greppable
 * admission of that - **and it is only safe because no value is taken from
 * it.** The moment something reads a field, it needs a contract.
 */
const unchecked = z.unknown();

/**
 * Screen 02's three verbs.
 *
 * ════════════════════════════════════════════════════════════════════════════
 * ⚠ CLAIM AND TRANSFER CAN SEND A MESSAGE TO THE CUSTOMER
 * ════════════════════════════════════════════════════════════════════════════
 * `claim()` and `reassign()` both end in `sendAutoGreeting(...)`, which - if
 * the tenant has an `autoGreeting` setting - enqueues a real outbound message
 * on the customer's channel. On claim **and on reclaim**: its own comment
 * says *"send on both claim and reclaim"*, so pressing twice greets twice.
 *
 * So no test and no capture presses any of these. `Verbs.test.tsx` mocks this
 * module to throw.
 *
 * ── AND THERE IS NO "PUT BACK IN THE QUEUE" ──
 * `POST /:id/release` exists. Omer ruled it out: a human who has taken a
 * conversation hands it to the AI or to a named colleague, never drops it.
 * The platform agrees by accident - `release()` clears the assignment and
 * leaves `isHandedOver` set, so the conversation has no human and the AI is
 * still latched off it. Nobody drives it and no screen says so.
 */

/** A relevance mark: a verb's result, and on success what it did to the sender (`null`: not said). */
export type RelevanceResult =
  | Exclude<VerbResult, { readonly ok: true }>
  | { readonly ok: true; readonly senderRule: SenderRule | null };

export type VerbResult =
  | { readonly ok: true }
  /** 409 on claim - a colleague holds it. */
  | { readonly ok: false; readonly reason: 'already_claimed' }
  /** 409 on return-to-ai - no AI employee is bound to this conversation. */
  | { readonly ok: false; readonly reason: 'no_ai_employee' }
  /** 403 on transfer - not yours, and you are not an admin. */
  | { readonly ok: false; readonly reason: 'not_yours' }
  /** 404 - the conversation, or the colleague, is not there. */
  | { readonly ok: false; readonly reason: 'not_found' }
  /** 403 from delete: the viewer is not an admin. The menu hides it for them. */
  | { readonly ok: false; readonly reason: 'not_allowed' }
  | { readonly ok: false; readonly reason: 'failed' };

function refresh() {
  revalidatePath('/[locale]/(app)/inbox', 'page');
}

/**
 * Take control of a conversation the AI is handling.
 *
 * Sets `isHandedOver`, writes an `agent_claimed` divider, and greets the
 * customer if the workspace has a greeting configured.
 */
export async function claimConversation(conversationId: string): Promise<VerbResult> {
  try {
    await serverApi().post({
      endpoint: inboxEndpoints.claim(conversationId),
      body: {},
      payload: unchecked,
      raw: true,
    });
    refresh();
    return { ok: true };
  } catch (cause) {
    await signInIfSignedOut(cause);
    if (isApiError(cause)) {
      /*
       * "Conversation already assigned" - somebody else got there. Not a
       * fault and not a retry: the repair is to ask them, and the screen says
       * so rather than offering the button again.
       */
      if (cause.status === 409) return { ok: false, reason: 'already_claimed' };
      if (cause.status === 404) return { ok: false, reason: 'not_found' };
    }
    logger.warn('inbox.claim_failed', { cause });
    return { ok: false, reason: 'failed' };
  }
}

/**
 * Stop the AI on a conversation, assigning nobody. `returnToAi` undoes it.
 */
export async function stopAi(conversationId: string): Promise<VerbResult> {
  try {
    await serverApi().post({
      endpoint: inboxEndpoints.stopAi(conversationId),
      body: {},
      payload: unchecked,
      raw: true,
    });
    refresh();
    return { ok: true };
  } catch (cause) {
    await signInIfSignedOut(cause);
    if (isApiError(cause) && cause.status === 404) return { ok: false, reason: 'not_found' };
    logger.warn('inbox.stop_ai_failed', { cause });
    return { ok: false, reason: 'failed' };
  }
}

/**
 * Hand it back to the AI employee.
 *
 * The only call that clears `isHandedOver`, so it is the only way a
 * conversation a human took ever goes back to being answered automatically.
 */
export async function returnToAi(conversationId: string): Promise<VerbResult> {
  try {
    await serverApi().post({
      endpoint: inboxEndpoints.returnToAi(conversationId),
      body: {},
      payload: unchecked,
      raw: true,
    });
    refresh();
    return { ok: true };
  } catch (cause) {
    await signInIfSignedOut(cause);
    if (isApiError(cause)) {
      /*
       * ★ THE 409 HERE MEANS SOMETHING ELSE ENTIRELY.
       * `returnToAi` refuses when `assignedAiAgentId` is null: there is no AI
       * employee on this conversation to hand back to. Same status as
       * claim's, opposite meaning, so they never share a sentence.
       */
      if (cause.status === 409) return { ok: false, reason: 'no_ai_employee' };
      if (cause.status === 404) return { ok: false, reason: 'not_found' };
    }
    logger.warn('inbox.return_to_ai_failed', { cause });
    return { ok: false, reason: 'failed' };
  }
}

/**
 * Transfer to a named colleague.
 *
 * `agentId` only. The route also takes `departmentId`, and this product does
 * not send it: Omer ruled transfers go to a person. Sending both is not
 * possible here by construction rather than by care - the route branches on
 * `departmentId` FIRST, so a body carrying both would silently transfer to
 * the department and ignore the person named on screen.
 */
export async function transferConversation(
  conversationId: string,
  agentId: string,
): Promise<VerbResult> {
  if (!agentId.trim()) return { ok: false, reason: 'failed' };
  try {
    await serverApi().post({
      endpoint: inboxEndpoints.reassign(conversationId),
      body: { agentId },
      payload: unchecked,
      raw: true,
    });
    refresh();
    return { ok: true };
  } catch (cause) {
    await signInIfSignedOut(cause);
    if (isApiError(cause)) {
      // "You can only transfer conversations assigned to you." A permission
      // with a precondition, not a fault: taking it first makes it possible.
      if (cause.kind === 'authorization') return { ok: false, reason: 'not_yours' };
      // The route 404s for a conversation OR an agent it cannot find. One
      // sentence for both, because the screen cannot tell them apart and
      // guessing which would be worse than naming neither.
      if (cause.status === 404) return { ok: false, reason: 'not_found' };
    }
    logger.warn('inbox.transfer_failed', { cause });
    return { ok: false, reason: 'failed' };
  }
}

/**
 * Put a conversation back in the queue - the design's *"requeue"*.
 *
 * ════════════════════════════════════════════════════════════════════════════
 * ★★ ONE OF FIVE THE PLATFORM CAN DO, OUT OF THE SEVEN THE DESIGN NAMES
 * ════════════════════════════════════════════════════════════════════════════
 * 02: *"Right-click gives assign, pause AI, requeue, unread, resolve, archive,
 * delete."* Measured against the platform's own OpenAPI:
 *
 *     assign (to me)    /claim        ✓ already here
 *     assign (someone)  /reassign     ✓ already here
 *     pause the AI      /claim        ✓ taking over IS the pause
 *     requeue           /release      ← this
 *     resolve           /close        ← below
 *     mark unread       NO ENDPOINT ANYWHERE   (since: /unread, below)
 *     archive           NO ENDPOINT ANYWHERE   (since: /archive, not drawn)
 *     delete            NO ENDPOINT ANYWHERE   (since: DELETE, below)
 *
 * ⚠ The table is as measured then. Unread, archive and delete have routes
 *   now; archive is still not drawn (Omer did not ask for it).
 */
export async function releaseConversation(conversationId: string): Promise<VerbResult> {
  try {
    await serverApi().post({
      endpoint: inboxEndpoints.release(conversationId),
      body: {},
      payload: unchecked,
      raw: true,
    });
    refresh();
    return { ok: true };
  } catch (cause) {
    await signInIfSignedOut(cause);
    if (isApiError(cause)) {
      /*
       * ⚠ 409 IS NOT GIVEN THE SAME MEANING AS claim's OR returnToAi's.
       *   Those two have documented conflicts - already claimed, no AI
       *   employee. This route's conflict condition is not described in the
       *   schema, so it reports the generic failure rather than inventing a
       *   sentence about a state nobody has observed.
       */
      if (cause.status === 404) return { ok: false, reason: 'not_found' };
    }
    logger.warn('inbox.release_failed', { cause });
    return { ok: false, reason: 'failed' };
  }
}

/** Mark a conversation resolved - the design's *"resolve"*. */
export async function closeConversation(conversationId: string): Promise<VerbResult> {
  try {
    await serverApi().post({
      endpoint: inboxEndpoints.close(conversationId),
      body: {},
      payload: unchecked,
      raw: true,
    });
    refresh();
    return { ok: true };
  } catch (cause) {
    await signInIfSignedOut(cause);
    if (isApiError(cause)) {
      if (cause.status === 404) return { ok: false, reason: 'not_found' };
    }
    logger.warn('inbox.close_failed', { cause });
    return { ok: false, reason: 'failed' };
  }
}

/** What became of the survey a close was asked to send (Backend, night item 3b). */
export type SurveyOutcome = 'queued' | 'window_closed' | 'not_configured' | 'no_channel';

export type SurveyCloseResult =
  { readonly ok: true; readonly survey: SurveyOutcome } | Extract<VerbResult, { ok: false }>;

const surveyCloseSchema = z.object({
  data: z
    .object({
      surveySent: z.boolean().catch(false),
      surveySkipped: z
        .enum(['window_closed', 'not_configured', 'no_channel'])
        .optional()
        .catch(undefined),
    })
    .catch({ surveySent: false, surveySkipped: undefined }),
});

/**
 * Resolve, and send the owner's satisfaction survey. The close happens either
 * way; the survey only inside the reply window and only if it has words.
 *
 * ⚠⚠ THIS SENDS A REAL MESSAGE TO A REAL CUSTOMER. Only a person's press on
 *    "Close and send a survey" calls it; tests mock this module.
 */
export async function closeConversationWithSurvey(
  conversationId: string,
): Promise<SurveyCloseResult> {
  try {
    const answer = await serverApi().post({
      endpoint: inboxEndpoints.close(conversationId),
      body: { sendSurvey: true },
      payload: surveyCloseSchema,
      raw: true,
    });
    refresh();
    const { surveySent, surveySkipped } = answer.data;
    /*
     * ★ Not sent and no reason given is not "queued": the screen says only
     *   what the route said. An unknown skip reads as "no survey text".
     */
    return {
      ok: true,
      // A reason we do not know (or none) is "no survey text", never "queued".
      survey: surveySent
        ? 'queued'
        : surveySkipped === 'window_closed' || surveySkipped === 'no_channel'
          ? surveySkipped
          : 'not_configured',
    };
  } catch (cause) {
    await signInIfSignedOut(cause);
    if (isApiError(cause) && cause.status === 404) return { ok: false, reason: 'not_found' };
    logger.warn('inbox.close_survey_failed', { cause });
    return { ok: false, reason: 'failed' };
  }
}

/**
 * Does this workspace offer a survey on a manual close? `false` when unread:
 * an option that might send nothing is worse than a missing one.
 */
export async function readCloseSurvey(): Promise<boolean> {
  try {
    const answer = await serverApi().get({
      endpoint: inboxEndpoints.closeSurvey(),
      payload: z.object({ enabled: z.boolean().catch(false) }),
    });
    return answer.enabled;
  } catch (cause) {
    await signInIfSignedOut(cause);
    logger.debug?.('inbox.close_survey_unread', { cause });
    return false;
  }
}

/**
 * Delete a conversation and its messages - the queue menu's last item.
 *
 * ⚠⚠ IRREVERSIBLE. The menu asks first, every time, and names how many.
 *
 * `force` for anything not CLOSED: the route refuses an active conversation
 * without it, and Omer ruled that deleting an active one forces.
 */
export async function deleteConversation(
  conversationId: string,
  force: boolean,
): Promise<VerbResult> {
  try {
    await serverApi().delete({
      endpoint: inboxEndpoints.remove(conversationId),
      query: force ? { force: 'true' } : undefined,
      payload: unchecked,
      raw: true,
    });
    refresh();
    return { ok: true };
  } catch (cause) {
    await signInIfSignedOut(cause);
    if (isApiError(cause)) {
      /*
       * Gone already - somebody deleted it a moment before (Backend,
       * 2026-11-22: "treat 404 as already gone and drop the row"). What the
       * person asked for is true, and the list reads again without it.
       */
      if (cause.status === 404) {
        refresh();
        return { ok: true };
      }
      if (cause.status === 403) return { ok: false, reason: 'not_allowed' };
    }
    logger.warn('inbox.delete_failed', { cause });
    return { ok: false, reason: 'failed' };
  }
}

/**
 * Mark a conversation unread - FOR THE PERSON PRESSING IT, nobody else.
 *
 * `POST /:id/unread` sets this viewer's `markedUnread`; `lastReadAt` is left
 * alone, deliberately (the route's own comment: a conversation you have read
 * can still be marked unread, which is the point of the action).
 */
export async function markConversationUnread(conversationId: string): Promise<VerbResult> {
  try {
    await serverApi().post({
      endpoint: inboxEndpoints.unread(conversationId),
      body: {},
      payload: unchecked,
      raw: true,
    });
    refresh();
    return { ok: true };
  } catch (cause) {
    await signInIfSignedOut(cause);
    if (isApiError(cause) && cause.status === 404) return { ok: false, reason: 'not_found' };
    logger.warn('inbox.mark_unread_failed', { cause });
    return { ok: false, reason: 'failed' };
  }
}

/** The menu's "Mark as read": `DELETE /:id/unread`, as opening it would. */
export async function markConversationRead(conversationId: string): Promise<VerbResult> {
  try {
    await sendRead(conversationId);
    refresh();
    return { ok: true };
  } catch (cause) {
    await signInIfSignedOut(cause);
    if (isApiError(cause) && cause.status === 404) return { ok: false, reason: 'not_found' };
    logger.warn('inbox.mark_read_failed', { cause });
    return { ok: false, reason: 'failed' };
  }
}

/**
 * Opening a conversation reads it - `DELETE /:id/unread` clears the manual
 * mark and moves this person's `lastReadAt` to now. Called once per open by
 * `MarkReadOnOpen`.
 *
 * ★★ SILENT. A failure is logged and nothing else: the person is reading the
 *   conversation, and a read marker that did not land is no reason to stop
 *   them or show them a sentence. Never throws. The one exception is the
 *   rule every action here keeps: a signed-out session goes to sign-in.
 *
 * `refresh` only when the row was drawn unread: re-rendering the whole inbox
 * to remove a dot nobody drew would double the cost of every open.
 */
export async function markReadOnOpen(conversationId: string, refreshList: boolean): Promise<void> {
  try {
    await sendRead(conversationId);
    if (refreshList) refresh();
  } catch (cause) {
    await signInIfSignedOut(cause);
    logger.warn('inbox.mark_read_on_open_failed', { cause });
  }
}

async function sendRead(conversationId: string): Promise<void> {
  await serverApi().delete({
    endpoint: inboxEndpoints.unread(conversationId),
    payload: unchecked,
    raw: true,
  });
}

/**
 * ★ A PERSON'S WORD ON WHAT A CONVERSATION IS (`relevance.ts`): "This is a
 * business enquiry" (`business`) or "Mark as not relevant" (`personal`).
 * Nothing reaches the customer; the conversation only changes views.
 *
 * ⚠ The category is checked here: a server action's argument is whatever
 *   the browser sent, and the route takes only these two.
 */
export async function setConversationRelevance(
  conversationId: string,
  category: string,
): Promise<RelevanceResult> {
  if (category !== 'business' && category !== 'personal') return { ok: false, reason: 'failed' };
  try {
    const answer = await serverApi().put({
      endpoint: inboxEndpoints.relevance(conversationId),
      body: { category },
      payload: unchecked,
      raw: true,
    });
    refresh();
    // What it did to the sender, when the response says (contracts/relevance-mark).
    return { ok: true, senderRule: senderRuleOf(answer) };
  } catch (cause) {
    await signInIfSignedOut(cause);
    if (isApiError(cause)) {
      if (cause.status === 404) return { ok: false, reason: 'not_found' };
      if (cause.status === 403) return { ok: false, reason: 'not_allowed' };
    }
    logger.warn('inbox.relevance_failed', { cause });
    return { ok: false, reason: 'failed' };
  }
}
