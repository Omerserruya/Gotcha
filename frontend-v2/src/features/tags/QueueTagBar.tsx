'use client';

import { useTranslations } from 'next-intl';
import { useState, useTransition } from 'react';

import {
  clearSelected,
  setSelecting,
  toggleSelected,
  useSelecting,
  useSelection,
} from '@/features/inbox/queue-selection';
import { useRouter } from '@/i18n/navigation';

import styles from './Tags.module.css';
import { TagPicker } from './TagPicker';
import { createTag, tagConversations } from './tag-actions';
import type { Tag } from './tag';

type Outcome =
  | { readonly kind: 'added'; readonly name: string; readonly count: number }
  | { readonly kind: 'partial'; readonly failed: number; readonly count: number }
  | { readonly kind: 'failed' };

/**
 * The inbox's select mode and "תיוג" (web): "בחירה" turns clicks on rows into picks (the queue's shift-click
 * selection, `queue-selection`), and "תיוג" puts one tag, existing or new, on every picked conversation. There
 * is no bulk route: one POST each, a few at a time; what failed is said with its count, and the selection
 * keeps only those, so "תיוג" again retries exactly them.
 */
export function QueueTagBar({ tags }: { readonly tags: readonly Tag[] }) {
  const t = useTranslations('inbox.tags');
  const router = useRouter();
  const selecting = useSelecting();
  const selection = useSelection();
  const [all, setAll] = useState<readonly Tag[]>(tags);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [busy, startTransition] = useTransition();

  const apply = (tag: Tag) =>
    startTransition(async () => {
      setOutcome(null);
      const ids = [...selection];
      const { done, failed } = await tagConversations(ids, tag.id);
      if (failed.length === 0) {
        setOutcome({ kind: 'added', name: tag.name, count: done.length });
        setSelecting(false);
      } else {
        setOutcome({ kind: 'partial', failed: failed.length, count: ids.length });
        // Keep only what failed picked, so the next "תיוג" retries exactly those.
        clearSelected();
        for (const id of failed) toggleSelected(id);
      }
      router.refresh();
    });

  const make = (name: string) =>
    startTransition(async () => {
      const made = await createTag(name);
      if (!made.ok) {
        setOutcome({ kind: 'failed' });
        return;
      }
      setAll((now) => (now.some((x) => x.id === made.tag.id) ? now : [...now, made.tag]));
      apply(made.tag);
    });

  return (
    <div className={styles.bulk} data-testid="queue-tag-bar">
      <button
        type="button"
        className={styles.trigger}
        aria-pressed={selecting}
        data-testid="queue-select"
        onClick={() => {
          setOutcome(null);
          setSelecting(!selecting);
        }}
      >
        {selecting ? t('bulk.done') : t('bulk.select')}
      </button>
      {selecting && selection.length === 0 ? (
        <span className={styles.bulkNote} data-testid="queue-select-hint">
          {t('bulk.hint')}
        </span>
      ) : null}
      {selection.length > 0 ? (
        <TagPicker
          tags={all}
          applied={null}
          onPick={(tag) => apply(tag)}
          onCreate={make}
          busy={busy}
          trigger={t('bulk.tag')}
          title={t('bulk.title', { count: selection.length })}
          testid="queue-bulk-tag"
        />
      ) : null}
      {outcome ? (
        <span
          className={outcome.kind === 'added' ? styles.bulkDone : styles.problem}
          role="status"
          data-testid="queue-bulk-outcome"
        >
          {outcome.kind === 'added'
            ? t('bulk.added', { name: outcome.name, count: outcome.count })
            : outcome.kind === 'partial'
              ? t('bulk.partial', { failed: outcome.failed, count: outcome.count })
              : t('failed')}
        </span>
      ) : null}
    </div>
  );
}
