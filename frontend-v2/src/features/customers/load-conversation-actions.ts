import 'server-only';

import { serverApi } from '@/api/client/server-api';
import { ApiError } from '@/api/client/api-error';
import {
  conversationActionsSchema,
  type ConversationActions,
} from '@/api/contracts/conversation-actions';
import { customerEndpoints } from '@/api/endpoints/registry';
import { logger } from '@/observability/logger';

/** The route's own cap. */
export const MAX_CONVERSATION_IDS = 50;

export type ConversationActionsRead =
  | { readonly kind: 'ok'; readonly byId: ConversationActions }
  /** The route is not deployed yet: draw nothing, as before it existed. */
  | { readonly kind: 'absent' }
  | { readonly kind: 'failed' };

/**
 * One read for every conversation card on the page. Never throws: the cards
 * are the page, and what happened after them is an addition to it.
 */
export async function loadConversationActions(
  contactId: string,
  conversationIds: readonly string[],
): Promise<ConversationActionsRead> {
  const ids = [...new Set(conversationIds)].slice(0, MAX_CONVERSATION_IDS);
  if (ids.length === 0) return { kind: 'ok', byId: {} };
  try {
    const byId = await serverApi().get({
      endpoint: customerEndpoints.conversationActions(contactId),
      // lookups=1: the route leaves out what the AI looked up during the
      // conversation (an order's status, a product) unless asked - and those
      // are tool calls the card draws too (dev 14.12: a Monday order lookup
      // was missing under its conversation).
      query: { conversationIds: ids.join(','), lookups: '1' },
      payload: conversationActionsSchema,
    });
    return { kind: 'ok', byId };
  } catch (cause) {
    if (cause instanceof ApiError && cause.kind === 'not_found') return { kind: 'absent' };
    logger.warn('customer.conversation_actions_failed', { cause });
    return { kind: 'failed' };
  }
}
