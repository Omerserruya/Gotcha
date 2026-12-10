'use server';

import { revalidatePath } from 'next/cache';

import { isApiError } from '@/api/client/api-error';
import { serverApi } from '@/api/client/server-api';
import { signInIfSignedOut } from '@/api/client/signed-out';
import {
  CANNED_BODY_MAX,
  CANNED_TITLE_MAX,
  cannedReplyDeleteSchema,
  cannedReplyListSchema,
  cannedReplyWriteSchema,
  type CannedReplyList,
} from '@/api/contracts/canned-replies';
import { cannedReplyEndpoints } from '@/api/endpoints/registry';
import { logger } from '@/observability/logger';

/**
 * Canned replies: the list (composer and Knowledge) and the manager's writes.
 *
 * A reply is never sent from here. Choosing one only puts its text in the
 * composer, where Send is still a person's press.
 */

export type CannedListResult =
  { readonly ok: true; readonly list: CannedReplyList } | { readonly ok: false };

export async function listCannedReplies(): Promise<CannedListResult> {
  try {
    const list = await serverApi().get({
      endpoint: cannedReplyEndpoints.list(),
      payload: cannedReplyListSchema,
    });
    return { ok: true, list };
  } catch (cause) {
    await signInIfSignedOut(cause);
    logger.warn('canned_replies.list_failed', {
      status: isApiError(cause) ? cause.status : undefined,
    });
    return { ok: false };
  }
}

export type CannedWriteRefusal =
  'title_required' | 'body_required' | 'too_long' | 'duplicate' | 'forbidden' | 'failed';

export type CannedWriteResult =
  { readonly ok: true } | { readonly ok: false; readonly reason: CannedWriteRefusal };

/** Checked here so a 422 is never the interface. */
function validate(title: string, body: string): CannedWriteRefusal | null {
  if (!title.trim()) return 'title_required';
  if (!body.trim()) return 'body_required';
  if (title.trim().length > CANNED_TITLE_MAX || body.trim().length > CANNED_BODY_MAX) {
    return 'too_long';
  }
  return null;
}

function refusalOf(cause: unknown): CannedWriteRefusal {
  if (!isApiError(cause)) return 'failed';
  if (cause.kind === 'authorization') return 'forbidden';
  if (cause.kind === 'conflict') return 'duplicate';
  if (cause.kind === 'validation') {
    // Backend 8a12f5042: TITLE_REQUIRED, BODY_REQUIRED, TITLE_TOO_LONG, BODY_TOO_LONG.
    const code = (cause.code ?? '').toUpperCase();
    if (code === 'TITLE_REQUIRED') return 'title_required';
    if (code === 'BODY_REQUIRED') return 'body_required';
    if (code.endsWith('_TOO_LONG')) return 'too_long';
    return 'failed';
  }
  return 'failed';
}

const KNOWLEDGE_PAGE = '/[locale]/(app)/studio/knowledge';

export async function createCannedReply(title: string, body: string): Promise<CannedWriteResult> {
  const invalid = validate(title, body);
  if (invalid) return { ok: false, reason: invalid };
  try {
    await serverApi().post({
      endpoint: cannedReplyEndpoints.list(),
      body: { title: title.trim(), body: body.trim() },
      payload: cannedReplyWriteSchema,
    });
    revalidatePath(KNOWLEDGE_PAGE, 'page');
    return { ok: true };
  } catch (cause) {
    await signInIfSignedOut(cause);
    logger.warn('canned_replies.create_failed', {
      status: isApiError(cause) ? cause.status : undefined,
    });
    return { ok: false, reason: refusalOf(cause) };
  }
}

export async function updateCannedReply(
  id: string,
  title: string,
  body: string,
): Promise<CannedWriteResult> {
  const invalid = validate(title, body);
  if (invalid) return { ok: false, reason: invalid };
  try {
    await serverApi().patch({
      endpoint: cannedReplyEndpoints.item(id),
      body: { title: title.trim(), body: body.trim() },
      payload: cannedReplyWriteSchema,
    });
    revalidatePath(KNOWLEDGE_PAGE, 'page');
    return { ok: true };
  } catch (cause) {
    await signInIfSignedOut(cause);
    logger.warn('canned_replies.update_failed', {
      status: isApiError(cause) ? cause.status : undefined,
    });
    return { ok: false, reason: refusalOf(cause) };
  }
}

export type CannedDeleteResult =
  { readonly ok: true } | { readonly ok: false; readonly reason: 'forbidden' | 'failed' };

export async function deleteCannedReply(id: string): Promise<CannedDeleteResult> {
  try {
    await serverApi().delete({
      endpoint: cannedReplyEndpoints.item(id),
      payload: cannedReplyDeleteSchema,
    });
    revalidatePath(KNOWLEDGE_PAGE, 'page');
    return { ok: true };
  } catch (cause) {
    await signInIfSignedOut(cause);
    logger.warn('canned_replies.delete_failed', {
      status: isApiError(cause) ? cause.status : undefined,
    });
    /* Already gone is what was asked for. */
    if (isApiError(cause) && cause.kind === 'not_found') return { ok: true };
    return {
      ok: false,
      reason: isApiError(cause) && cause.kind === 'authorization' ? 'forbidden' : 'failed',
    };
  }
}
