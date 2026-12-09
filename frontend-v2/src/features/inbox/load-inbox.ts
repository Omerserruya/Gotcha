import 'server-only';

import {
  DEFAULT_INBOX_VIEW,
  shownView,
  viewQuery,
  withRelevance,
  type InboxView,
  type QueueChannelFilter,
  type InboxPeriod,
} from './inbox-views';
import { isApiError } from '@/api/client/api-error';
import { loadMe } from '@/api/client/load-me';
import { serverApi } from '@/api/client/server-api';
import {
  autoGreetingSchema,
  colleagueListSchema,
  conversationRowSchema,
  conversationRowsSchema,
  messageSchema,
  transferableTo,
  type Colleague,
  type ConversationRow,
  type InboxMessage,
} from '@/api/contracts/inbox';
import type { CustomerTimeline } from '@/api/contracts/customer-detail';
import {
  commerceContextSchema,
  type CommerceContextResponse,
} from '@/api/contracts/customer-orders';
import { isSoleHuman } from '@/api/contracts/identity';
import { customerEndpoints, inboxEndpoints } from '@/api/endpoints/registry';
import { logger } from '@/observability/logger';

import { readNewestMessages } from './newest-messages';
import { z } from 'zod';

/**
 * What screen 02 reads.
 *
 * ════════════════════════════════════════════════════════════════════════════
 * ★★ FOUR PANELS, FOUR INDEPENDENT FAILURES
 * ════════════════════════════════════════════════════════════════════════════
 * The design's premise is *"conversation, commerce context, AI execution and
 * customer identity as PEERS in one view, not a chat window with a sidebar
 * bolted on"*. Peers fail independently: a commerce read that 403s because
 * this agent lacks `customer:commerce:read` must not blank the conversation
 * they were sent here to answer.
 *
 * So every read degrades on its own and `null` everywhere means **we could
 * not read it**, never "there is none".
 *
 * ── AND THE ORDER IS FORCED, NOT PREFERRED ──
 * The queue lands first because the open conversation supplies the contact
 * id for the identity read and its own id for the commerce read. Same shape
 * as 04b's timeline-then-brief: the key comes out of the previous answer.
 */
export const QUEUE_CAP = 50;

/**
 * ★ THE KEYSET SHAPE, AND `hasMore` IS LOAD-BEARING ON SCREEN.
 *
 * Passing `cursor` switches the route from offset to keyset - ordered
 * `{ lastMessageAt: desc, nulls: last }` with a `(timestamp, id)` tiebreak,
 * so a new message between pages no longer skips a row.
 *
 * `hasMore` is not only a button state: undated rows sort **last**, so only
 * on the final page can the screen say "these are the undated ones" about
 * the queue rather than about the page. See `ConversationList`.
 */
const queuePageSchema = z.object({
  data: conversationRowsSchema,
  page: z.object({
    limit: z.number().default(0),
    hasMore: z.boolean(),
    nextCursor: z.string().nullable(),
  }),
  /**
   * ════════════════════════════════════════════════════════════════════════
   * ★★ OPTIONAL, AND ABSENT IS NOT ZERO
   * ════════════════════════════════════════════════════════════════════════
   * How many conversations in THIS VIEW have no `lastMessageAt` - scoped to
   * the caller's filters including the visibility clause, and deliberately
   * **cursor-blind**, so it does not shrink as somebody pages.
   *
   * Three states, and the third is the point:
   *
   *   a number   the count for this view
   *   0          the writers are behaving, and somebody looked
   *   undefined  **the running service predates the count.** Nobody looked.
   *
   * `.optional()` and never `.default(0)`. A default would have the screen
   * assert *"no undated conversations"* on a service that cannot answer the
   * question - the reassuring-direction failure, on the one instrument built
   * to detect a problem that is otherwise invisible. **The instrument would
   * report all-clear because it is not there.**
   *
   * This is the second time today this exact group has hidden the thing it
   * exists to show: first because nulls sort last and the group was empty
   * until the final page, now because the field is absent on a service
   * older than it.
   */
  undatedCount: z.number().optional(),
  /**
   * The whole view's size, visibility applied, on every page (Backend
   * 7b12ac06) - the header's number, not the rows loaded. For the queue it is
   * Home's "waiting" number. Optional for the same reason as above: a service
   * older than it sends none, and then the header counts what is here.
   */
  viewTotal: z.number().int().nonnegative().optional(),
});

