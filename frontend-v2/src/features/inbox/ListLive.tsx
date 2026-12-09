'use client';

import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef } from 'react';

import type { RealtimeEvent } from '@/realtime/events';
import { useRealtimeConnectionState, useRealtimeEvent } from '@/realtime/realtime-provider';

import { useInboxReread } from './InboxLive';
import { refreshScheduler, type RefreshScheduler } from './live-refresh';
import { ReconnectingNote } from './ReconnectingNote';

/**
 * Keeps the inbox current - the list and the open conversation - by
 * re-reading the page when the platform says something changed.
 *
 * ════════════════════════════════════════════════════════════════════════════
 * ★★ NEW MESSAGES DID NOT APPEAR IN THE LIST WITHOUT A RELOAD (Omer, 2026-10-11)
 * ════════════════════════════════════════════════════════════════════════════
 * The socket was connected and the frames arrived. The only listener was
 * StreamLive, which re-read for the OPEN conversation and nothing else - so
 * rows, previews, order, the view's total and brand-new conversations (two
 * Instagram ones that day) waited for somebody to press reload, and with no
 * conversation open nothing listened at all.
 *
 * ── ONE READ, ONE SCHEDULER, FOR THE WHOLE PAGE ──
 * `router.refresh()` re-runs the server render, so the rows, their order, the
 * previews, the total and the open conversation all come from one read. This
 * replaces StreamLive (mounted only here) rather than sitting beside it: two
 * components each refreshing on the same frame is two server renders per
 * message, and two timers cannot coalesce with each other.
 *
 * ── WHAT IS NEWS ──
 *   message.received        any conversation - once per message: an agent's
 *                           own send is announced twice (directly, then via
 *                           the bus), and the second can land after a window.
 *   conversation.updated    any conversation: owner, status, department, the
 *   conversation.closed     last message's time - all things the list shows.
 *   message.updated         any conversation - deleted in WhatsApp or reacted
 *                           to; rare, and a deleted last message is a preview.
 *   message.delivery_changed  only the open conversation's: ticks show in the
 *                           stream, and on a busy tenant every status of
 *                           every message would re-render the screen.
 *   a reconnect             frames sent while the socket was down are gone;
 *                           the page is read once it is back.
 *
 * ── WHAT A RE-READ KEEPS ──
 * The App Router merges the new payload "without losing unaffected
 * client-side React (e.g. useState) or browser state (e.g. scroll position)"
 * (next/dist/docs, use-router `refresh()`). Rows are keyed by conversation,
 * so the composer's text (state, and the per-conversation draft in session
 * storage), the shift-click selection (a module store), a pending click and
 * the scroll all survive. One thing does not agree with a re-read rather than
 * being lost by it: an open queue menu's items were planned from the rows as
 * they were, so the read waits until it closes (`held`).
 */

/** How many message ids are remembered for the once-per-message rule. */
const SEEN_LIMIT = 500;

/** An open menu (the queue's right-click menu, any other): see `held` in `live-refresh`. */
const OPEN_MENU = '[role="menu"]';

export function ListLive({ openId }: { readonly openId: string | null }) {
  const router = useRouter();
  /*
   * ★★ PARTIAL WHERE IT CAN BE (prod 09.12): inside the website's inbox an
   *   event re-reads the inbox alone (`InboxLive`); what only a full read can
   *   cover (`live-refresh`: a reconnect, a tab shown again, a workspace tag)
   *   and the phone, which has no partial yet, re-read the whole route.
   *
   * The scheduler is made once per mount and reads both through a ref:
   * remade on a new router object, it would drop a read it owes.
   */
  const reread = useInboxReread();
  const routerRef = useRef({ router, reread });
  useEffect(() => {
    routerRef.current = { router, reread };
  }, [router, reread]);
  const scheduler = useRef<RefreshScheduler | null>(null);

  useEffect(() => {
    const current = refreshScheduler({
      refresh: (kind) => {
        const { router: now, reread: partial } = routerRef.current;
        if (kind === 'partial' && partial) partial();
        else now.refresh();
      },
      hidden: () => document.visibilityState === 'hidden',
      held: () => document.querySelector(OPEN_MENU) !== null,
    });
    scheduler.current = current;
    const onVisibility = () => {
      if (document.visibilityState !== 'hidden') current.shown();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      // A read scheduled as the screen unmounts would run against a gone route.
      current.stop();
      if (scheduler.current === current) scheduler.current = null;
    };
  }, []);

  const poke = useCallback(() => scheduler.current?.poke(), []);

  const seen = useRef(new Set<string>());
  useRealtimeEvent(
    'message.received',
    useCallback(
      (event: RealtimeEvent) => {
        if (event.type !== 'message.received') return;
        if (seen.current.has(event.messageId)) return;
        // Bounded: an inbox left open all day must not grow without end.
        if (seen.current.size >= SEEN_LIMIT) seen.current.clear();
        seen.current.add(event.messageId);
        poke();
      },
      [poke],
    ),
  );

  useRealtimeEvent('conversation.updated', poke);
  useRealtimeEvent('conversation.closed', poke);
  // Rows show their tags and the phone's chip row the workspace's (Backend feat/tags).
  useRealtimeEvent('conversation.tags', poke);
  // A workspace tag renamed or recoloured: the partial carries the workspace's tags, so read in full.
  useRealtimeEvent(
    'tag.updated',
    useCallback(() => scheduler.current?.poke('full'), []),
  );
  // Deleted or reacted to (08.12): the open thread shows it, and a deleted last message is the list's preview.
  useRealtimeEvent('message.updated', poke);

  useRealtimeEvent(
    'message.delivery_changed',
    useCallback(
      (event: RealtimeEvent) => {
        if (event.type !== 'message.delivery_changed') return;
        if (event.conversationId !== openId) return;
        poke();
      },
      [openId, poke],
    ),
  );

  /*
   * ★ BACK FROM A DROP. A frame sent while the socket was down never arrives,
   *   and the laptop that slept is exactly the one whose list is oldest: a
   *   return to `connected` after having been connected re-reads the page.
   *
   * ⚠ NOT THE FIRST CONNECT. It used to re-read on that too, to close the
   *   second between the server's render and the socket - and so every inbox
   *   load re-rendered the whole page about a second later with no event at
   *   all, re-reading the list (measured on dev, 2026-10-11). A message in
   *   that second is the cost; the next event or reconnect brings it.
   */
  const state = useRealtimeConnectionState();
  const previous = useRef(state);
  const beenConnected = useRef(state === 'connected');
  useEffect(() => {
    if (state === 'connected' && previous.current !== 'connected') {
      // In full: frames sent while it was down are gone, and so may be anything the partial carries.
      if (beenConnected.current) scheduler.current?.poke('full');
      beenConnected.current = true;
    }
    previous.current = state;
  }, [state]);

  // The inbox looked live while it was not (prod, 08.12): say so while the connection is back on its way.
  return <ReconnectingNote state={state} />;
}
