import { getLocale, setRequestLocale } from 'next-intl/server';

import { InboxLive, type LiveAnswer } from '@/features/inbox/InboxLive';
import { retiredView, shownView, soloView } from '@/features/inbox/inbox-views';
import { redirect } from '@/i18n/navigation';
import { loadClearQueue } from '@/features/inbox/load-clear-queue';
import { loadFilterChips } from '@/features/inbox/load-filter-chips';
import { loadSlaClock, loadSlaSettings } from '@/features/inbox/load-sla';
import { loadInbox } from '@/features/inbox/load-inbox';
import { loadConversationTags } from '@/features/tags/load-tags';
import { PageContainer } from '@/shell/PageContainer';
import { pageMetadata } from '@/shell/page-metadata';

import {
  askOf,
  carriedOf,
  departmentsOf,
  inboxBody,
  inboxWords,
  isClearCase,
  queryOfAsk,
  readLiveScreen,
  type InboxScreen,
} from './inbox-screen';

/**
 * Inbox - screen 02.
 *
 * ════════════════════════════════════════════════════════════════════════════
 * FOUR PANELS AS PEERS, AND FOUR INDEPENDENT FAILURES
 * ════════════════════════════════════════════════════════════════════════════
 * The design's premise is conversation, commerce, identity and the AI's work
 * side by side rather than a chat window with a sidebar. Peers fail
 * independently: a commerce read that 403s because this agent lacks
 * `customer:commerce:read` must not blank the conversation they were sent
 * here to answer. Every panel below renders its own absence.
 *
 * ════════════════════════════════════════════════════════════════════════════
 * ★★ EVERY PANEL IS AN ASYNC SERVER COMPONENT AND THEY ARE ALL SIBLINGS
 * ════════════════════════════════════════════════════════════════════════════
 * `ConversationList` and the streamed parts (`ConversationStream`,
 * `ConversationContext`) are each `async`, and siblings here: the structural
 * test walks this tree without running nested async components, so siblings
 * are what it can see.
 *
 * ⚠ CORRECTED: this used to say a nested async component "renders nothing".
 *   It does not - React Server Components render them, and the stream below
 *   is exactly that, inside `<Suspense>` (measured in a browser, 8bb92d6).
 *
 * ── AND `CustomerOrders` IS 04d's PANEL, GIVEN ITS DATA ──
 * Same component, same contract, loaded once by `loadInbox`. A second
 * commerce contract would be two answers about somebody's money, both
 * rendered confidently, on the same screen.
 */
export default async function Page({
  searchParams,
}: {
  /*
   * ⚠⚠ `view` WAS NOT HERE, AND THAT WAS THE WHOLE BUG. The rail writes
   *    `?view=resolved` and highlights the right item; this type declared only
   *    `c` and `cursor`, so the page ignored it and every view showed the same
   *    ten rows - "Resolved" listing open conversations, "Assigned to me"
   *    listing nine that were not.
   */
  readonly searchParams: Promise<{
    readonly c?: string;
    /**
     * The same as `c`, for a link written before Home's queue was fixed
     * (it sent `?conversation=` and the inbox read only `?c=`). `c` wins.
     */
    readonly conversation?: string;
    readonly cursor?: string;
    readonly view?: string;
    readonly channel?: string;
    readonly tagIds?: string;
    /** "לא נקראו": `1` is on. */
    readonly unread?: string;
    /** A period (workspace days, `to` inclusive) - the assistant's sources link here. */
    readonly from?: string;
    readonly to?: string;
  }>;
}) {
  const params = await searchParams;
  const ask = askOf(params);
  /*
   * `?view=ai` and `?view=flow` are one view now, "Handled by GOTCHA". An old
   * link lands there with the rest of its address kept, and the address says
   * `gotcha` - so the rail lights the view the list is showing. Not the
   * cursor: a new view starts at page one, as every inbox link does.
   */
  const kept = Object.fromEntries(
    Object.entries(params).filter(
      (entry): entry is [string, string] =>
        typeof entry[1] === 'string' && entry[0] !== 'view' && entry[0] !== 'cursor',
    ),
  );
  const locale = await getLocale();
  const retired = retiredView(params.view);
  if (retired !== null) {
    redirect({ href: { pathname: '/inbox', query: { ...kept, view: retired } }, locale });
  }
  const [data, slaSettings, chips, tags] = await Promise.all([
    loadInbox(
      ask.c,
      ask.cursor,
      ask.askedView,
      ask.channel,
      ask.period,
      ask.explicit,
      null,
      queryOfAsk(ask),
    ),
    loadSlaSettings(),
    loadFilterChips(ask.channel),
    loadConversationTags(),
  ]);
  // W2: the departments' own targets, only for the departments on this page.
  const sla = await loadSlaClock(slaSettings, departmentsOf(data.rows));
  /*
   * ★ ONE PERSON: A NAMED QUEUE, "MINE" OR "ACTIVE" IS "OPEN" (2026-11-15).
   *   An old link or bookmark lands on the one view, with the rest of its
   *   address kept and `view=open` in it, so the rail lights what the list
   *   shows - the same move as a retired view. Known only from `/auth/me`,
   *   so after the reads; the list read for the old view is discarded.
   */
  const solo = ask.explicit ? soloView(ask.askedView, data.soleHuman) : null;
  if (solo !== null) {
    redirect({ href: { pathname: '/inbox', query: { ...kept, view: solo } }, locale });
  }
  const view = shownView(ask.askedView, ask.explicit, data.meId !== null, data.soleHuman);
  /*
    02b: the queue is clear - the default view, unfiltered, read and empty.
    Its own reads only then, so a busy inbox pays for nothing.
  */
  const clear = isClearCase(data, view, ask) ? await loadClearQueue() : null;
  const screen: InboxScreen = { ask, data, view, clear, sla, chips, tags, live: false };
  const carried = carriedOf(screen);

  /*
   * ★★ THE LIVE RE-READ (prod 09.12): this address and what was read once
   *   above, closed over - Next encrypts a closure's variables per build, so
   *   the browser holds them but cannot read or change them. It draws the same
   *   body from the list and the open conversation alone (`readLiveScreen`), or
   *   says "full" when it cannot vouch for itself. Nothing is written, so the
   *   route is not re-rendered (the action carries only its answer).
   */
  async function reread(): Promise<LiveAnswer> {
    'use server';
    setRequestLocale(locale);
    const live = await readLiveScreen(ask, carried);
    if (live === null) return { kind: 'full' };
    return { kind: 'partial', node: inboxBody(live, await inboxWords()) };
  }

  return (
    /*
      ════════════════════════════════════════════════════════════════════════
      ⚠⚠ NO PAGE HEADER. THE DESIGN HAS NONE, AND IT COSTS ~100px OF CHROME.
      ════════════════════════════════════════════════════════════════════════
      We drew "Inbox" and "Every conversation, and what GOTCHA knows about the
      person on the other end." above the three columns. 02 starts the queue
      at the top of the frame - the sidebar already says which screen this is,
      and the space goes to conversations.

      ★ `bleed` - whose own comment names the Inbox as "the obvious one".
        It removes the 40px gutters and the 1120px cap so the three panels
        reach the dark frame's edges, as 02 draws them.
    */
    <PageContainer bleed>
      <InboxLive reread={reread}>{inboxBody(screen, await inboxWords())}</InboxLive>
    </PageContainer>
  );
}

export const generateMetadata = pageMetadata('primary.inbox');