/**
 * Exported so the schema itself can be tested.
 *
 * ★ THE COMPONENT TESTS CANNOT SEE THIS. They pass `undatedCount` straight
 * into the component, so `.optional()` versus `.default(0)` is invisible to
 * them - a mutation swapping the two passed every one of them. The
 * distinction lives in the parse and has to be asserted there.
 *
 * Same shape as a test double being more forgiving than the real thing: the
 * stand-in was built from what the author believed the contract said, so it
 * could not disagree with the author.
 */
export const queuePageSchemaForTests = queuePageSchema;

/**
 * Everything about the OPEN conversation - the second round.
 *
 * ════════════════════════════════════════════════════════════════════════════
 * ★★ A PROMISE ON `InboxData`, NOT A FIELD THE PAGE WAITS FOR
 * ════════════════════════════════════════════════════════════════════════════
 * Omer: *"Why does it take time to load each conversation?"* The page awaited
 * this round before painting anything, so a click showed nothing until the
 * slowest of four reads returned. It is started here - it runs while the page
 * renders - and read inside `<Suspense>`: the frame, the queue and the header
 * paint at once, and the conversation streams in when it is ready.
 *
 * ★ It never rejects. Each read catches its own failure, as before, so a
 *   boundary reading it can never fall into an error page over one panel.
 */
export interface ConversationDetail {
  readonly messages: readonly InboxMessage[] | null;
  readonly timeline: CustomerTimeline | null;
  readonly orders: CommerceContextResponse | null;
  /*
   * ⚠ NO SUGGESTIONS HERE. This promise is re-run on every `router.refresh()`
   *   - a delivery change, a new message - and Omer's rule is one read on
   *   open, then only the realtime event or "Try again". The wall's
   *   `SuggestionCarousel` reads them itself.
   */
}

export interface InboxData {
  readonly rows: readonly ConversationRow[] | null;
  /** More pages exist. `false` when the read failed - we claim nothing. */
  readonly hasMore: boolean;
  readonly nextCursor: string | null;
  /**
   * Undated conversations in this view, or `undefined` when the service
   * cannot answer. Never zero by default - see the schema.
   */
  readonly undatedCount: number | undefined;
  /** The view's size from the route; `undefined` on a service that predates it. */
  readonly viewTotal: number | undefined;
  readonly open: ConversationRow | null;
  /**
   * `?c=` named a conversation and it could not be opened: `unavailable`
   * (404/403 - gone, or not this person's to see), `failed` (any other
   * error). `null` when nothing was asked for, or it opened.
   */
  readonly missing: 'unavailable' | 'failed' | null;
  /** `null` when nothing is open. See `ConversationDetail`. */
  readonly detail: Promise<ConversationDetail> | null;
  /** `User.id` of the person looking, or `null` when we could not read it. */
  readonly meId: string | null;
  /** Their role (`ADMIN`, `AGENT`, …), or `null` when we could not read it. */
  readonly role: string | null;
  /** A one-person workspace (`/auth/me`'s `workspace.soleHuman`); `false` when unread. */
  readonly soleHuman: boolean;
  /** Active colleagues this viewer may transfer to. Never includes them. */
  readonly colleagues: readonly { readonly id: string; readonly name: string }[];
  /**
   * Does the workspace have an auto-greeting? `null` = we could not ask.
   * The read is ADMIN-only, so `null` is the ordinary answer for an agent.
   */
  readonly greeting: boolean | null;
}

/**
 * One page of a view's queue. `null` when the view has no query (an unknown
 * viewer's "mine") or the read failed - the list then says it could not read.
 * Shared by the full render and the live re-read, so both ask the route the
 * same question.
 */
