import { Suspense } from 'react';
import { getTranslations } from 'next-intl/server';

import { ConversationHeader } from '@/features/inbox/ConversationHeader';
import { Composer } from '@/features/inbox/Composer';
import { ConversationStream, OrdersChip } from '@/features/inbox/ConversationDetail';
import { Carried } from '@/features/inbox/Carried';
import { ListLive } from '@/features/inbox/ListLive';
import { InboxEscape } from '@/features/inbox/InboxEscape';
import { MarkReadOnOpen } from '@/features/inbox/MarkReadOnOpen';
import { NothingOpen } from '@/features/inbox/NothingOpen';
import { ClearQueueList, ClearQueuePane } from '@/features/inbox/ClearQueue';
import { ConversationList } from '@/features/inbox/ConversationList';
import { ConversationVerbs } from '@/features/inbox/ConversationVerbs';
import { ActivityProvider } from '@/features/inbox/wall/Activity';
import { AskCopilot } from '@/features/inbox/wall/AskCopilot';
import { CopilotPanel } from '@/features/inbox/wall/CopilotPanel';
import { CopilotWall, WallHeader } from '@/features/inbox/wall/CopilotWall';
import styles from '@/features/inbox/Inbox.module.css';
import {
  countViews,
  withRelevance,
  withUnread,
  viewQuery,
  parseChannelFilter,
  parseUnreadFilter,
  parseInboxView,
  shownView,
  parsePeriod,
  type FilterChip,
  type InboxPeriod,
  type InboxView,
  type QueueChannelFilter,
} from '@/features/inbox/inbox-views';
import type { ClearQueue } from '@/features/inbox/load-clear-queue';
import {
  loadInboxLive,
  QUEUE_CAP,
  type CarriedViewer,
  type InboxData,
} from '@/features/inbox/load-inbox';
import type { SlaClock } from '@/features/inbox/sla-clock';
import { tagParam, tagsOf, withTag, type Tag } from '@/features/tags/tag';
import { WallTags } from '@/features/tags/WallTags';
import { PendingPane } from '@/features/inbox/PendingPane';
import { RelevanceControl } from '@/features/inbox/RelevanceControl';
import { relevanceOverride, relevanceTag } from '@/features/inbox/relevance';
import { inboxRelevanceOn } from '@/api/client/inbox-relevance';
import { StreamSkeleton } from '@/features/inbox/Skeletons';
import { RailUnreadCounts } from '@/shell/rail-counts';
import { channelAccountName, channelName, isImported, openReadState } from '@/api/contracts/inbox';
import { SkeletonBubbles, SkeletonCards } from '@/design-system/primitives/skeleton/Skeleton';

/**
 * The inbox screen, shared by the page's full render and its live re-read (`InboxLive`).
 *
 * ★★ ONE BODY, TWO READS (prod 09.12). The full render reads everything; the
 *   live re-read reads the list and the open conversation alone (about 3 calls
 *   against about 20) and carries the rest from the full render: who is looking,
 *   the SLA clock, the filter chips, the workspace's tags, and the panels that
 *   read slowly (the orders chip and the wall, `Carried`). Both draw this same
 *   tree, so React keeps the client state under it.
 *
 * ★ A FUNCTION THAT RETURNS THE TREE, NOT A COMPONENT: the page's structural
 *   tests walk the element tree without running nested async components, and
 *   the panels must stay siblings they can see (page.tsx's header).
 */

/** What the address asks for, parsed once and read by both renders. */
export interface InboxAsk {
  readonly c: string | undefined;
  readonly cursor: string | undefined;
  readonly askedView: InboxView;
  /** Named in the address, or the default standing in for an absent or unknown one. */
  readonly explicit: boolean;
  readonly channel: QueueChannelFilter | null;
  readonly unread: boolean;
  readonly tag: string | null;
  readonly period: InboxPeriod | null;
  readonly periodInvalid: boolean;
  readonly relevance: boolean;
}

export interface InboxParams {
  readonly c?: string;
  readonly conversation?: string;
  readonly cursor?: string;
  readonly view?: string;
  readonly channel?: string;
  readonly tagIds?: string;
  readonly unread?: string;
  readonly from?: string;
  readonly to?: string;
}

