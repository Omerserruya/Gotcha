import { render, screen } from '@testing-library/react';
import { act, Suspense, use, useState, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RealtimeEvent, RealtimeEventType } from '@/realtime/events';
import type { ConnectionState } from '@/realtime/transport';

import { Carried, forgetCarriedForTests } from './Carried';
import { InboxLive, type LiveAnswer } from './InboxLive';
import { GATHER_MS, WINDOW_MS, refreshScheduler } from './live-refresh';
import { ListLive } from './ListLive';

/**
 * ★★ THE INBOX RE-READS ITSELF, NOT THE WHOLE ROUTE (prod 09.12). An event re-read the whole route -
 * about 20 reads, the layout's included - and a burst drew a 429 on `/auth/me`. Now an event asks the
 * page's own re-read (the list and the open conversation), and only what it cannot vouch for reads the
 * route in full: a reconnect, a tab shown again, a workspace tag, a failed or refused re-read.
 */

const refresh = vi.hoisted(() => vi.fn());
const router = vi.hoisted(() => ({ refresh }));
vi.mock('next/navigation', () => ({ useRouter: () => router }));
const listeners = vi.hoisted(() => new Map<string, ((event: RealtimeEvent) => void)[]>());
const connection = vi.hoisted(() => ({ state: 'connected' as ConnectionState }));
vi.mock('./ReconnectingNote', () => ({ ReconnectingNote: () => null }));
vi.mock('@/realtime/realtime-provider', () => ({
  useRealtimeEvent: (type: RealtimeEventType, listener: (event: RealtimeEvent) => void) => {
    listeners.set(type, [listener]);
  },
  useRealtimeConnectionState: () => connection.state,
}));
const deliver = (event: RealtimeEvent) => {
  for (const listener of listeners.get(event.type) ?? []) listener(event);
};
const updated: RealtimeEvent = {
  type: 'conversation.updated',
  tenantId: 't1',
  at: 0,
  conversationId: 'c7',
};
const tagUpdated = { type: 'tag.updated', tenantId: 't1', at: 0 } as unknown as RealtimeEvent;

let visibility: DocumentVisibilityState = 'visible';
beforeEach(() => {
  vi.useFakeTimers();
  refresh.mockReset();
  listeners.clear();
  forgetCarriedForTests();
  connection.state = 'connected';
  visibility = 'visible';
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
});
afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = '';
});
const settle = () => act(() => vi.advanceTimersByTime(GATHER_MS));
const closeWindow = () => act(() => vi.advanceTimersByTime(WINDOW_MS));
const flush = () =>
  act(async () => {
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  });

describe('★★ the scheduler says which read it owes', () => {
  const harness = () => {
    const read = vi.fn();
    const s = refreshScheduler({
      refresh: read,
      hidden: () => visibility === 'hidden',
      held: () => false,
    });
    return { read, s };
  };

  it('an event: a partial read', () => {
    const { read, s } = harness();
    s.poke();
    vi.advanceTimersByTime(GATHER_MS);
    expect(read).toHaveBeenCalledWith('partial');
  });

  it('a full poke in the same window as partial ones: one read, in full', () => {
    const { read, s } = harness();
    s.poke();
    s.poke('full');
    s.poke();
    vi.advanceTimersByTime(GATHER_MS);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith('full');
    // And the next window is partial again.
    s.poke();
    vi.advanceTimersByTime(WINDOW_MS);
    expect(read).toHaveBeenLastCalledWith('partial');
  });

  it('events while hidden, then shown: one read, in full', () => {
    const { read, s } = harness();
    visibility = 'hidden';
    s.poke();
    vi.advanceTimersByTime(WINDOW_MS);
    expect(read).not.toHaveBeenCalled();
    visibility = 'visible';
    s.shown();
    vi.advanceTimersByTime(GATHER_MS);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith('full');
  });
});

/** ListLive under an `InboxLive` whose re-read is a spy. */
const underInbox = (reread: () => Promise<LiveAnswer>) =>
  render(
    <InboxLive reread={reread}>
      <ListLive openId={null} />
    </InboxLive>,
  );