function readQueue(
  api: ReturnType<typeof serverApi>,
  query: Record<string, string> | null,
  {
    channelParam,
    search,
    period,
    cursor,
  }: {
    readonly channelParam: string;
    readonly search: string | null;
    readonly period: InboxPeriod | null;
    readonly cursor: string | undefined;
  },
) {
  return (
  query === null
    ? Promise.resolve(null)
    : api
        .get({
          endpoint: inboxEndpoints.list(),
          payload: queuePageSchema,
          // `data` sits beside `page` - checked, not assumed.
          raw: true,
          /*
           * ★ KEYSET, NOT OFFSET. `cursor` switches the route over; the first
           * page passes an empty one, which the route treats as keyset-from-the-
           * start rather than falling back to `skip`.
           *
           * Offset on a recency ordering shows a duplicate and silently skips a
           * row when a new message arrives between pages - somebody waiting who
           * never appears. That is why this waited for the keyset rather than
           * scrolling on offset.
           */
          query: {
            ...query,
            ...(channelParam === '' ? {} : { channel: channelParam }),
            ...(search === null || search === '' ? {} : { search }),
            ...(period?.from ? { from: period.from } : {}),
            ...(period?.to ? { to: period.to } : {}),
            limit: QUEUE_CAP,
            cursor: cursor ?? '',
            /*
             * The view's whole count for the header (Backend c469c91a): a
             * keyset request carries it only when asked, so the FIRST page -
             * the one whose header shows it - asks; a later page does not
             * pay a full count nobody reads.
             */
            ...(cursor ? {} : { total: '1' }),
          },
        })
        .catch((cause: unknown) => {
          logger.warn('inbox.queue_failed', { cause });
          return null;
        });
  );
}

