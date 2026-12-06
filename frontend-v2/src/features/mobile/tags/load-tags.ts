import 'server-only';

import { z } from 'zod';

import { serverApi } from '@/api/client/server-api';
import { inboxEndpoints } from '@/api/endpoints/registry';
import { logger } from '@/observability/logger';

import { tagsOf, type MobileTag } from './tag';

/**
 * The workspace's conversation tags, for the chip row and the sheet. `null`: unread - the route not shipped yet
 * (404), a refusal - and the phone offers no tags at all. `[]`: none made yet, and the sheet offers to make one.
 */
export async function loadConversationTags(): Promise<readonly MobileTag[] | null> {
  try {
    const body = await serverApi().get({
      endpoint: inboxEndpoints.tags('conversation'),
      payload: z.unknown(),
      raw: true,
    });
    return tagsOf(body);
  } catch (cause) {
    logger.warn('mobile.tags_unread', { status: (cause as { status?: number })?.status });
    return null;
  }
}