describe('★★ inside the inbox, an event re-reads the inbox alone', () => {
  it('a conversation changed: the page’s re-read, never the route', async () => {
    const reread = vi.fn(async (): Promise<LiveAnswer> => ({ kind: 'partial', node: <p>x</p> }));
    underInbox(reread);
    act(() => deliver(updated));
    settle();
    await flush();
    expect(reread).toHaveBeenCalledTimes(1);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('a workspace tag changed: the route, in full (the re-read carries the tags)', () => {
    const reread = vi.fn(async (): Promise<LiveAnswer> => ({ kind: 'full' }));
    underInbox(reread);
    act(() => deliver(tagUpdated));
    settle();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(reread).not.toHaveBeenCalled();
  });

  it('back from a drop: the route, in full', () => {
    const reread = vi.fn(async (): Promise<LiveAnswer> => ({ kind: 'full' }));
    const view = underInbox(reread);
    connection.state = 'reconnecting';
    view.rerender(
      <InboxLive reread={reread}>
        <ListLive openId={null} />
      </InboxLive>,
    );
    connection.state = 'connected';
    view.rerender(
      <InboxLive reread={reread}>
        <ListLive openId={null} />
      </InboxLive>,
    );
    settle();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(reread).not.toHaveBeenCalled();
  });

  it('outside an inbox (the phone): the route, as before', () => {
    render(<ListLive openId={null} />);
    act(() => deliver(updated));
    settle();
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});

describe('★★ InboxLive shows the re-read, or reads the route', () => {
  it('a partial answer replaces what is shown; the route is not read', async () => {
    const reread = vi.fn(async (): Promise<LiveAnswer> => ({
      kind: 'partial',
      node: <p>fresh</p>,
    }));
    render(
      <InboxLive reread={reread}>
        <p>first</p>
        <ListLive openId={null} />
      </InboxLive>,
    );
    expect(screen.getByText('first')).toBeTruthy();
    act(() => deliver(updated));
    settle();
    await flush();
    expect(screen.getByText('fresh')).toBeTruthy();
    expect(screen.queryByText('first')).toBeNull();
    expect(refresh).not.toHaveBeenCalled();
  });

  it('★★ an answer still streaming keeps what is shown: the route’s loader never replaces the inbox (prod P1 10.12)', async () => {
    // The answer's server parts arrive after it: a part that suspends, as a streamed one does.
    let arrive!: () => void;
    const streamed = new Promise<void>((resolve) => {
      arrive = resolve;
    });
    function Streamed() {
      use(streamed);
      return <p>fresh</p>;
    }
    const reread = vi.fn(async (): Promise<LiveAnswer> => ({
      kind: 'partial',
      node: <Streamed />,
    }));
    render(
      <Suspense fallback={<p>route loader</p>}>
        <InboxLive reread={reread}>
          <p>first</p>
          <ListLive openId={null} />
        </InboxLive>
      </Suspense>,
    );
    act(() => deliver(updated));
    settle();
    await flush();
    expect(screen.queryByText('route loader')).toBeNull();
    expect(screen.getByText('first')).toBeTruthy();
    await act(async () => {
      arrive();
      await streamed;
    });
    await flush();
    expect(screen.getByText('fresh')).toBeTruthy();
    expect(screen.queryByText('route loader')).toBeNull();
  });

  it.each([
    ['answers "full"', async (): Promise<LiveAnswer> => ({ kind: 'full' })],
    ['fails', async (): Promise<LiveAnswer> => Promise.reject(new Error('down'))],
  ])('the re-read %s: the route is read, and what is shown stays', async (_, answer) => {
    render(
      <InboxLive reread={vi.fn(answer)}>
        <p>first</p>
        <ListLive openId={null} />
      </InboxLive>,
    );
    act(() => deliver(updated));
    settle();
    await flush();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(screen.getByText('first')).toBeTruthy();
  });

  it('a full render landing while a re-read is out: that answer is dropped', async () => {
    let answer!: (a: LiveAnswer) => void;
    const reread = vi.fn(() => new Promise<LiveAnswer>((r) => (answer = r)));
    let setBody!: (n: ReactNode) => void;
    function Host() {
      const [body, set] = useState<ReactNode>(<p>first</p>);
      setBody = set;
      return (
        <InboxLive reread={reread}>
          {body}
          <ListLive openId={null} />
        </InboxLive>
      );
    }
    render(<Host />);
    act(() => deliver(updated));
    settle();
    await flush();
    expect(reread).toHaveBeenCalledTimes(1);
    act(() => setBody(<p>navigated</p>));
    await act(async () => answer({ kind: 'partial', node: <p>stale</p> }));
    await flush();
    expect(screen.getByText('navigated')).toBeTruthy();
    expect(screen.queryByText('stale')).toBeNull();
  });

  it('a full render landing while a re-read is out, then "full": no second route read', async () => {
    let answer!: (a: LiveAnswer) => void;
    const reread = vi.fn(() => new Promise<LiveAnswer>((r) => (answer = r)));
    let setBody!: (n: ReactNode) => void;
    function Host() {
      const [body, set] = useState<ReactNode>(<p>first</p>);
      setBody = set;
      return (
        <InboxLive reread={reread}>
          {body}
          <ListLive openId={null} />
        </InboxLive>
      );
    }
    render(<Host />);
    act(() => deliver(updated));
    settle();
    await flush();
    act(() => setBody(<p>navigated</p>));
    await act(async () => answer({ kind: 'full' }));
    await flush();
    expect(refresh).not.toHaveBeenCalled();
  });

  it('a new full render after a partial one: the full render is shown', async () => {
    const reread = vi.fn(async (): Promise<LiveAnswer> => ({
      kind: 'partial',
      node: <p>fresh</p>,
    }));
    let setBody!: (n: ReactNode) => void;
    function Host() {
      const [body, set] = useState<ReactNode>(<p>first</p>);
      setBody = set;
      return (
        <InboxLive reread={reread}>
          {body}
          <ListLive openId={null} />
        </InboxLive>
      );
    }
    render(<Host />);
    act(() => deliver(updated));
    settle();
    await flush();
    expect(screen.getByText('fresh')).toBeTruthy();
    closeWindow();
    act(() => setBody(<p>refreshed</p>));
    expect(screen.getByText('refreshed')).toBeTruthy();
  });
});

describe('★★ Carried: drawn once, asked for back', () => {
  function Counter() {
    const [n, set] = useState(0);
    return (
      <button type="button" onClick={() => set(n + 1)}>
        n={n}
      </button>
    );
  }

  it('the live render gets the full render’s node back, with its state kept', () => {
    const view = render(
      <Carried name="orders:c1">
        <Counter />
      </Carried>,
    );
    act(() => screen.getByRole('button').click());
    expect(screen.getByRole('button').textContent).toBe('n=1');
    view.rerender(<Carried name="orders:c1" />);
    expect(screen.getByRole('button').textContent).toBe('n=1');
  });

  it('another name holds nothing', () => {
    render(
      <Carried name="orders:c1">
        <Counter />
      </Carried>,
    );
    const other = render(<Carried name="orders:c2" />);
    expect(other.container.textContent).toBe('');
  });
});
