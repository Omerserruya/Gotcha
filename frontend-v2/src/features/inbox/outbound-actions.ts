'use server';

import { isApiError } from '@/api/client/api-error';
import { serverApi } from '@/api/client/server-api';
import { signInIfSignedOut } from '@/api/client/signed-out';
import {
  OUTBOUND_BODY_MAX,
  OUTBOUND_SUBJECT_MAX,
  outboundStartSchema,
  personSearchSchema,
  reachSchema,
  SEARCH_MIN,
  type PersonHit,
  type ReachOption,
} from '@/api/contracts/outbound';
import { customerEndpoints } from '@/api/endpoints/registry';
import { logger } from '@/observability/logger';

import { windowRefusalOf } from './reply-window';

/**
 * Writing to one customer from the inbox (Backend 8a8adeefc).
 *
 * ════════════════════════════════════════════════════════════════════════════
 * ⚠⚠ `startConversation` SENDS A REAL MESSAGE TO A REAL PERSON
 * ════════════════════════════════════════════════════════════════════════════
 * WhatsApp, email, Instagram or Messenger, from the business's own account. Only a person's press
 * calls it; every test mocks this module, and walks answer it from a local mock.
 */

export type SearchResult =
  | { readonly ok: true; readonly people: readonly PersonHit[]; readonly more: boolean }
  | { readonly ok: false };

export async function searchCustomers(q: string): Promise<SearchResult> {
  const query = q.trim();
  if (query.length < SEARCH_MIN) return { ok: true, people: [], more: false };
  try {
    const read = await serverApi().get({
      endpoint: customerEndpoints.search(),
      payload: personSearchSchema,
      query: { q: query.slice(0, 100), limit: '20' },
      raw: true,
    });
    return { ok: true, people: read.data, more: read.nextCursor !== null };
  } catch (cause) {
    await signInIfSignedOut(cause);
    logger.warn('inbox.outbound_search_failed', {
      status: isApiError(cause) ? cause.status : undefined,
    });
    return { ok: false };
  }
}

export type ReachResult =
  | { readonly ok: true; readonly options: readonly ReachOption[] }
  | { readonly ok: false; readonly reason: 'forbidden' | 'not_found' | 'failed' };

export async function readReach(contactId: string): Promise<ReachResult> {
  try {
    const options = await serverApi().get({
      endpoint: customerEndpoints.reach(contactId),
      payload: reachSchema,
    });
    return { ok: true, options };
  } catch (cause) {
    await signInIfSignedOut(cause);
    logger.warn('inbox.outbound_reach_failed', {
      status: isApiError(cause) ? cause.status : undefined,
    });
    if (isApiError(cause) && cause.status === 403) return { ok: false, reason: 'forbidden' };
    if (isApiError(cause) && cause.status === 404) return { ok: false, reason: 'not_found' };
    return { ok: false, reason: 'failed' };
  }
}

/** What the person wrote and where: one draft, without the id that makes its send happen once. */
export type Draft = {
  readonly contactId: string;
  readonly channelAccountId: string;
} & (
  | { readonly kind: 'text'; readonly body: string; readonly subject: string | null }
  | {
      readonly kind: 'template';
      readonly templateId: string;
      readonly variables: Readonly<Record<string, string>>;
    }
);

/** The same id for every press of the same draft: the route sends it once. */
export type StartDraft = Draft & { readonly requestId: string };

export type StartRefusal =
  | 'text_required'
  | 'text_too_long'
  | 'subject_required'
  | 'subject_too_long'
  | 'blank'
  /** The window moved while the sheet was open: re-read where they can be reached. */
  | 'template_required'
  | 'window_closed'
  | 'human_agent_closed'
  | 'opted_out'
  | 'browser_only'
  | 'not_connected'
  | 'template_not_usable'
  | 'in_progress'
  | 'not_found'
  | 'forbidden'
  | 'failed';

export type StartResult =
  | { readonly ok: true; readonly conversationId: string }
  | { readonly ok: false; readonly reason: StartRefusal };

/** The route's code, in either case, to what the sheet says. */
function refusalOf(cause: unknown): StartRefusal {
  if (!isApiError(cause)) return 'failed';
  const window = windowRefusalOf(cause);
  if (window !== null) return window;
  if (cause.status === 403) return 'forbidden';
  switch ((cause.code ?? '').toUpperCase()) {
    case 'TEXT_REQUIRED':
      return 'text_required';
    case 'TEXT_TOO_LONG':
      return 'text_too_long';
    case 'SUBJECT_REQUIRED':
      return 'subject_required';
    case 'SUBJECT_TOO_LONG':
      return 'subject_too_long';
    case 'OPTED_OUT':
      return 'opted_out';
    case 'BROWSER_ONLY':
      return 'browser_only';
    case 'CHANNEL_NOT_CONNECTED':
    case 'CHANNEL_ACCOUNT_NOT_FOUND':
    case 'CHANNEL_MISMATCH':
      return 'not_connected';
    case 'TEMPLATE_NOT_USABLE':
    case 'TEMPLATES_WHATSAPP_ONLY':
      return 'template_not_usable';
    case 'REQUEST_IN_PROGRESS':
      return 'in_progress';
    case 'CONTACT_NOT_FOUND':
      return 'not_found';
    default:
      return 'failed';
  }
}

export async function startConversation(draft: StartDraft): Promise<StartResult> {
  let body: Record<string, unknown>;
  if (draft.kind === 'text') {
    const text = draft.body.trim();
    const subject = draft.subject?.trim() ?? '';
    if (!text) return { ok: false, reason: 'text_required' };
    if (text.length > OUTBOUND_BODY_MAX) return { ok: false, reason: 'text_too_long' };
    if (subject.length > OUTBOUND_SUBJECT_MAX) return { ok: false, reason: 'subject_too_long' };
    body = { messageType: 'text', body: text, ...(subject ? { subject } : {}) };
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
      endpoint: customerEndpoints.initiate(),
      payload: outboundStartSchema,
      body: {
        contactId: draft.contactId,
        channelAccountId: draft.channelAccountId,
        requestId: draft.requestId,
        ...body,
      },
      raw: true,
    });
    return { ok: true, conversationId: sent.data.conversation.id };
  } catch (cause) {
    await signInIfSignedOut(cause);
    logger.warn('inbox.outbound_start_failed', {
      status: isApiError(cause) ? cause.status : undefined,
      code: isApiError(cause) ? cause.code : undefined,
    });
    return { ok: false, reason: refusalOf(cause) };
  }
}
