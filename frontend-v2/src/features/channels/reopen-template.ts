import type { Template } from '@/api/contracts/templates';

/**
 * ★ I4: the templates that may reopen a conversation on one WhatsApp number
 * (Backend's rule, checked again by the route): this number's own, approved,
 * switched on, and UTILITY or MARKETING. An authentication template is a
 * code, never a reopening.
 */
const REOPEN_CATEGORIES = new Set(['UTILITY', 'MARKETING']);

export function reopenOptions(
  templates: readonly Template[],
  channelAccountId: string,
): readonly Template[] {
  return templates.filter(
    (t) =>
      t.channelAccountId === channelAccountId &&
      t.status === 'APPROVED' &&
      t.isActive &&
      REOPEN_CATEGORIES.has(t.category.toUpperCase()),
  );
}
