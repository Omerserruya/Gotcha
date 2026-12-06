'use client';

import { useTranslations } from 'next-intl';

import styles from './Tags.module.css';
import { TagChip, TagPicker } from './TagPicker';
import type { Tag } from './tag';
import { useConversationTags } from './use-conversation-tags';

/**
 * The open conversation's tags at the top of the copilot wall (the desktop's customer panel): what it carries,
 * in its colours, and the picker. The same state as the phone's customer page (`useConversationTags`), so it
 * is live by the same frames. `workspace` null - the tags route is not there - draws nothing.
 */
export function WallTags({
  conversationId,
  initial,
  workspace,
}: {
  readonly conversationId: string;
  readonly initial: readonly Tag[];
  readonly workspace: readonly Tag[] | null;
}) {
  const t = useTranslations('inbox.tags');
  const { carried, all, problem, busy, toggle, create } = useConversationTags({
    conversationId,
    initial,
    workspace,
    failed: t('failed'),
  });
  if (workspace === null) return null;

  return (
    <div className={styles.wall} data-testid="wall-tags">
      <span className={styles.wallLabel}>{t('open')}</span>
      {carried.map((tag) => (
        <TagChip key={tag.id} tag={tag} testid={`wall-tag-${tag.id}`} />
      ))}
      <TagPicker
        tags={all}
        applied={new Set(carried.map((tag) => tag.id))}
        onPick={toggle}
        onCreate={create}
        busy={busy}
        trigger={t('add')}
        title={t('title')}
        testid="wall-tags"
        tone="dark"
      />
      {problem ? (
        <p className={styles.wallProblem} role="alert" data-testid="wall-tags-problem">
          {problem}
        </p>
      ) : null}
    </div>
  );
}
