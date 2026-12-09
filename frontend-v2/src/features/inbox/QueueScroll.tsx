'use client';

import { useEffect, useRef, type ReactNode } from 'react';

/** The rows the anchor is chosen from: the queue's own (`data-conversation-id`, as the menu reads them). */
const ROW = '[data-conversation-id]';
/** How many of the visible rows are remembered: one of them may be the row that moves. */
const KEPT = 3;

type Seen = { readonly id: string; readonly offset: number };

/**
 * ★★ THE QUEUE KEEPS ITS PLACE WHEN A ROW MOVES (rig 09.12, Supervisor: agents scroll the queue all day).
 *   A conversation with a new message moves to the top; React moves a keyed row by re-inserting the rows that
 *   stood before it - the one the agent was looking at among them - and Chromium then drops the scroller to the
 *   top, synchronously (reproduced on a bare page: 40 → 0). The full refresh did it too.
 *
 *   So the scroller remembers the first few rows in view and where they stood, and after any change to the rows
 *   (a MutationObserver: after React's commit, before the paint) puts them back where they were. Several rows,
 *   because the first one may be the very row that moved: the correction most of them agree on wins.
 *
 *   At the very top it remembers nothing, so a new conversation arriving shows, as a chat list does.
 */
export function QueueScroll({
  className,
  children,
}: {
  readonly className?: string;
  readonly children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const scroller = ref.current;
    if (!scroller) return;
    let seen: readonly Seen[] = [];

    const note = () => {
      if (scroller.scrollTop <= 0) {
        seen = [];
        return;
      }
      const top = scroller.getBoundingClientRect().top;
      const bottom = top + scroller.clientHeight;
      const next: Seen[] = [];
      for (const row of scroller.querySelectorAll<HTMLElement>(ROW)) {
        const box = row.getBoundingClientRect();
        if (box.bottom <= top) continue;
        if (box.top >= bottom || next.length === KEPT) break;
        const id = row.dataset.conversationId;
        if (id) next.push({ id, offset: box.top - top });
      }
      seen = next;
    };

    const restore = () => {
      if (seen.length === 0) return;
      const top = scroller.getBoundingClientRect().top;
      const votes = new Map<number, number>();
      for (const { id, offset } of seen) {
        const row = scroller.querySelector<HTMLElement>(
          `[data-conversation-id="${CSS.escape(id)}"]`,
        );
        if (!row) continue;
        const delta = Math.round(row.getBoundingClientRect().top - top - offset);
        votes.set(delta, (votes.get(delta) ?? 0) + 1);
      }
      let best: number | null = null;
      let most = 0;
      for (const [delta, count] of votes) {
        if (count > most) {
          best = delta;
          most = count;
        }
      }
      if (best !== null && best !== 0) scroller.scrollTop += best;
      note();
    };

    note();
    scroller.addEventListener('scroll', note, { passive: true });
    const observer = new MutationObserver(restore);
    observer.observe(scroller, { childList: true, subtree: true });
    return () => {
      scroller.removeEventListener('scroll', note);
      observer.disconnect();
    };
  }, []);

  return (
    <div ref={ref} className={className} data-testid="queue-scroll">
      {children}
    </div>
  );
}
