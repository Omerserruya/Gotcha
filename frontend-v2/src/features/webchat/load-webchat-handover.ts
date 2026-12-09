import 'server-only';

import { serverApi } from '@/api/client/server-api';
import { channelsSchema, type ChannelHandover } from '@/api/contracts/channels';
import { channelEndpoints } from '@/api/endpoints/registry';
import { signInIfSignedOut } from '@/api/client/signed-out';
import { logger } from '@/observability/logger';

/** The website widget's account and its hand-over, as Channels holds it. */
export type WebchatHandover = {
  readonly accountId: string;
  readonly handover: ChannelHandover;
};

/**
 * ★★ "Talk to a person" on the widget screen reads the SAME value Channels
 * shows (Omer, 09.12): the per-account hand-over of the widget's web chat
 * account, from GET /api/channels. There is no second copy. Read beside the
 * widget (not after it), and picked by `webchatHandoverOf` once the widget
 * names its account (`places.code.channelId`).
 *
 * `null` (a failed read) and an account missing or without a hand-over draw
 * no switch: a value nobody sent is never claimed.
 */
export async function loadHandovers(): Promise<ReadonlyMap<string, ChannelHandover> | null> {
  try {
    const channels = await serverApi().get({
      endpoint: channelEndpoints.list(),
      payload: channelsSchema,
    });
    return new Map(channels.flatMap((c) => (c.handover ? [[c.id, c.handover] as const] : [])));
  } catch (cause) {
    await signInIfSignedOut(cause);
    logger.warn('webchat.handover_read_failed', { cause });
    return null;
  }
}

export function webchatHandoverOf(
  handovers: ReadonlyMap<string, ChannelHandover> | null,
  accountId: string | null | undefined,
): WebchatHandover | null {
  const handover = accountId ? handovers?.get(accountId) : undefined;
  return accountId && handover ? { accountId, handover } : null;
}
