'use server';

import { isApiError } from '@/api/client/api-error';
import { serverApi } from '@/api/client/server-api';
import { signInIfSignedOut } from '@/api/client/signed-out';
import { channelPostsSchema, type ChannelPost } from '@/api/contracts/channel-posts';
import { channelEndpoints } from '@/api/endpoints/registry';
import { logger } from '@/observability/logger';

/**
 * A1 (Omer, 01.12): read an account's posts for the comment trigger's picker
 * - a page (with Meta's cursor), or the chosen ones by id. A read, never a
 * write. A refusal names why, with Meta's own words (`detail`) when it sent
 * them.
 */
export type PostsRead =
  | {
      readonly ok: true;
      readonly posts: readonly ChannelPost[];
      readonly nextCursor: string | null;
    }
  | {
      readonly ok: false;
      readonly reason: 'expired' | 'permission' | 'failed';
      readonly detail: string | null;
    };

/** At most this many ids in one lookup: a saved trigger names a handful. */
const MAX_IDS = 50;

export async function readPosts(
  channelAccountId: string,
  ask: { readonly cursor?: string; readonly ids?: readonly string[] } = {},
): Promise<PostsRead> {
  const ids = (ask.ids ?? []).filter((id) => id.trim() !== '').slice(0, MAX_IDS);
  if (channelAccountId === '' || (ask.ids !== undefined && ids.length === 0)) {
    return { ok: true, posts: [], nextCursor: null };
  }
  try {
    const read = await serverApi().get({
      endpoint: channelEndpoints.posts(channelAccountId),
      payload: channelPostsSchema,
      // `data` beside `nextCursor`: unwrapped, the cursor would be lost.
      raw: true,
      query: ids.length > 0 ? { ids: ids.join(',') } : ask.cursor ? { cursor: ask.cursor } : {},
    });
    return {
      ok: true,
      posts: read.data,
      nextCursor: ids.length > 0 ? null : (read.nextCursor ?? null),
    };
  } catch (cause) {
    await signInIfSignedOut(cause);
    const status = isApiError(cause) ? cause.status : undefined;
    const detail = (isApiError(cause) ? cause.detailText?.trim() : undefined) || null;
    logger.warn('automations.posts_read_failed', { status });
    if (status === 409) return { ok: false, reason: 'expired', detail };
    if (status === 403) return { ok: false, reason: 'permission', detail };
    return { ok: false, reason: 'failed', detail };
  }
}
