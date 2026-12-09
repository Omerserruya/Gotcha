import { render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

/*
 * The ticket the socket asks for comes from THIS app's route, on a path the
 * gateway gives this app at the root (`/api/session/ticket`). The platform's
 * own `/api/realtime/ticket` belongs to the auth service; the browser asking
 * there would get the platform's answer, or this app calling itself.
 */
const { made } = vi.hoisted(() => ({
  made: [] as { credentials: () => Promise<unknown>; onRenew?: () => void }[],
}));
const router = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => router }));
vi.mock('@/config/env.client', () => ({
  clientEnv: { REALTIME_URL: 'https://realtime.test' },
}));
vi.mock('./socket-transport', () => ({
  SocketTransport: class {
    constructor(options: { credentials: () => Promise<unknown>; onRenew?: () => void }) {
      made.push(options);
    }
    connect() {}
    disconnect() {}
  },
}));

const { RealtimeProvider } = await import('./realtime-provider');

afterEach(() => {
  made.length = 0;
  vi.unstubAllGlobals();
});

describe('★★ the socket ticket comes from this app at the root', () => {
  it('POST /api/session/ticket, same-origin; the ticket goes to the handshake with the tenant', async () => {
    const fetch = vi.fn(
      async () => new Response(JSON.stringify({ ticket: 'k1' }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetch);
    render(
      <RealtimeProvider tenantId="t1">
        <span />
      </RealtimeProvider>,
    );
    expect(made).toHaveLength(1);
    await expect(made[0]!.credentials()).resolves.toEqual({ ticket: 'k1', tenantId: 't1' });
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/session/ticket');
    expect(init).toMatchObject({ method: 'POST', credentials: 'same-origin' });
  });
});

describe('★★ the socket finds support mode ended', () => {
  it.each(['support_expired', 'support_session_invalid'])(
    'its ticket refused %s: no ticket, and support-ended is announced',
    async (code) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(JSON.stringify({ code }), { status: 401 })),
      );
      const heard = vi.fn();
      window.addEventListener('gotcha:support-ended', heard);
      render(
        <RealtimeProvider tenantId="t1">
          <span />
        </RealtimeProvider>,
      );
      await expect(made[0]!.credentials()).resolves.toBeNull();
      expect(heard).toHaveBeenCalledTimes(1);
      window.removeEventListener('gotcha:support-ended', heard);
    },
  );

  it('★★ signed out (401): counted as signed out, nothing announced; the renewal is the page’s refresh', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ error: 'signed_out' }), { status: 401 })),
    );
    const heard = vi.fn();
    window.addEventListener('gotcha:support-ended', heard);
    render(
      <RealtimeProvider tenantId="t1">
        <span />
      </RealtimeProvider>,
    );
    await expect(made[0]!.credentials()).resolves.toEqual({ refused: 'signed_out' });
    expect(heard).not.toHaveBeenCalled();
    window.removeEventListener('gotcha:support-ended', heard);
    router.refresh.mockClear();
    made[0]!.onRenew?.();
    expect(router.refresh).toHaveBeenCalledTimes(1);
  });

  it('a network failure: no answer (null), so it is retried, not counted', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Promise.reject(new TypeError('offline'))),
    );
    render(
      <RealtimeProvider tenantId="t1">
        <span />
      </RealtimeProvider>,
    );
    await expect(made[0]!.credentials()).resolves.toBeNull();
  });

  it('any other refused ticket: "unavailable", nothing announced', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () => new Response(JSON.stringify({ error: 'ticket_unavailable' }), { status: 502 }),
      ),
    );
    const heard = vi.fn();
    window.addEventListener('gotcha:support-ended', heard);
    render(
      <RealtimeProvider tenantId="t1">
        <span />
      </RealtimeProvider>,
    );
    await expect(made[0]!.credentials()).resolves.toEqual({ refused: 'unavailable' });
    expect(heard).not.toHaveBeenCalled();
    window.removeEventListener('gotcha:support-ended', heard);
  });
});