export function askOf(params: InboxParams): InboxAsk {
  const relevance = inboxRelevanceOn();
  const askedView = parseInboxView(params.view, relevance);
  const asked = parsePeriod(params.from, params.to);
  return {
    c: params.c ?? params.conversation,
    cursor: params.cursor,
    askedView,
    explicit: params.view === askedView,
    channel: parseChannelFilter(params.channel),
    unread: parseUnreadFilter(params.unread),
    // One tag in force (`?tagIds=`), as on the phone.
    tag: tagParam(params.tagIds),
    // A period the route would refuse is not sent - and the list says it is not applied.
    period: asked === 'invalid' ? null : asked,
    periodInvalid: asked === 'invalid',
    relevance,
  };
}

/** Each view's query, as the address asks it. */
export function queryOfAsk(ask: InboxAsk) {
  return withTag(withUnread(withRelevance(viewQuery, ask.relevance), ask.unread), ask.tag);
}

/** The departments on this page, for the SLA clock. */
export function departmentsOf(rows: InboxData['rows']): string[] {
  return (rows ?? []).flatMap((row) => (row.departmentId === null ? [] : [row.departmentId]));
}

/** 02b's condition: the default view, unfiltered, read and empty, nothing open. */
export function isClearCase(data: InboxData, view: InboxView, ask: InboxAsk): boolean {
  return (
    data.rows !== null &&
    data.rows.length === 0 &&
    // One person's "Open" empty is the same news as an empty queue.
    (view === 'queue' || view === 'open') &&
    ask.channel === null &&
    ask.tag === null &&
    // A conversation opened by link on an empty queue is open, not "all clear".
    data.open === null &&
    data.missing === null
  );
}

export interface InboxScreen {
  readonly ask: InboxAsk;
  readonly data: InboxData;
  /** The view the rows are of - "Active" when the default could not know who "me" is. */
  readonly view: InboxView;
  readonly clear: ClearQueue | null;
  readonly sla: SlaClock | null;
  readonly chips: readonly FilterChip[];
  readonly tags: readonly Tag[] | null;
  /** Drawn by the live re-read: the carried panels are asked for back (`Carried`). */
  readonly live: boolean;
}

/** What the full render read once and the live re-read carries. Plain data: it travels in the action. */
export interface InboxCarried {
  readonly viewer: CarriedViewer;
  readonly sla: SlaClock | null;
  readonly chips: readonly FilterChip[];
  readonly tags: readonly Tag[] | null;
  /** The conversation the carried panels were drawn for. */
  readonly openId: string | null;
}

export function carriedOf(screen: InboxScreen): InboxCarried {
  const { meId, role, soleHuman, colleagues, greeting } = screen.data;
  return {
    viewer: { meId, role, soleHuman, colleagues, greeting },
    sla: screen.sla,
    chips: screen.chips,
    tags: screen.tags,
    openId: screen.data.open?.id ?? null,
  };
}

/**
 * The live re-read: the list and the open conversation, the rest carried. `null` when it cannot
 * vouch for itself and the page is read in full instead:
 *   - the open conversation is not the one the carried panels were drawn for;
 *   - a department on the page the carried SLA clock has no target for;
 *   - the queue went clear (02b reads its own).
 * Assignment, status, the reply window and unread all come from the rows read here, never carried.
 */
export async function readLiveScreen(
  ask: InboxAsk,
  carried: InboxCarried,
): Promise<InboxScreen | null> {
  const data = await loadInboxLive(
    ask.c,
    ask.cursor,
    ask.askedView,
    ask.channel,
    ask.period,
    ask.explicit,
    queryOfAsk(ask),
    carried.viewer,
  );
  if ((data.open?.id ?? null) !== carried.openId) return null;
  const clock = carried.sla;
  if (clock !== null && departmentsOf(data.rows).some((id) => !(id in clock.departments))) {
    return null;
  }
  const view = shownView(ask.askedView, ask.explicit, data.meId !== null, data.soleHuman);
  if (isClearCase(data, view, ask)) return null;
  return {
    ask,
    data,
    view,
    clear: null,
    sla: carried.sla,
    chips: carried.chips,
    tags: carried.tags,
    live: true,
  };
}

export async function inboxWords() {
  const [t, channelNames, common] = await Promise.all([
    getTranslations('inbox'),
    getTranslations('channels'),
    getTranslations('common'),
  ]);
  return { t, channelNames, common };
}
export type InboxWords = Awaited<ReturnType<typeof inboxWords>>;

