'use server';

import { isApiError } from '@/api/client/api-error';
import { serverApi } from '@/api/client/server-api';
import { signInIfSignedOut } from '@/api/client/signed-out';
import {
  OUTBOUND_BODY_MAX,
  outboundStartSchema,
  reachOptionSchema,
  type ReachOption,
} from '@/api/contracts/outbound';
import { inboxEndpoints } from '@/api/endpoints/registry';
import { logger } from '@/observability/logger';

import { windowRefusalOf, type WindowRefusal } from './reply-window';

/**
 * Replying from IMPORTED WhatsApp history (night item 2, Omer 2026-12-09): the composer shows as
 * usual, and a send goes out through the customer's LIVE conversation on the number the history
 * was imported from - opened, or reused - and the screen then opens that one. Keyed by the
 * imported conversation: an import made no contact for most of them (250 of 6,845 on prod).
 *
 * ════════════════════════════════════════════════════════════════════════════
 * ⚠⚠ `replyFromImported` SENDS A REAL MESSAGE TO A REAL PERSON
 * ════════════════════════════════════════════════════════════════════════════
 * Only a person's press calls it; every test mocks this module, and walks answer it locally.
 */

export type ImportedReach =
  | { readonly ok: true; readonly option: ReachOption }
  | { readonly ok: false; readonly reason: 'number_gone' | 'forbidden' | 'failed' };

export async function readImportedReach(conversationId: string): Promise<ImportedReach> {
  try {
    const read = await serverApi().get({
      endpoint: inboxEndpoints.importedReach(conversationId),
      payload: reachOptionSchema,
    });
    return { ok: true, option: read };
  } catch (cause) {
    await signInIfSignedOut(cause);
    logger.warn('inbox.imported_reach_failed', {
      status: isApiError(cause) ? cause.status : undefined,
      code: isApiError(cause) ? cause.code : undefined,
    });
    if (isApiError(cause) && cause.code === 'CHANNEL_ACCOUNT_GONE') {
      return { ok: false, reason: 'number_gone' };
    }
    if (isApiError(cause) && cause.status === 403) return { ok: false, reason: 'forbidden' };
    return { ok: false, reason: 'failed' };
  }
}

export type ImportedDraft =
  | { readonly kind: 'text'; readonly body: string; readonly requestId: string }
  | {
      readonly kind: 'template';
      readonly templateId: string;
      readonly variables: Readonly<Record<string, string>>;
      readonly requestId: string;
    };

export type ImportedRefusal =
  | WindowRefusal
  | 'text_required'
  | 'text_too_long'
  | 'blank'
  | 'opted_out'
  | 'not_connected'
  | 'number_gone'
  | 'template_not_usable'
  | 'in_progress'
  | 'forbidden'
  | 'failed';

export type ImportedReply =
  | { readonly ok: true; readonly conversationId: string }
  | { readonly ok: false; readonly reason: ImportedRefusal };

export async function replyFromImported(
  conversationId: string,
  draft: ImportedDraft,
): Promise<ImportedReply> {
  let body: Record<string, unknown>;
  if (draft.kind === 'text') {
    const text = draft.body.trim();
    if (!text) return { ok: false, reason: 'text_required' };
    if (text.length > OUTBOUND_BODY_MAX) return { ok: false, reason: 'text_too_long' };
    body = { messageType: 'text', body: text };
  } else {
    const variables = Object.fromEntries(
      Object.entries(draft.variables).map(([key, value]) => [key, value.trim()]),
    );
    // A blank variable would go out as the template's sample, or "-".
    if (Object.values(variables).some((value) => value === '')) {
      return { ok: false, reason: 'blank' };
    }
    body = { messageType: 'template', templateId: draft.templateId, variables };
  }
  try {
    const sent = await serverApi().post({
      endpoint: inboxEndpoints.importedReply(conversationId),
      payload: outboundStartSchema,
      // The number and the customer are the imported row's: the route takes neither.
      body: { ...body, requestId: draft.requestId },
      raw: true,
    });
    return { ok: true, conversationId: sent.data.conversation.id };
  } catch (cause) {
    await signInIfSignedOut(cause);
    logger.warn('inbox.imported_reply_failed', {
      status: isApiError(cause) ? cause.status : undefined,
      code: isApiError(cause) ? cause.code : undefined,
    });
    return { ok: false, reason: refusalOf(cause) };
  }
}

function refusalOf(cause: unknown): ImportedRefusal {
  if (!isApiError(cause)) return 'failed';
  const window = windowRefusalOf(cause);
  if (window !== null) return window;
  if (cause.status === 403) return 'forbidden';
  switch ((cause.code ?? '').toUpperCase()) {
    case 'OPTED_OUT':
      return 'opted_out';
    case 'CHANNEL_NOT_CONNECTED':
    case 'NO_CONNECTED_ACCOUNT':
      return 'not_connected';
    case 'CHANNEL_ACCOUNT_GONE':
      return 'number_gone';
    case 'TEMPLATE_NOT_USABLE':
      return 'template_not_usable';
    case 'REQUEST_IN_PROGRESS':
      return 'in_progress';
    // NOT_IMPORTED, CONVERSATION_NOT_FOUND: not from this screen; said as a failure.
    default:
      return 'failed';
  }
}
