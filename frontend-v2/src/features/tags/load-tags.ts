import 'server-only';

import { z } from 'zod';

import { serverApi } from '@/api/client/server-api';
import { inboxEndpoints } from '@/api/endpoints/registry';
import { logger } from '@/observability/logger';

import { paletteOf, tagsOf, type MobileTag } from './tag';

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

/** The settings screen's read: every tag, archived ones too, and the palette. `null`: unread. */
export async function loadAllTags(): Promise<{
  readonly tags: readonly MobileTag[];
  readonly palette: readonly string[];
} | null> {
  try {
    const body = await serverApi().get({
      endpoint: inboxEndpoints.allTags(),
      payload: z.unknown(),
      raw: true,
    });
    return { tags: tagsOf(body), palette: paletteOf(body) };
  } catch (cause) {
    logger.warn('tags.admin_unread', { status: (cause as { status?: number })?.status });
    return null;
  }
}
