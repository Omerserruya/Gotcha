import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * How many server round trips one inbox page costs.
 *
 * ════════════════════════════════════════════════════════════════════════════
 * ⚠⚠ THIS FILE EXISTS TO STOP THE WATERFALL COMING BACK
 * ════════════════════════════════════════════════════════════════════════════
 * Measured 2026-10-01: the inbox's TTFB was 738 ms against a 317 ms floor -
 * 420 ms of fetching, with ZERO API calls from the browser. The cause was
 * three sequential rounds where two would do: `queue` was awaited alone, and
 * `me`/`colleagues`/`greeting` waited behind a result none of them reads.
 *
 * ★ EVERY OTHER TEST HERE PASSES WHETHER THE CALLS ARE SERIAL OR PARALLEL.
 *   They assert the data, and the data is identical either way. Only the
 *   ORDER is the fix, so only a test about order can protect it - otherwise
 *   the next person to add a read awaits it and nothing goes red.
 */
const get = vi.hoisted(() => vi.fn());
vi.mock('@/api/client/server-api', () => ({ serverApi: () => ({ get }) }));
vi.mock('server-only', () => ({}));

/** A promise this test decides when to settle, per endpoint path. */
const pending = new Map<string, (value: unknown) => void>();

const pathOf = (args: { endpoint: { path: string } }) => args.endpoint.path;

beforeEach(() => {
  pending.clear();
  get.mockReset().mockImplementation((args: { endpoint: { path: string } }) => {
    const path = pathOf(args);
    return new Promise((resolve) => pending.set(path, resolve));
  });
});

/** Lets every already-scheduled microtask run, without settling anything. */
const settleMicrotasks = async () => {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
};

const requested = () => [...pending.keys()];

describe('⚠⚠ two rounds, and the first one is four calls wide', () => {
  it('★★ asks for the queue, the viewer, colleagues and the greeting TOGETHER', async () => {
    /*
     * ════════════════════════════════════════════════════════════════════════
     * THE ASSERTION THE FIX NEEDS: ALL FOUR ARE IN FLIGHT BEFORE ANY RESOLVES
     * ════════════════════════════════════════════════════════════════════════
     * If `queue` is awaited alone, the other three are not requested until it
     * settles - and nothing here settles it. So a serial implementation shows
     * exactly one request and fails this line.
     */
    const { loadInbox } = await import('./load-inbox');
    void loadInbox(undefined, undefined, 'queue');
    await settleMicrotasks();

    const paths = requested();
    expect(paths).toHaveLength(4);
    expect(paths.some((p) => p.includes('/conversations'))).toBe(true);
    expect(paths.some((p) => p.includes('/auth/me'))).toBe(true);
    expect(paths.some((p) => p.includes('/agents'))).toBe(true);
    expect(paths.some((p) => p.includes('auto-greeting'))).toBe(true);
  });

  it('⚠⚠ and does NOT ask for a conversation before it knows which one', async () => {
    /*
     * ★ The second round's dependency is REAL and must stay. `open` is chosen
     *   from the queue's rows, and messages cannot be fetched for a
     *   conversation nobody has picked yet. Collapsing this one would be a
     *   different bug wearing the same fix.
     */
    const { loadInbox } = await import('./load-inbox');
    void loadInbox(undefined, undefined, 'queue');
    await settleMicrotasks();

    expect(requested().some((p) => p.includes('/messages'))).toBe(false);
  });
});