export async function loadInbox(
  conversationId?: string,
  cursor?: string,
  view: InboxView = DEFAULT_INBOX_VIEW,
  /**
   * `null` is "All". Sent as the route's own `channel` filter. The website
   * sends one; the phone may send several (`a,b`), which the route reads as
   * any of them. An empty list is "All" too.
   */
  channel: QueueChannelFilter | readonly QueueChannelFilter[] | null = null,
  /** The period, as the route's own `from` / `to` (workspace days, `to` inclusive). */
  period: InboxPeriod | null = null,
  /**
   * Was the view named in the address? The DEFAULT "mine" with an unknown
   * viewer is read as "Active" (`shownView`); a named one is read as named.
   */
  explicit = true,
  /**
   * The phone's search field: the route's own `search`, which matches the
   * customer's name or handle. `null` (and the website, which has no field)
   * sends none.
   */
  search: string | null = null,
  /**
   * Each view's query. The website's is `viewQuery`; the phone passes
   * `phoneViewQuery`, whose "mine" leaves out what was resolved.
   */
  queryOf: (view: InboxView, meId: string | null) => Record<string, string> | null = viewQuery,
): Promise<InboxData> {
  const api = serverApi();
  const channelParam =
    channel === null ? '' : typeof channel === 'string' ? channel : channel.join(',');

  /*
   * ═════════════════════════════════════════════════════════════════════════
   * ⚠⚠ THIS WAS THREE ROUNDS DEEP AND ONLY TWO OF THEM WERE NECESSARY
   * ═════════════════════════════════════════════════════════════════════════
   * Measured 2026-10-01: the inbox's time-to-first-byte is 738 ms against a
   * 317 ms floor for a page with little data - **420 ms of fetching**, with
   * zero API calls from the browser. All of it is this function.
   *
   * `queue` was awaited ALONE, then `me`/`colleagues`/`greeting` waited behind
   * it - and **none of those three reads anything from the queue.** They sat
   * one full server-to-server round trip behind a result they do not use.
   *
   * ★ THE SECOND ROUND BELOW IS GENUINELY DEPENDENT AND STAYS. `open` is
   *   chosen from the queue's rows, and a conversation's messages cannot be
   *   fetched before knowing which conversation. That dependency is real;
   *   this one was not.
   *
   * ★ SAFE TO MERGE BECAUSE EVERY CALL CATCHES ITS OWN FAILURE. All four
   *   resolve - `queue` to null, `me` to null, `colleagues` to [], `greeting`
   *   to null - so a `Promise.all` over them cannot reject, and each degraded
   *   value still means exactly what it meant before.
   *
   * ⚠ `load-inbox.test.ts` asserts that all four are IN FLIGHT before any
   *   settles. Every other test of this function passes either way, because
   *   the data is identical - only the order is the fix, so only a test about
   *   order protects it.
   */
  /*
   * The viewer, started first because ONE view needs it to build its query.
   */
  const viewerRead = loadMe()
    .then((it) => ({ id: it.user.id, role: it.user.role ?? null, soleHuman: isSoleHuman(it) }))
    .catch((cause: unknown) => {
      logger.warn('inbox.me_failed', { cause });
      return null;
    });
  const meRead = viewerRead.then((viewer) => viewer?.id ?? null);
  const soleHumanRead = viewerRead.then((viewer) => viewer?.soleHuman ?? false);

  /*
   * ════════════════════════════════════════════════════════════════════════
   * ⚠ `mine` IS THE ONE VIEW WITH A REAL DEPENDENCY, AND ONLY IT WAITS
   * ════════════════════════════════════════════════════════════════════════
   * "Assigned to me" needs `assignedAgentId=<the viewer's platform id>`, and
   * only `/auth/me` knows it. So for that view the queue chains off `meRead`.
   * Every other view starts its queue immediately - four reads in flight,
   * exactly as `load-inbox.test.ts` asserts.
   *
   * ★ `colleagues` and `greeting` run alongside `me` either way: neither reads
   *   the queue, so there is still no extra round for them.
   */
  const fetchQueue = (query: Record<string, string> | null) =>
    readQueue(api, query, { channelParam, search, period, cursor });

  const queueRead =
    view === 'mine'
      ? /*
         * ★ The bare inbox already waits for `me`, so it learns here, at no
         *   extra round, whether the workspace is one person - and then
         *   shows "Open" (`shownView`). A named view is redirected by the page.
         */
        Promise.all([meRead, soleHumanRead]).then(([id, solo]) =>
          fetchQueue(queryOf(shownView(view, explicit, id !== null, solo), id)),
        )
      : fetchQueue(queryOf(view, null));

  const [queue, viewerMe, colleagues, greeting] = await Promise.all([
    queueRead,
    viewerRead,
    api
      .get({ endpoint: inboxEndpoints.agents(), payload: colleagueListSchema })
      .catch((cause: unknown) => {
        logger.warn('inbox.colleagues_failed', { cause });
        return [] as Colleague[];
      }),
    api
      .get({ endpoint: inboxEndpoints.autoGreeting(), payload: autoGreetingSchema })
      /*
       * A template that is present and non-empty. The route answers
       * `{ template: "" }` for "none configured", so the empty string is a
       * real answer and not a missing one.
       */
      .then((it) => it.template.trim() !== '')
      .catch((cause: unknown) => {
        // 403 for anybody who is not an ADMIN, which is most of the people
        // who will press "take control". Not logged as a warning-worthy
        // failure, because it is the expected answer.
        logger.debug?.('inbox.greeting_unreadable', { cause });
        return null;
      }),
  ]);

  const rows = queue?.data ?? null;

  /*
   * The conversation to show. An explicit id wins; otherwise the first row
   * the queue gave us - and NOT the first undated one, which has no claim to
   * being most recent.
   */
  /*
   * ★ NOTHING OPEN UNTIL ONE IS PICKED (Omer, 2026-10-06: "much like
   *   WhatsApp"). No `?c=` is the pane that says to pick one - which is also
   *   where Esc lands - not the first row opened on the reader's behalf.
   */
  const listed = (conversationId ? rows?.find((r) => r.id === conversationId) : null) ?? null;

  /*
   * ★★ A LINK OPENS ITS CONVERSATION, WHATEVER THE VIEW. Cmd-K, a
   *   notification and Approvals all link `?c=` to a conversation that may
   *   not be in this view's page of rows. It is read by id, rather than
   *   "Nothing is open" with the id in the address bar.
   */
  const direct = conversationId && !listed ? await openById(conversationId) : null;
  const open = listed ?? (direct && 'row' in direct ? direct.row : null);
  const missing = direct && 'missing' in direct ? direct.missing : null;

  const paging = {
    // A failed read claims nothing about what else exists.
    hasMore: queue?.page.hasMore ?? false,
    nextCursor: queue?.page.nextCursor ?? null,
    /*
     * `?? undefined` and never `?? 0`. A failed read and a service that
     * cannot count are the same fact here - nobody looked - and both must
     * stay distinguishable from a service that looked and found none.
     */
    undatedCount: queue?.undatedCount,
    viewTotal: queue?.viewTotal,
  };

  /*
   * ★ WHO IS LOOKING, WHO THEY CAN HAND IT TO, AND WHETHER THE CUSTOMER GETS
   *   A MESSAGE. All three degrade to "we do not know" rather than to a
   *   confident answer, and each one is a different question:
   *
   *     meId      null → nothing is "mine", so no transfer control is drawn.
   *                      Withholding a control on an unknown is right here:
   *                      the route would 403 anyway.
   *     colleagues empty → the transfer control is not drawn at all. A select
   *                      with no options is a control that cannot be used.
   *     greeting  null → the hedged sentence. NOT `false`, which would
   *                      promise the customer hears nothing.
   */

  const me = viewerMe?.id ?? null;
  const viewer = {
    meId: me,
    /*
     * The viewer's role, for the queue's menu: Delete is ADMIN-only on the
     * route (`role !== "ADMIN" && !== "SYSTEM_ADMIN"` → 403), and so is
     * reassigning a conversation somebody else holds. `null` when unread.
     */
    role: viewerMe?.role ?? null,
    /** One person in the workspace (`isSoleHuman`); `false` when `me` is unread. */
    soleHuman: viewerMe?.soleHuman ?? false,
    colleagues: transferableTo(colleagues, me),
    greeting,
  };

  // ★ Started, not awaited: it runs while the page renders. See `ConversationDetail`.
  return {
    rows,
    ...paging,
    ...viewer,
    open,
    missing,
    detail: open ? loadConversation(open.id) : null,
  };
}

