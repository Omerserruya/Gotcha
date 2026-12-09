import { beforeEach, describe, expect, it, vi } from 'vitest';

import { channelEndpoints } from '@/api/endpoints/registry';

import { loadHandovers, webchatHandoverOf } from './load-webchat-handover';

const get = vi.hoisted(() => vi.fn());
vi.mock('server-only', () => ({}));
vi.mock('@/api/client/server-api', () => ({ serverApi: () => ({ get }) }));
vi.mock('@/api/client/signed-out', () => ({ signInIfSignedOut: vi.fn(async () => undefined) }));
vi.mock('@/observability/logger', () => ({ logger: { warn: vi.fn() } }));

const inbox = {
  mode: 'inbox',
  message: null,
  whatsappAvailable: false,
  availableModes: ['inbox', 'message'],
} as const;

beforeEach(() => {
  get.mockReset();
});

describe("the web chat account's hand-over, as Channels holds it", () => {
  it('reads GET /api/channels once and keeps only accounts that sent a hand-over', async () => {
    get.mockImplementation(async ({ payload }: { payload: { parse: (v: unknown) => unknown } }) =>
      payload.parse([
        { id: 'web1', channel: 'WEBCHAT', connectionStatus: 'CONNECTED', handover: inbox },
        { id: 'ig1', channel: 'INSTAGRAM', connectionStatus: 'CONNECTED' },
      ]),
    );
    const all = await loadHandovers();
    expect(get).toHaveBeenCalledTimes(1);
    expect(get.mock.calls[0]?.[0]?.endpoint).toEqual(channelEndpoints.list());
    expect([...(all ?? new Map()).keys()]).toEqual(['web1']);
    expect(webchatHandoverOf(all, 'web1')).toEqual({ accountId: 'web1', handover: inbox });
  });

  it('a failed read is null, and so is an account that is missing, unnamed or without a hand-over', async () => {
    get.mockRejectedValue(new Error('down'));
    expect(await loadHandovers()).toBeNull();
    const all = new Map([['web1', inbox]]);
    expect(webchatHandoverOf(null, 'web1')).toBeNull();
    expect(webchatHandoverOf(all, null)).toBeNull();
    expect(webchatHandoverOf(all, 'web2')).toBeNull();
  });
});
