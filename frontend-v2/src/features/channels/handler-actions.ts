'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';

import { isApiError } from '@/api/client/api-error';
import { serverApi } from '@/api/client/server-api';
import { signInIfSignedOut } from '@/api/client/signed-out';
import { channelEndpoints } from '@/api/endpoints/registry';
import { logger } from '@/observability/logger';

export type HandlerProblem = 'inactive_user' | 'unreadable' | 'forbidden' | 'failed';
export type HandlerResult =
  { readonly ok: true } | { readonly ok: false; readonly reason: HandlerProblem };

/** What the picker writes: the whole team, or one person by id. */
export type HandlerChoice =
  { readonly kind: 'team' } | { readonly kind: 'user'; readonly userId: string };

/**
 * Who handles a channel account (Omer, 29.11; Backend's item 7):
 * `PATCH /api/channels/accounts/:id/handler { handler }`, ADMIN only.
 *
 * Refusals: 403 not an admin; 422 `handler_invalid` with `inactive_user` (gone,
 * inactive, or not of this workspace) or `unreadable`. Anything else is "not
 * saved".
 */
export async function setChannelHandler(
  id: string,
  handler: HandlerChoice,
): Promise<HandlerResult> {
  const valid =
    id.length > 0 &&
    (handler.kind === 'team' || (handler.kind === 'user' && handler.userId.length > 0));
  if (!valid) return { ok: false, reason: 'unreadable' };
  try {
    await serverApi().patch({
      endpoint: channelEndpoints.handler(id),
      payload: z.unknown(),
      raw: true,
      body: {
        handler:
          handler.kind === 'team' ? { kind: 'team' } : { kind: 'user', userId: handler.userId },
      },
    });
    revalidatePath('/[locale]/settings/channels', 'page');
    return { ok: true };
  } catch (cause) {
    await signInIfSignedOut(cause);
    const status = isApiError(cause) ? cause.status : undefined;
    const code = isApiError(cause) ? cause.code : undefined;
    const reason = isApiError(cause) ? cause.reason : undefined;
    logger.warn('channels.handler_failed', { status, code, reason });
    if (status === 403) return { ok: false, reason: 'forbidden' };
    if (status === 422 && code === 'handler_invalid') {
      return { ok: false, reason: reason === 'inactive_user' ? 'inactive_user' : 'unreadable' };
    }
    return { ok: false, reason: 'failed' };
  }
}