/**
 * What a live re-read keeps from the full render: who is looking, who they
 * can hand a conversation to, and whether the workspace greets. A message
 * changes none of them; the full render (a navigation, a reconnect, a tab
 * shown again) reads them fresh.
 */
export type CarriedViewer = Pick<
  InboxData,
  'meId' | 'role' | 'soleHuman' | 'colleagues' | 'greeting'
>;

/**
 * ════════════════════════════════════════════════════════════════════════════
 * ★★ THE LIVE RE-READ: WHAT A MESSAGE CAN CHANGE, AND NOTHING ELSE
 * ════════════════════════════════════════════════════════════════════════════
 * Prod 09.12: every realtime event re-ran the whole render - about 20 reads at
 * once, keyed on one IP - and the gateway's burst refused `/auth/me`. This is
 * `loadInbox` for an event: the queue (its rows carry assignment, status, the
 * reply window, unread and the preview), the open conversation (from that
 * page of rows, or by id when it is not on it) and its messages. One to three
 * reads.
 *
 * ★ The viewer is CARRIED (`CarriedViewer`), not re-read: "mine" asks the
 *   route with the carried id, as the full render would have.
 *
 * ⚠ `detail` holds the messages only - `orders` and `timeline` are null. The
 *   panels that read them (the orders chip, the wall) are carried from the
 *   full render and not drawn from this read; see `inbox-body`.
 */
export async function loadInboxLive(
  conversationId: string | undefined,
  cursor: string | undefined,
  view: InboxView,
  channel: QueueChannelFilter | null,
  period: InboxPeriod | null,
  explicit: boolean,
  queryOf: (view: InboxView, meId: string | null) => Record<string, string> | null,
  viewer: CarriedViewer,
): Promise<InboxData> {
  const api = serverApi();
  const query =
    view === 'mine'
      ? queryOf(shownView(view, explicit, viewer.meId !== null, viewer.soleHuman), viewer.meId)
      : queryOf(view, null);
  const queue = await readQueue(api, query, {
    channelParam: channel ?? '',
    search: null,
    period,
    cursor,
  });
  const rows = queue?.data ?? null;
  const listed = (conversationId ? rows?.find((r) => r.id === conversationId) : null) ?? null;
  const direct = conversationId && !listed ? await openById(conversationId) : null;
  const open = listed ?? (direct && 'row' in direct ? direct.row : null);
  return {
    rows,
    hasMore: queue?.page.hasMore ?? false,
    nextCursor: queue?.page.nextCursor ?? null,
    undatedCount: queue?.undatedCount,
    viewTotal: queue?.viewTotal,
    ...viewer,
    open,
    missing: direct && 'missing' in direct ? direct.missing : null,
    detail: open ? loadMessagesOnly(open.id) : null,
  };
}