describe('⚠⚠ the view reaches the route', () => {
  const queueCall = () =>
    get.mock.calls.find((c) => pathOf(c[0]).endsWith('/conversations'))?.[0] as
      { query: Record<string, string> } | undefined;

  it('★★ Resolved sends status=CLOSED to the list route', async () => {
    const { loadInbox } = await import('./load-inbox');
    void loadInbox(undefined, undefined, 'resolved');
    await settleMicrotasks();
    expect(queueCall()?.query).toMatchObject({ status: 'CLOSED' });
  });

  it('★ and the default view still starts all four reads at once', async () => {
    // The waterfall fix must survive the view being threaded through.
    const { loadInbox } = await import('./load-inbox');
    void loadInbox(undefined, undefined, 'active');
    await settleMicrotasks();
    expect(requested()).toHaveLength(4);
  });

  it('⚠⚠ Assigned to me WAITS for the viewer - the one real dependency', async () => {
    /*
     * ★ `mine` needs `assignedAgentId=<me>`, which only `/auth/me` knows. So
     *   for this view, and no other, the list is not requested until `me`
     *   answers. Asserted as ABSENT first and PRESENT after - a list fired
     *   early would carry no assignee and be the original bug.
     */
    const { loadInbox } = await import('./load-inbox');
    void loadInbox(undefined, undefined, 'mine');
    await settleMicrotasks();

    expect(requested().some((p) => p.endsWith('/conversations'))).toBe(false);

    const meKey = requested().find((p) => p.includes('/auth/me'))!;
    pending.get(meKey)!({ user: { id: 'u7' } });
    await settleMicrotasks();

    expect(queueCall()?.query).toMatchObject({ assignedAgentId: 'u7' });
  });

  it('★★ the DEFAULT "mine" with the viewer unknown reads "Active" - a list, not a failure', async () => {
    const { loadInbox } = await import('./load-inbox');
    const { viewQuery } = await import('./inbox-views');
    void loadInbox(undefined, undefined, 'mine', null, null, false);
    await settleMicrotasks();
    const meKey = requested().find((p) => p.includes('/auth/me'))!;
    pending.get(meKey)!({});
    await settleMicrotasks();
    expect(queueCall()?.query).toMatchObject(viewQuery('active', null)!);
    expect(queueCall()?.query).not.toHaveProperty('assignedAgentId');
  });

  it('⚠ a NAMED ?view=mine with the viewer unknown asks for no list - it says it could not read', async () => {
    const { loadInbox } = await import('./load-inbox');
    void loadInbox(undefined, undefined, 'mine', null, null, true);
    await settleMicrotasks();
    const meKey = requested().find((p) => p.includes('/auth/me'))!;
    pending.get(meKey)!({});
    await settleMicrotasks();
    expect(requested().some((p) => p.endsWith('/conversations'))).toBe(false);
  });

  it('★★ a channel filter reaches the route as its own `channel`', async () => {
    const { loadInbox } = await import('./load-inbox');
    void loadInbox(undefined, undefined, 'resolved', 'INSTAGRAM');
    await settleMicrotasks();
    expect(queueCall()?.query).toMatchObject({ status: 'CLOSED', channel: 'INSTAGRAM' });
  });

  it('⚠ and "All" sends no channel at all, not an empty one', async () => {
    const { loadInbox } = await import('./load-inbox');
    void loadInbox(undefined, undefined, 'queue', null);
    await settleMicrotasks();
    expect(queueCall()?.query).not.toHaveProperty('channel');
  });

  it('★ a period reaches the route as its own `from` / `to`', async () => {
    const { loadInbox } = await import('./load-inbox');
    void loadInbox(undefined, undefined, 'queue', null, { from: '2026-09-01', to: '2026-09-30' });
    await settleMicrotasks();
    expect(queueCall()?.query).toMatchObject({ from: '2026-09-01', to: '2026-09-30' });
  });

  it('★ the first page asks for the view’s total (the header’s count); a later page does not', async () => {
    const { loadInbox } = await import('./load-inbox');
    void loadInbox(undefined, undefined, 'all', null);
    await settleMicrotasks();
    expect(queueCall()?.query).toMatchObject({ total: '1' });
  });

  it('…and a page past the first, by its cursor, sends no `total`', async () => {
    const { loadInbox } = await import('./load-inbox');
    void loadInbox(undefined, 'k2', 'all', null);
    await settleMicrotasks();
    expect(queueCall()?.query).not.toHaveProperty('total');
  });

  it('an open end is not sent', async () => {
    const { loadInbox } = await import('./load-inbox');
    void loadInbox(undefined, undefined, 'queue', null, { from: '2026-09-01', to: null });
    await settleMicrotasks();
    expect(queueCall()?.query).toMatchObject({ from: '2026-09-01' });
    expect(queueCall()?.query).not.toHaveProperty('to');
  });
});

describe('★★ the page does not wait for the conversation - the second round is a promise', () => {
  it('⚠⚠ loadInbox resolves while the conversation’s own reads are still in flight', async () => {
    /*
     * Omer: "why does it take time to load each conversation". The page awaited
     * messages, timeline, orders and the Copilot before painting anything.
     * Round one settles here; round two is left unanswered on purpose.
     */
    const { loadInbox } = await import('./load-inbox');
    const result = loadInbox('c1', undefined, 'queue');
    await settleMicrotasks();
    for (const key of requested()) {
      const answer = pending.get(key)!;
      if (key.endsWith('/conversations'))
        answer({
          data: [{ id: 'c1', status: 'OPEN' }],
          page: { hasMore: false, nextCursor: null },
        });
      else if (key.includes('/auth/me')) answer({ user: { id: 'u1' } });
      else if (key.includes('auto-greeting')) answer({ template: '' });
      else answer([]);
    }
    const shell = await result;
    expect(shell.open?.id).toBe('c1');
    expect(shell.detail).toBeInstanceOf(Promise);
    // The stream was asked for - and has not answered - yet the shell is here.
    expect(requested().some((p) => p.includes('/messages'))).toBe(true);
  });
});

/** The list route's call, in this file's two one-person blocks. */
const listCall = () =>
  get.mock.calls.find((c) => pathOf(c[0]).endsWith('/conversations'))?.[0] as
    { query: Record<string, unknown> } | undefined;