export function inboxBody(screen: InboxScreen, words: InboxWords) {
  const { data, view, clear, sla, chips, tags, live } = screen;
  const { relevance, channel, period, unread, tag, periodInvalid } = screen.ask;
  const { t, channelNames, common } = words;
  /*
   * One `now` for the whole render. Computed per row, two conversations a
   * second apart could age differently within one screenshot - and the
   * capture runs at three viewports.
   */
  const now = new Date();
  return (
    <div
      className={styles.screen}
      data-testid="inbox-screen"
      /*
        ⚠⚠ THIS SCREEN DRAWS ITS OWN PANELS, SO THE SHELL'S LIGHT SURFACE
           STEPS ASIDE. 02's page is `rgb(18,18,18)` and the three columns
           are `#FAF8F4` cards on it - light on near-black is the
           separation. On the shell's light surface they were invisible.

        ★ Declared by the content about itself rather than threaded as a
          prop: the shell should not have to know which screens these are.
      */
      data-owns-panels=""
    >
      {/*
        Renders only "Reconnecting…" while the live connection is down. It re-reads this page when the platform says a
        message arrived or a conversation changed - the list (rows, order,
        previews, new conversations, the total) and the open conversation's
        delivery, which is what makes the composer's "it will say so if it
        fails" true. Mounted whether or not a conversation is open.
      */}
      <ListLive openId={data.open?.id ?? null} />
      {/*
        Renders nothing: the rail's unread count per view - one read on
        load, then one per burst of events, never one per page render.
      */}
      <RailUnreadCounts views={countViews(data.soleHuman, relevance)} hideIrrelevant={relevance} />
      <section className={styles.queueColumn} aria-label={t('queue.label')}>
        <ConversationList
          rows={data.rows}
          relevance={relevance}
          cap={QUEUE_CAP}
          now={now}
          hasMore={data.hasMore}
          undatedCount={data.undatedCount}
          viewTotal={data.viewTotal}
          /*
            ⚠ The row for the conversation on screen was visually identical
              to every other row. `c` is the parameter this page already
              reads; passing it back down is what lets the queue say where
              you are.
          */
          /*
            ⚠ THE OPEN CONVERSATION, NOT THE `c` PARAMETER. With no `?c=` the
              loader opens the first row, and passing `c` marked nothing -
              a conversation on screen with no row saying it was the one.
          */
          openId={data.open?.id ?? null}
          meId={data.meId}
          role={data.role}
          colleagues={data.colleagues}
          greeting={data.greeting}
          view={view}
          channel={channel}
          period={period}
          unread={unread}
          periodInvalid={periodInvalid}
          clear={clear ? <ClearQueueList clear={clear} /> : null}
          sla={sla}
          chips={chips}
          tags={tags}
          tag={tag}
        />
      </section>

      {/*
        ════════════════════════════════════════════════════════════════════
        ⚠⚠ TWO PANELS, NOT THREE - AND THE COPILOT IS THIS ONE’S WALL
        ════════════════════════════════════════════════════════════════════
        From 02’s computed tree: the chat panel is `[856x876] bg:#FAF8F4
        r:18px ovf:hidden`, and INSIDE it a `[856x809]` flex ROW holds
        `[484x809]` of conversation beside `[372x809]` of Copilot at
        `bg:rgb(23,23,23)` with `r:0 0 18px 18px`.

        ★★ That radius is the giveaway: the Copilot inherits the PANEL’s
           bottom-right corner, which only a CHILD can do. It is not a card
           beside the conversation - it is the right-hand wall of the same
           card, dark against the panel’s light.

        ⚠ And the branch below is one SECTION with two bodies, not two
          sections. It was two, and moving the Copilot into the open one
          silently dropped it from the empty one - the panel vanished on
          the state where somebody has nothing selected.
      */}
      <section className={styles.conversationColumn} aria-label={t('open.label')}>
        {/*
          ⚠⚠ THE HEADER SPANS THE WHOLE PANEL, AND THE COPILOT STARTS BELOW IT.
          02: header `[856x67]` across the full chat panel, THEN the split
          `[856x809]` = conversation `[484]` + Copilot `[372]` at y=79.
          Ours had the header inside the conversation pane, so the dark
          Copilot ran to the top of the panel and cut through the name and
          the three buttons. Order matters: header first, then the split.
        */}
        {data.open === null ? null : (
          <>
            {/*
              ★★ WHO IS DRIVING, ABOVE THE STREAM.
              It is the first question an agent has on opening a conversation
              and the controls that change it are the same answer. Below the
              stream they would be read as "reply", which is the one thing
              they are not.

              `mine` is false whenever we could not read who is looking: the
              transfer route would refuse it anyway, and a control that always
              403s is worse than one that is absent.
            */}
            {/*
              ★★ WHO THIS IS, ABOVE WHO IS DRIVING.
              The column used to begin at the verbs and go straight into
              messages, so an agent arriving from the queue read a wall of text
              with no statement of who it is with, on what channel, or how long
              they have waited - the three facts that decide how the first
              sentence should be written.

              A sibling, not a parent - which keeps both visible to the
              structural test (it does not run nested async components).
            */}
            {/*
              ★★ ONE BAR, WHICH IS WHAT I SAID AND NOT WHAT SHIPPED.
              I described the header and the verbs as "one bordered bar". They
              were siblings: the header had the border and the verbs sat outside
              it, so "Take control" still read as detached - a walk said so, and
              it was right. The description was of the intent, not the markup.

              A plain `div` again, so both stay siblings of each other and of
              `MessageStream`: all three are async or client components and none
              may contain another.
            */}
            <div className={styles.openBar}>
              <ConversationHeader
                conversation={data.open}
                now={now}
                /*
                  The chip needs the order read, which is the second round, so
                  it streams in beside the name; the header does not wait.
                */
                chip={
                  /* Read once, by the full render: the live re-read carries it (`Carried`). */
                  <Carried name={`orders:${data.open.id}`}>
                    {live ? undefined : data.detail ? (
                      <Suspense key={data.open.id} fallback={null}>
                        <OrdersChip detail={data.detail} />
                      </Suspense>
                    ) : null}
                  </Carried>
                }
              />

              {/* Imported history: claim, reopen and hand-over are not its (they 404; night item 2). */}
              {isImported(data.open) ? null : (
                <ConversationVerbs
                  conversationId={data.open.id}
                  meKnown={data.meId !== null}
                  mine={data.meId !== null && data.open.assignedAgentId === data.meId}
                  handedOver={data.open.isHandedOver}
                  /*
                   * Two-state rather than three, and only because it was
                   * checked: the list route puts no `select` on the conversation,
                   * so `assignedAiAgentId` is genuinely on the wire and `null`
                   * means no AI employee rather than "not sent".
                   */
                  hasAiEmployee={data.open.assignedAiAgentId !== null}
                  greeting={data.greeting}
                  colleagues={data.colleagues}
                  /*
                   * ⚠ `CLOSED` is the only status that means resolved. `OPEN`
                   *   and `WAITING` are both live - and `WAITING` most of all,
                   *   since somebody is waiting for a reply.
                   */
                  resolved={data.open.status === 'CLOSED'}
                />
              )}
              {/* What it is, and the one-click override (`INBOX_RELEVANCE`). */}
              {relevance ? (
                <RelevanceControl
                  conversationId={data.open.id}
                  tag={relevanceTag(data.open)}
                  override={relevanceOverride(data.open)}
                />
              ) : null}
            </div>
          </>
        )}
        <div className={styles.chatBody}>
          <div className={styles.conversationPane}>
            {data.open === null && clear ? (
              <ClearQueuePane clear={clear} />
            ) : data.open === null && data.missing === null && data.rows !== null ? (
              /* Nothing picked yet, or Esc closed it: pick one, as WhatsApp asks. */
              <NothingOpen />
            ) : data.open === null ? (
              <p className={styles.note} data-testid="inbox-nothing-open">
                {data.missing === 'unavailable'
                  ? t('open.notAvailable')
                  : data.missing === 'failed'
                    ? t('open.openFailed')
                    : t('open.unavailable')}
              </p>
            ) : (
              <>
                {/* Renders nothing: Esc closes this conversation (see `InboxEscape`). */}
                <InboxEscape conversationId={data.open.id} />
                {/*
                  Renders nothing: opening it reads it, for this person, once
                  per open. The list re-renders only if its row was unread.
                */}
                <MarkReadOnOpen
                  conversationId={data.open.id}
                  readState={openReadState(data.open)}
                />
                {/*
                  ════════════════════════════════════════════════════════
                  ★★ THE STREAM STREAMS. Omer: "I want it to feel instant."
                  ════════════════════════════════════════════════════════
                  It waited for the whole page before; now the frame, the
                  queue, the header and the composer paint, and the stream
                  - with the Copilot's strip under it and the pin to its
                  latest message - arrives when its read does.

                  ★ Keyed by the conversation, so opening another one shows
                    the skeleton again rather than the last one's messages
                    under the new one's name.
                */}
                {data.detail ? (
                  <Suspense key={data.open.id} fallback={<StreamSkeleton />}>
                    <ConversationStream
                      detail={data.detail}
                      conversationId={data.open.id}
                      channel={data.open.channel}
                    />
                  </Suspense>
                ) : null}

                {/*
                  ⚠⚠ THE ONE CONTROL ON THIS PROJECT WHOSE PURPOSE IS TO BE PRESSED.
                  It sends a message to a real person on a tenant whose WhatsApp
                  channel reaches real handsets, and this platform has no undo
                  anywhere. No automated run presses it; no human presses it on dev
                  until Omer has said so.

                  Outside the boundary: it needs nothing from the second round,
                  so it is there to type into before the messages are.
                */}
                <Composer
                  conversationId={data.open.id}
                  channelName={channelName(data.open.channel, channelNames)}
                  accountName={channelAccountName(data.open)}
                  channel={data.open.channel}
                  /* What may be sent now (B7): free, a template only, or nothing. */
                  replyWindow={data.open.replyWindow}
                  customerName={data.open.customerName}
                  resolved={data.open.status === 'CLOSED'}
                  /* Imported history replies through the live conversation (night item 2). */
                  imported={isImported(data.open)}
                />
              </>
            )}
          </div>
          {/*
            ★★ THE WALL IS DRAWN ONLY BESIDE AN OPEN CONVERSATION (Omer,
            2026-10-07): with none - nothing picked, or Esc closed it, or a
            clear queue (02b) - there is no customer for it to know about,
            so it is not rendered at all and the pane takes its width, as
            WhatsApp does. A question not about a customer is the separate
            Copilot proposal, not this panel.
          */}
          {data.open === null ? null : (
            <CopilotPanel
              userId={data.meId}
              className={styles.contextColumn}
              label={t('context.label')}
            >
              {/*
                02's wall: a fixed 45px header, the scrolling body, and the
                pinned "Ask Copilot anything…". Only the body waits for the
                second round; the other two paint with the frame.

                ★ The provider draws nothing: it holds the AI's steps, read
                  once and updated by event, for the header's "Working on
                  this" and the body's "What it did" alike. Keyed, so the
                  next conversation starts from its own read.
              */}
              <ActivityProvider key={data.open.id} conversationId={data.open.id}>
                <WallHeader
                  conversationId={data.open.id}
                  /*
                   * "stop" is Stop AI, so only where the AI answers: an AI
                   * employee bound, and no person has taken over.
                   */
                  aiDriving={data.open.assignedAiAgentId !== null && !data.open.isHandedOver}
                />
                <div className={styles.copilotBody}>
                  {/* The conversation's tags and the picker (Backend feat/tags); keyed, so each opens with its own. */}
                  <WallTags
                    key={data.open.id}
                    conversationId={data.open.id}
                    initial={tagsOf(data.open.tags)}
                    workspace={tags}
                  />
                  {/* The customer's orders and timeline: read once, by the full render (`Carried`). */}
                  <Carried name={`wall:${data.open.id}`}>
                    {live ? undefined : data.detail ? (
                      <Suspense
                        key={data.open.id}
                        // The wall's shape, light on the dark: an answer card, then the thread.
                        fallback={
                          <div data-testid="copilot-skeleton">
                            <SkeletonCards
                              label={common('loading')}
                              tone="light"
                              count={1}
                              columns={1}
                              height={140}
                            />
                            <SkeletonBubbles label={common('loading')} tone="light" count={3} />
                          </div>
                        }
                      >
                        <CopilotWall
                          detail={data.detail}
                          conversation={{
                            id: data.open.id,
                            contactId: data.open.contactId,
                            customerName: data.open.customerName,
                            channel: data.open.channel,
                          }}
                        />
                      </Suspense>
                    ) : null}
                  </Carried>
                </div>
                {/* Keyed: a question half-typed about one person is not asked about the next. */}
                <AskCopilot key={data.open.id} conversationId={data.open.id} />
              </ActivityProvider>
            </CopilotPanel>
          )}
        </div>

        {/*
          ★★ THE CLICK'S ANSWER, BEFORE THE SERVER'S. Over the panel: the
          clicked row's name and the stream's skeleton, from the moment of the
          click until the new page lands. Renders nothing otherwise.
        */}
        <PendingPane openId={data.open?.id ?? null} />
      </section>
    </div>
  );
}
