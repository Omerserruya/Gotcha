import { beforeEach, describe, expect, it, vi } from 'vitest';

import { RENEW_WAIT_MS, SocketTransport } from './socket-transport';

/**
 * (The fake socket below is socket-reconnect.test.ts's.)
 *
 * ★★ EVERY ATTEMPT MINTS ITS OWN TICKET (prod, 08.12). A ticket is spent by its
 * redemption, and socket.io resends an `auth` object unchanged when it
 * reconnects by itself: after any drop the tab knocked with a dead ticket, was
 * refused for ever, and the inbox stayed still until a reload. `auth` is a
 * function socket.io calls on each attempt; this drives it as socket.io does.
 */
type Handler = (...args: unknown[]) => void;
type Auth = (send: (data: object) => void) => void;
const fake = vi.hoisted(() => {
  const state = { handlers: new Map<string, Handler>(), options: null as null | { auth: unknown } };
  const socket = {
    connected: false,
    active: true,
    connects: 0,
    connect() {
      socket.connects += 1;
    },
    on: (event: string, h: Handler) => state.handlers.set(event, h),
    onAny: () => undefined,
    emit: () => undefined,
    removeAllListeners: () => undefined,
    disconnect: () => undefined,
  };
  return { state, socket };
});
vi.mock('socket.io-client', () => ({
  io: (_url: string, options: { auth: unknown }) => {
    fake.state.options = options;
    return fake.socket;
  },
}));

const flush = async () => {
  for (let i = 0; i < 4; i += 1) await Promise.resolve();
};
/** One handshake as socket.io makes it: it asks `auth` for what to send. */
const handshake = async (): Promise<object> => {
  const auth = fake.state.options!.auth as Auth;
  expect(typeof auth).toBe('function');
  let sent: object | null = null;
  auth((data) => {
    sent = data;
  });
  await flush();
  return sent!;
};

beforeEach(() => {
  fake.socket.active = true;
  fake.socket.connects = 0;
  fake.state.handlers.clear();
  fake.state.options = null;
});

/**
 * ★★ A REFUSED TICKET IS NOT A BLIP FOR EVER (prod, 09.12). Tabs whose session had ended asked for a
 * ticket every 30 seconds for good (21 per 5 minutes per tab), deaf and saying nothing. A refusal now
 * counts: signed out at once, "unavailable" twice in a row; the first time the page is asked to renew,
 * the second time it stops.
 */
type Answer = Record<string, string> | { refused: 'signed_out' | 'unavailable' } | null;
const refuse = () => {
  fake.socket.active = false;
  fake.state.handlers.get('connect_error')?.(new Error('Invalid or expired ticket'));
};
const start = async (answers: Answer[], onRenew = vi.fn()) => {
  const credentials = vi.fn<() => Promise<Answer>>();
  credentials.mockResolvedValueOnce({ ticket: 'first' });
  for (const a of answers) credentials.mockResolvedValueOnce(a);
  const transport = new SocketTransport({ url: 'wss://x', tenantId: 't1', credentials, onRenew });
  transport.connect();
  await flush();
  await handshake();
  fake.state.handlers.get('connect')?.();
  fake.state.handlers.get('disconnect')?.();
  return { transport, onRenew, credentials };
};

describe('★★ refused tickets: one renewal, then stopped', () => {
  it('signed out: the page is asked to renew at once; signed out again: stopped, never asked again', async () => {
    vi.useFakeTimers();
    try {
      const { transport, onRenew } = await start([
        { refused: 'signed_out' },
        { refused: 'signed_out' },
      ]);
      expect(await handshake()).toStrictEqual({});
      expect(onRenew).toHaveBeenCalledTimes(1);
      refuse();
      expect(transport.state).toBe('reconnecting');
      // The next attempt waits for the renewal: not at 1s, at RENEW_WAIT_MS.
      vi.advanceTimersByTime(RENEW_WAIT_MS - 1);
      expect(fake.socket.connects).toBe(0);
      vi.advanceTimersByTime(1);
      expect(fake.socket.connects).toBe(1);
      expect(await handshake()).toStrictEqual({});
      refuse();
      expect(transport.state).toBe('stopped');
      expect(onRenew).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(10 * 60_000);
      expect(fake.socket.connects).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('renewed and a ticket again: connected, and a later episode may renew once more', async () => {
    const { transport, onRenew } = await start([
      { refused: 'signed_out' },
      { ticket: 'renewed' },
      { refused: 'signed_out' },
    ]);
    expect(await handshake()).toStrictEqual({});
    expect(onRenew).toHaveBeenCalledTimes(1);
    expect(await handshake()).toStrictEqual({ ticket: 'renewed' });
    fake.state.handlers.get('connect')?.();
    expect(transport.state).toBe('connected');
    fake.state.handlers.get('disconnect')?.();
    expect(await handshake()).toStrictEqual({});
    expect(onRenew).toHaveBeenCalledTimes(2);
    refuse();
    expect(transport.state).toBe('reconnecting');
  });

  it('"unavailable" once is a blip: no renewal; twice in a row: renew', async () => {
    const { onRenew } = await start([
      { refused: 'unavailable' },
      { ticket: 'ok' },
      { refused: 'unavailable' },
      { refused: 'unavailable' },
    ]);
    await handshake();
    expect(onRenew).not.toHaveBeenCalled();
    expect(await handshake()).toStrictEqual({ ticket: 'ok' });
    await handshake();
    expect(onRenew).not.toHaveBeenCalled();
    await handshake();
    expect(onRenew).toHaveBeenCalledTimes(1);
  });

  it('no answer at all (offline) is not counted: never a renewal, never stopped', async () => {
    const { transport, onRenew } = await start([null, null, null, null, null]);
    for (let i = 0; i < 5; i += 1) expect(await handshake()).toStrictEqual({});
    expect(onRenew).not.toHaveBeenCalled();
    refuse();
    expect(transport.state).toBe('reconnecting');
  });
});
