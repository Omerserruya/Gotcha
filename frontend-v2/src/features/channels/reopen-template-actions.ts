'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';

import { isApiError } from '@/api/client/api-error';
import { serverApi } from '@/api/client/server-api';
import { signInIfSignedOut } from '@/api/client/signed-out';
import { channelEndpoints } from '@/api/endpoints/registry';
import { logger } from '@/observability/logger';

/**
 * I4 (Omer, 01.12; Backend): choose the template that reopens a conversation
 * on a WhatsApp number. `null` is GOTCHA's own. The route checks the choice is
 * this number's, approved, and UTILITY or MARKETING: a refusal is `refused`.
 */
export type ReopenResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'refused' | 'forbidden' | 'failed' };

export async function setReopenTemplate(
  channelAccountId: string,
  templateId: string | null,
): Promise<ReopenResult> {
  if (channelAccountId.length === 0 || templateId === '') return { ok: false, reason: 'failed' };
  try {
    await serverApi().patch({
      endpoint: channelEndpoints.reopenTemplate(channelAccountId),
      payload: z.unknown(),
      raw: true,
      body: { templateId },
    });
    revalidatePath('/[locale]/settings/channels', 'page');
    return { ok: true };
  } catch (cause) {
    await signInIfSignedOut(cause);
    const status = isApiError(cause) ? cause.status : undefined;
    logger.warn('channels.reopen_template_failed', { status });
    if (status === 403) return { ok: false, reason: 'forbidden' };
    if (status === 400 || status === 422) return { ok: false, reason: 'refused' };
    return { ok: false, reason: 'failed' };
  }
}