/** The live re-read's second round: the messages, and nothing the carried panels read. */
async function loadMessagesOnly(conversationId: string): Promise<ConversationDetail> {
  const messages = await readNewestMessages(serverApi(), conversationId, messageSchema).catch(
    (cause: unknown) => {
      logger.warn('inbox.stream_failed', { cause });
      return null;
    },
  );
  return { messages, timeline: null, orders: null };
}

/** One conversation by id, for a link from outside the current view. Never rejects. */
async function openById(
  conversationId: string,
): Promise<{ readonly row: ConversationRow } | { readonly missing: 'unavailable' | 'failed' }> {
  try {
    const row = await serverApi().get({
      endpoint: inboxEndpoints.conversation(conversationId),
      payload: conversationRowSchema,
    });
    return { row };
  } catch (cause) {
    if (isApiError(cause) && (cause.status === 404 || cause.status === 403)) {
      return { missing: 'unavailable' };
    }
    logger.warn('inbox.open_by_id_failed', { cause });
    return { missing: 'failed' };
  }
}

/** The second round, for one conversation. Never rejects. */
export async function loadConversation(conversationId: string): Promise<ConversationDetail> {
  const api = serverApi();
  const open = { id: conversationId };
  const [messages, timeline, orders] = await Promise.all([
    readNewestMessages(api, open.id, messageSchema).catch((cause: unknown) => {
      logger.warn('inbox.stream_failed', { cause });
      return null;
    }),
    /*
     * ★★ NOT READ, AND NOT BECAUSE IT FAILED.
     *
     * The identity reads are keyed on a CONTACT id. `Conversation` has none
     * - it carries `customerExternalId` and `channel`, the handle this
     * conversation arrived on. `resolveContactByChannelId` exists as a
     * shared function used by two services and **is not routed as a GET**,
     * so there is nothing to call.
     *
     * `null` here therefore means "no contact id to try", and
     * `IdentityPanel` falls back to the conversation's own handle with a
     * caption saying so. It does not mean a read failed, and the panel does
     * not render a failure.
     */
    Promise.resolve(null as CustomerTimeline | null),
    /*
     * ★★ 04d's PANEL, NOT A SECOND ONE.
     *
     * Same endpoint, same contract, same eight states, keyed on the open
     * conversation instead of one resolved from a timeline. A second
     * commerce contract would be two answers to a question about money,
     * both rendered confidently, to the same person on the same afternoon.
     */
    api
      .get({
        endpoint: customerEndpoints.orders(open.id),
        payload: commerceContextSchema,
        // The union arrives unenveloped as `{ state, data }`.
        raw: true,
      })
      .catch((cause: unknown) => {
        logger.warn('inbox.orders_failed', { cause });
        return null;
      }),
  ]);

  return { messages, timeline, orders };
}

/**
 * One person's open conversations for Home's "Needs you" card (Omer,
 * 2026-11-15): the first `limit` rows of the inbox's own `open` view, newest
 * first, and the view's whole size - the number the inbox's header and the
 * rail show, from the same predicate, so Home and Inbox cannot disagree.
 *
 * `rows: null` when the list could not be read; `total` is `undefined` on a
 * service that sends no `viewTotal` - absent, never 0.
 */
export async function loadOpenConversations(
  limit: number,
  /** `INBOX_RELEVANCE`: leave out what is personal, a notice or marketing, as the inbox's "Open" does. */
  relevance = false,
): Promise<{
  readonly rows: readonly ConversationRow[] | null;
  readonly total: number | undefined;
}> {
  return serverApi()
    .get({
      endpoint: inboxEndpoints.list(),
      payload: queuePageSchema,
      raw: true,
      query: {
        ...withRelevance(viewQuery, relevance)('open', null),
        limit,
        cursor: '',
        total: '1',
      },
    })
    .then((page) => ({ rows: page.data, total: page.viewTotal }))
    .catch((cause: unknown) => {
      logger.warn('home.open_failed', { cause });
      return { rows: null, total: undefined };
    });
}
