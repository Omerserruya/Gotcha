import { beforeEach, describe, expect, it, vi } from 'vitest';

import { SocketTransport } from './socket-transport';

/**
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

describe('★★ a reconnect never reuses a spent ticket', () => {
  it('connect, drop, reconnect: credentials asked twice, the second ticket is the one sent', async () => {
    let n = 0;
    const credentials = vi.fn(async () => ({ ticket: `ticket-${++n}` }));
    const transport = new SocketTransport({ url: 'wss://x', tenantId: 't1', credentials });
    transport.connect();
    await flush();

    expect(await handshake()).toStrictEqual({ ticket: 'ticket-1' });
    fake.state.handlers.get('connect')?.();
    expect(transport.state).toBe('connected');

    // The drop, then socket.io's own reconnect.
    fake.state.handlers.get('disconnect')?.();
    expect(transport.state).toBe('reconnecting');
    expect(await handshake()).toStrictEqual({ ticket: 'ticket-2' });
    expect(credentials).toHaveBeenCalledTimes(2);

    // And again: each attempt its own.
    expect(await handshake()).toStrictEqual({ ticket: 'ticket-3' });
    expect(credentials).toHaveBeenCalledTimes(3);
  });

  it('★ no ticket to be had on a reconnect (offline): that attempt sends none, and it keeps trying', async () => {
    const credentials = vi
      .fn<() => Promise<Record<string, string> | null>>()
      .mockResolvedValueOnce({ ticket: 'first' })
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ ticket: 'back' });
    const transport = new SocketTransport({ url: 'wss://x', tenantId: 't1', credentials });
    transport.connect();
    await flush();
    await handshake();
    fake.state.handlers.get('disconnect')?.();

    expect(await handshake()).toStrictEqual({});
    expect(await handshake()).toStrictEqual({});
    // Never given up on: still reconnecting, not failed.
    expect(transport.state).toBe('reconnecting');
    expect(await handshake()).toStrictEqual({ ticket: 'back' });
  });

  it('★★ a refused handshake (socket.io stops by itself): asked again, backing off, and not after support ended', async () => {
    vi.useFakeTimers();
    try {
      const transport = new SocketTransport({
        url: 'wss://x',
        tenantId: 't1',
        credentials: async () => ({ ticket: 'k' }),
      });
      transport.connect();
      await flush();
      const refuse = () => {
        fake.socket.active = false;
        fake.state.handlers.get('connect_error')?.(new Error('Invalid or expired ticket'));
      };
      refuse();
      vi.advanceTimersByTime(999);
      expect(fake.socket.connects).toBe(0);
      vi.advanceTimersByTime(1);
      expect(fake.socket.connects).toBe(1);
      refuse();
      vi.advanceTimersByTime(1999);
      expect(fake.socket.connects).toBe(1);
      vi.advanceTimersByTime(1);
      expect(fake.socket.connects).toBe(2);
      // A network fault socket.io retries itself: no second retry from us.
      fake.socket.active = true;
      fake.state.handlers.get('connect_error')?.(new Error('xhr poll error'));
      vi.advanceTimersByTime(60_000);
      expect(fake.socket.connects).toBe(2);
      // Connected again: the backoff starts over.
      fake.state.handlers.get('connect')?.();
      refuse();
      vi.advanceTimersByTime(1000);
      expect(fake.socket.connects).toBe(3);
      // Support mode ended: stopped, never asked again.
      fake.state.handlers.get('connect_error')?.(new Error('support_expired'));
      vi.advanceTimersByTime(60_000);
      expect(fake.socket.connects).toBe(3);
      expect(transport.state).toBe('failed');
      // A disconnect cancels a pending retry.
      refuse();
      transport.disconnect();
      vi.advanceTimersByTime(60_000);
      expect(fake.socket.connects).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });
});
