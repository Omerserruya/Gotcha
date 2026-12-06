'use client';

import { useTranslations } from 'next-intl';
import { useState, useTransition } from 'react';

import { useRouter } from '@/i18n/navigation';

import ui from '../mobile-ui.module.css';
import styles from './tags.module.css';
import { createTag, setConversationTag } from './tag-actions';
import { MobileTagSheet } from './MobileTagSheet';
import type { MobileTag } from './tag';

/**
 * A conversation's tags on the phone's customer page: what it carries, in its colours, and the sheet to change
 * them. A tick is shown at once and written; the server's answer replaces it, a refusal puts it back and says
 * so. `workspace` null - the tags route is not there - draws nothing.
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
  const router = useRouter();
  const [carried, setCarried] = useState<readonly MobileTag[]>(initial);
  const [all, setAll] = useState<readonly MobileTag[]>(workspace ?? []);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, startTransition] = useTransition();
  if (workspace === null) return null;

  const write = (tag: MobileTag, on: boolean) =>
    startTransition(async () => {
      setProblem(null);
      const before = carried;
      setCarried(
        on
          ? [...before.filter((x) => x.id !== tag.id), tag]
          : before.filter((x) => x.id !== tag.id),
      );
      const result = await setConversationTag(conversationId, tag.id, on);
      if (result.ok) {
        setCarried(result.tags);
        router.refresh();
      } else {
        setCarried(before);
        setProblem(t('failed'));
      }
    });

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
        onToggle={write}
        onCreate={(name) =>
          startTransition(async () => {
            setProblem(null);
            const made = await createTag(name);
            if (!made.ok) {
              setProblem(t('failed'));
              return;
            }
            setAll((now) => (now.some((x) => x.id === made.tag.id) ? now : [...now, made.tag]));
            write(made.tag, true);
          })
        }
      />
    </div>
  );
}
