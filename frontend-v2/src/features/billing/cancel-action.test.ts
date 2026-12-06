import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '@/api/client/api-error';

/** At the wire, mocked: nothing is sent. */
const { api, writes } = vi.hoisted(() => ({ api: { post: vi.fn() }, writes: { on: true } }));
vi.mock('server-only', () => ({}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/api/client/server-api', () => ({ serverApi: () => api }));
vi.mock('@/api/client/billing-writes', () => ({ billingWritesEnabled: () => writes.on }));
vi.mock('@/api/client/signed-out', () => ({ signInIfSignedOut: async () => {} }));
vi.mock('@/observability/logger', () => ({ logger: { warn: vi.fn() } }));

import { cancelSubscription } from './cancel-action';

beforeEach(() => {
  api.post.mockReset();
  writes.on = true;
});

describe('★★ cancelSubscription', () => {
  it('★★ held unless BILLING_WRITES=on, before any call', async () => {
    writes.on = false;
    expect(await cancelSubscription()).toEqual({ ok: false, reason: 'held' });
    expect(api.post).not.toHaveBeenCalled();
  });

  it('POSTs the route', async () => {
    api.post.mockResolvedValue({ ok: true });
    expect(await cancelSubscription()).toEqual({ ok: true });
    expect(api.post.mock.calls[0]![0]).toMatchObject({
      endpoint: { path: '/api/billing/subscription/cancel' },
    });
  });

  it('403 forbidden, 404 no subscription, 409 already canceled; anything else is unconfirmed', async () => {
    api.post.mockRejectedValueOnce(new ApiError({ kind: 'authorization', status: 403 }));
    expect(await cancelSubscription()).toEqual({ ok: false, reason: 'forbidden' });
    api.post.mockRejectedValueOnce(new ApiError({ kind: 'not_found', status: 404 }));
    expect(await cancelSubscription()).toEqual({ ok: false, reason: 'no_subscription' });
    api.post.mockRejectedValueOnce(new ApiError({ kind: 'conflict', status: 409 }));
    expect(await cancelSubscription()).toEqual({ ok: false, reason: 'already_canceled' });
    api.post.mockRejectedValueOnce(new ApiError({ kind: 'server', status: 500 }));
    expect(await cancelSubscription()).toEqual({ ok: false, reason: 'failed' });
  });
});