describe('★★ one person: the bare inbox is "Open", at no extra round (2026-11-15)', () => {
  const answer = (me: Record<string, unknown>) => {
    for (const [path, resolve] of pending) {
      if (path.includes('/auth/me')) resolve(me);
      else if (path.endsWith('/conversations'))
        resolve({ data: [], page: { limit: 0, hasMore: false, nextCursor: null } });
      else if (path.includes('auto-greeting')) resolve({ template: '' });
      else resolve([]);
    }
  };

  it('★★ the default view learns it from the `me` it already waits for, and asks for `view=open`', async () => {
    const { loadInbox } = await import('./load-inbox');
    void loadInbox(undefined, undefined, 'mine', null, null, false);
    await settleMicrotasks();
    // Still the one real dependency: no list before `me`.
    expect(requested().some((p) => p.endsWith('/conversations'))).toBe(false);
    const meKey = requested().find((p) => p.includes('/auth/me'))!;
    pending.get(meKey)!({ user: { id: 'u7' }, workspace: { soleHuman: true } });
    await settleMicrotasks();
    expect(listCall()?.query).toMatchObject({ view: 'open' });
    expect(listCall()?.query).not.toHaveProperty('assignedAgentId');
  });

  it('★ a team\'s default is still "Assigned to me"', async () => {
    const { loadInbox } = await import('./load-inbox');
    void loadInbox(undefined, undefined, 'mine', null, null, false);
    await settleMicrotasks();
    const meKey = requested().find((p) => p.includes('/auth/me'))!;
    pending.get(meKey)!({ user: { id: 'u7' }, workspace: { soleHuman: false } });
    await settleMicrotasks();
    expect(listCall()?.query).toMatchObject({ assignedAgentId: 'u7' });
  });

  it('★★ a named view is not held back for it: four reads at once, as before', async () => {
    const { loadInbox } = await import('./load-inbox');
    void loadInbox(undefined, undefined, 'queue', null, null, true);
    await settleMicrotasks();
    expect(requested()).toHaveLength(4);
  });

  it.each([
    [true, { workspace: { soleHuman: true } }],
    [false, { workspace: { soleHuman: false } }],
    [false, {}],
  ])('★ hands the page `soleHuman: %s`', async (expected, extra) => {
    const { loadInbox } = await import('./load-inbox');
    const loading = loadInbox(undefined, undefined, 'gotcha', null, null, true);
    await settleMicrotasks();
    answer({ user: { id: 'u7' }, ...extra });
    expect((await loading).soleHuman).toBe(expected);
  });
});

describe('★ Home\'s "Needs you" for one person reads the inbox\'s own `open` view', () => {
  it("★★ the first rows and the view's size, newest first, one call", async () => {
    const { loadOpenConversations } = await import('./load-inbox');
    const loading = loadOpenConversations(4);
    await settleMicrotasks();
    expect(listCall()?.query).toMatchObject({ view: 'open', limit: 4, cursor: '', total: '1' });
    pending.get(requested().find((p) => p.endsWith('/conversations'))!)!({
      data: [],
      page: { limit: 4, hasMore: false, nextCursor: null },
      viewTotal: 9,
    });
    expect(await loading).toEqual({ rows: [], total: 9 });
  });

  it('⚠ a failed read is no rows and no size - never an empty list', async () => {
    get.mockReset().mockRejectedValue(new Error('down'));
    const { loadOpenConversations } = await import('./load-inbox');
    expect(await loadOpenConversations(4)).toEqual({ rows: null, total: undefined });
  });
});

/**
 * ★★ THE LIVE RE-READ READS THE LIST AND THE OPEN CONVERSATION, NOTHING ELSE (prod 09.12). The full
 * render's viewer, colleagues and greeting are carried; the orders and the timeline are the carried
 * panels'. One call, then the messages of the one that is open.
 */
describe('★★ loadInboxLive: the list, then the open conversation’s messages', () => {
  const viewer = { meId: 'me', role: 'ADMIN', soleHuman: false, colleagues: [], greeting: null };

  it('one call first (the list); none of the viewer’s reads', async () => {
    const { loadInboxLive } = await import('./load-inbox');
    const { viewQuery } = await import('./inbox-views');
    void loadInboxLive('c1', undefined, 'queue', null, null, true, viewQuery, viewer);
    await settleMicrotasks();
    expect(requested()).toHaveLength(1);
    expect(requested()[0]).toContain('/conversations');
  });

  it('the open one listed: then its messages alone, and the viewer is the carried one', async () => {
    const { loadInboxLive } = await import('./load-inbox');
    const { viewQuery } = await import('./inbox-views');
    const out = loadInboxLive('c1', undefined, 'queue', null, null, true, viewQuery, viewer);
    await settleMicrotasks();
    pending.get(requested()[0]!)!({
      data: [{ id: 'c1', status: 'OPEN' }],
      page: { limit: 50, hasMore: false, nextCursor: null },
    });
    const data = await out;
    expect(data.open?.id).toBe('c1');
    expect(data.meId).toBe('me');
    const detail = data.detail!;
    await settleMicrotasks();
    const after = requested();
    expect(after).toHaveLength(2);
    expect(after[1]).toContain('/conversations/c1/messages');
    pending.get(after[1]!)!({ data: [] });
    await expect(detail).resolves.toMatchObject({ timeline: null, orders: null });
    expect(after.some((p) => /auth\/me|agents|auto-greeting|commerce|timeline/.test(p))).toBe(
      false,
    );
  });
});
