'use server';

import { revalidatePath } from 'next/cache';

import { isApiError } from '@/api/client/api-error';
import { serverApi } from '@/api/client/server-api';
import { signInIfSignedOut } from '@/api/client/signed-out';
import {
  channelHandoverSchema,
  HANDOVER_MODES,
  MAX_CHANNEL_HANDOVER_MESSAGE,
  type ChannelHandover,
  type HandoverMode,
} from '@/api/contracts/channels';
import { channelEndpoints } from '@/api/endpoints/registry';
import { logger } from '@/observability/logger';

export type HandoverProblem =
  | 'mode_invalid'
  | 'message_empty'
  | 'message_too_long'
  | 'whatsapp_unavailable'
  | 'mode_unavailable'
  | 'forbidden'
  | 'failed';
export type HandoverResult =
  | { readonly ok: true; readonly handover: ChannelHandover | null }
  | { readonly ok: false; readonly reason: HandoverProblem };

const REASONS = new Set<HandoverProblem>([
  'mode_invalid',
  'message_empty',
  'message_too_long',
  'whatsapp_unavailable',
  'mode_unavailable',
]);

/**
 * What happens at a hand-over on one account (Omer, 30.11; Backend's final
 * contract): `PATCH /api/channels/accounts/:id/handover { mode, message? }`,
 * ADMIN only. `message` is sent only with mode "message"; the other modes
 * leave the saved text alone (the server keeps it for choosing "message"
 * again).
 *
 * Refusals: 403 not an admin; 422 `handover_invalid` with its reason; anything
 * else (404 included) is "not saved". The text is checked here first with the
 * server's own rule (trimmed, at most 500), so a refusal is never a round trip.
 */
export async function setChannelHandover(
  id: string,
  mode: HandoverMode,
  message?: string,
): Promise<HandoverResult> {
  if (id.length === 0 || !(HANDOVER_MODES as readonly string[]).includes(mode)) {
    return { ok: false, reason: 'mode_invalid' };
  }
  const text = message?.trim();
  if (mode === 'message' && text !== undefined) {
    if (text === '') return { ok: false, reason: 'message_empty' };
    if (text.length > MAX_CHANNEL_HANDOVER_MESSAGE) {
      return { ok: false, reason: 'message_too_long' };
    }
  }
  try {
    const saved = await serverApi().patch({
      endpoint: channelEndpoints.handover(id),
      payload: channelHandoverSchema.nullable().catch(null),
      body: mode === 'message' && text !== undefined ? { mode, message: text } : { mode },
    });
    revalidatePath('/[locale]/settings/channels', 'page');
    return { ok: true, handover: saved };
  } catch (cause) {
    await signInIfSignedOut(cause);
    const status = isApiError(cause) ? cause.status : undefined;
    const code = isApiError(cause) ? cause.code : undefined;
    const reason = isApiError(cause) ? cause.reason : undefined;
    logger.warn('channels.handover_failed', { status, code, reason });
    if (status === 403) return { ok: false, reason: 'forbidden' };
    if (status === 422 && code === 'handover_invalid') {
      return {
        ok: false,
        reason: REASONS.has(reason as HandoverProblem)
          ? (reason as HandoverProblem)
          : 'mode_invalid',
      };
    }
    return { ok: false, reason: 'failed' };
  }
}
