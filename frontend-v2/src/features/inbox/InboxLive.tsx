'use client';

import { useRouter } from 'next/navigation';
import {
  createContext,
  startTransition,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';

import { logger } from '@/observability/logger';

/** What the page's live re-read answers: the inbox drawn again, or "read the whole page". */
export type LiveAnswer =
  { readonly kind: 'partial'; readonly node: ReactNode } | { readonly kind: 'full' };

const RereadContext = createContext<(() => void) | null>(null);

/** The live re-read of the inbox, for `ListLive`; `null` outside one (the phone), which reads in full. */
export function useInboxReread(): (() => void) | null {
  return useContext(RereadContext);
}

/**
 * ════════════════════════════════════════════════════════════════════════════
 * ★★ THE INBOX RE-READS ITSELF, NOT THE WHOLE ROUTE (prod 09.12)
 * ════════════════════════════════════════════════════════════════════════════
 * `router.refresh()` re-renders from the root layout: about 20 reads per
 * event, the shell's included, and a burst of them drew a 429 on `/auth/me`.
 * The page hands this its own re-read (a server action closed over the
 * address and what the full render read once), which draws the inbox again
 * from the list and the open conversation alone; the answer replaces what is
 * shown, in a transition, so nothing flashes.
 *
 *   base       the full render it was drawn over. A full render landing after
 *              (a navigation, a refresh) is newer than any re-read in flight:
 *              that answer is dropped, and the full render is shown.
 *   full       the re-read could not vouch for itself (the open conversation
 *              changed under it, a new department, the queue went clear), or
 *              it failed: the whole route is read, as before.
 *
 * Unaffected client state survives as it does under a refresh: the tree has the
 * same shape, so the composer's text, the selection, the scroll and the
 * carried panels (`Carried`) stay as they were.
 */
export function InboxLive({
  reread,
  children,
}: {
  readonly reread: () => Promise<LiveAnswer>;
  readonly children: ReactNode;
}) {
  const router = useRouter();
  const [live, setLive] = useState<{ readonly base: ReactNode; readonly node: ReactNode } | null>(
    null,
  );
  const latest = useRef({ reread, children, router });
  useEffect(() => {
    latest.current = { reread, children, router };
  }, [reread, children, router]);

  const run = useCallback(() => {
    const { reread: ask, children: base } = latest.current;
    startTransition(async () => {
      try {
        const answer = await ask();
        if (latest.current.children !== base) return;
        if (answer.kind === 'full') {
          latest.current.router.refresh();
          return;
        }
        /*
         * ★★ A TRANSITION OF ITS OWN (prod P1, 10.12). A state update after an
         *   `await` is no longer inside the `startTransition` above (React's
         *   documented limitation), so this one was urgent - and the answer's
         *   server parts arrive still streaming, so it suspended up to the
         *   route's boundary: `inbox/loading.tsx` replaced the whole inbox, a
         *   black frame with the nav alone, on every re-read after every
         *   event. In a transition React keeps what is shown until the answer
         *   is ready, as a refresh does.
         */
        startTransition(() => setLive({ base, node: answer.node }));
      } catch (cause) {
        logger.warn('inbox.live_reread_failed', { cause });
        latest.current.router.refresh();
      }
    });
  }, []);

  const shown = live !== null && live.base === children ? live.node : children;
  return <RereadContext.Provider value={run}>{shown}</RereadContext.Provider>;
}
