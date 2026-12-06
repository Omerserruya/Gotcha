'use client';

import { useTranslations } from 'next-intl';

import ui from '../mobile-ui.module.css';
import styles from './tags.module.css';
import { MobileTagSheet } from './MobileTagSheet';
import type { MobileTag } from '@/features/tags/tag';
import { useConversationTags } from '@/features/tags/use-conversation-tags';

/**
 * A conversation's tags on the phone's customer page: what it carries, in its colours, and the sheet to change
 * them. A tick is shown at once and written; the server's answer replaces it, a refusal puts it back and says
 * so. `workspace` null - the tags route is not there - draws nothing.
 *
 * ★ LIVE (`conversation:tags`, `tag:updated`): another agent's tick replaces the set as the server sent it, and a
 *   rename, recolour or archive restyles the tag here and in the sheet. While a write of ours is in flight its own
 *   answer settles the set, so a frame then is ignored (it is the echo of that write, or older than its answer).
 */
export function MobileConversationTags({
  conversationId,
  initial,
  workspace,
}: {
  readonly conversationId: string;
  readonly initial: readonly MobileTag[];
  readonly workspace: readonly MobileTag[] | null;
}) {
  const t = useTranslations('mobile.tags');
  const { carried, all, problem, busy, toggle, create } = useConversationTags({
    conversationId,
    initial,
    workspace,
    failed: t('failed'),
  });
  if (workspace === null) return null;

  return (
    <div className={styles.carried} data-testid="mobile-conversation-tags">
      {carried.length === 0 ? null : (
        <span className={ui.tags}>
          {carried.map((tag) => (
            <span
              key={tag.id}
              className={`${ui.tag} ${styles.withDot}${tag.archived ? ` ${styles.archived}` : ''}`}
              data-archived={tag.archived ? '' : undefined}
              data-testid={`mobile-carried-${tag.id}`}
            >
              <span
                className={styles.dot}
                aria-hidden="true"
                style={
                  tag.color ? ({ '--tag-color': tag.color } as React.CSSProperties) : undefined
                }
              />
              <bdi>{tag.name}</bdi>
            </span>
          ))}
        </span>
      )}
      <MobileTagSheet
        tags={all}
        applied={new Set(carried.map((tag) => tag.id))}
        busy={busy}
        problem={problem}
        onToggle={toggle}
        onCreate={create}
      />
    </div>
  );
}
