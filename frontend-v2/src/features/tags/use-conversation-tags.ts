'use client';

import { useCallback, useRef, useState, useTransition } from 'react';

import { useRouter } from '@/i18n/navigation';
import type { RealtimeEvent } from '@/realtime/events';
import { useRealtimeEvent } from '@/realtime/realtime-provider';

import { createTag, setConversationTag } from './tag-actions';
import { tagsOf, type MobileTag } from './tag';

/**
 * One conversation's tags, for the phone's customer page and the web's wall alike: what it carries, the
 * workspace's tags to choose from, and the two writes.
 *
 * ★ A TICK SHOWS AT ONCE, then the server's answer replaces it; a refusal puts it back and says so (`problem`).
 * ⚠ The tick is set OUTSIDE the transition: in React 19 a state update inside an async `startTransition` stays
 *   hidden until the whole action ends, so the "at once" tick only appeared with the server's answer.
 * ★ LIVE (`conversation:tags`, `tag:updated`): another agent's tick replaces the set as the server sent it, and a
 *   rename, recolour or archive restyles the tag. While a write of ours is in flight its own answer settles the
 *   set, so a frame then is ignored (the echo of that write, or older than its answer).
 */
export function useConversationTags({
  conversationId,
  initial,
  workspace,
  failed,
}: {
  readonly conversationId: string;
  readonly initial: readonly MobileTag[];
  readonly workspace: readonly MobileTag[] | null;
  /** The words for a refused write. */
  readonly failed: string;
}) {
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

  const toggle = (tag: MobileTag, on: boolean) => {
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
        setProblem(failed);
      }
    });
  };

  const create = (name: string) =>
    startTransition(async () => {
      setProblem(null);
      const made = await createTag(name);
      if (!made.ok) {
        setProblem(failed);
        return;
      }
      setAll((now) => (now.some((x) => x.id === made.tag.id) ? now : [...now, made.tag]));
      toggle(made.tag, true);
    });

  return { carried, all, problem, busy, toggle, create };
}
