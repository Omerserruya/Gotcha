'use client';

import { useTranslations } from 'next-intl';
import { useCallback, useRef, useState, useTransition } from 'react';

import { useRouter } from '@/i18n/navigation';
import type { RealtimeEvent } from '@/realtime/events';
import { useRealtimeEvent } from '@/realtime/realtime-provider';

import ui from '../mobile-ui.module.css';
import styles from './tags.module.css';
import { createTag, setConversationTag } from './tag-actions';
import { MobileTagSheet } from './MobileTagSheet';
import { tagsOf, type MobileTag } from './tag';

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
  const router = useRouter();
  const [carried, setCarried] = useState<readonly MobileTag[]>(initial);
  const [all, setAll] = useState<readonly MobileTag[]>(workspace ?? []);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, startTransition] = useTransition();
  const writing = useRef(0);

  useRealtimeEvent(
    'conversation.tags',
    useCallback(
      (event: RealtimeEvent) => {
        if (event.type !== 'conversation.tags' || event.conversationId !== conversationId) return;
        if (writing.current > 0) return;
        setCarried(tagsOf(event.tags));
      },
      [conversationId],
    ),
  );
  useRealtimeEvent(
    'tag.updated',
    useCallback((event: RealtimeEvent) => {
      if (event.type !== 'tag.updated') return;
      const [tag] = tagsOf([event.tag]);
      if (!tag) return;
      // The workspace count is not in the frame: the one already read is kept.
      const restyle = (list: readonly MobileTag[]) =>
        list.map((x) => (x.id === tag.id ? { ...tag, count: x.count } : x));
      setCarried(restyle);
      setAll((now) =>
        now.some((x) => x.id === tag.id) ? restyle(now) : tag.archived ? now : [...now, tag],
      );
    }, []),
  );

  if (workspace === null) return null;

  /*
   * ⚠ The tick is set OUTSIDE the transition: in React 19 a state update inside an async `startTransition` stays
   *   hidden until the whole action ends, so the "at once" tick only appeared with the server's answer.
   */
  const write = (tag: MobileTag, on: boolean) => {
    setProblem(null);
    const before = carried;
    setCarried(
      on ? [...before.filter((x) => x.id !== tag.id), tag] : before.filter((x) => x.id !== tag.id),
    );
    writing.current += 1;
    startTransition(async () => {
      const result = await setConversationTag(conversationId, tag.id, on).finally(() => {
        writing.current -= 1;
      });
      if (result.ok) {
        setCarried(result.tags);
        router.refresh();
      } else {
        setCarried(before);
        setProblem(t('failed'));
      }
    });
  };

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
