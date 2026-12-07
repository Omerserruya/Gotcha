import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '@/api/client/api-error';

/* Go-live, at the wire. ⚠ Mocked: nothing goes live. */
const { api, warn } = vi.hoisted(() => ({ api: { post: vi.fn() }, warn: vi.fn() }));
vi.mock('server-only', () => ({}));
vi.mock('@/api/client/server-api', () => ({ serverApi: () => api }));
vi.mock('@/api/client/signed-out', () => ({ signInIfSignedOut: vi.fn(async () => {}) }));
vi.mock('@/observability/logger', () => ({ logger: { warn } }));
vi.mock('next-intl/server', () => ({ getLocale: async () => 'he' }));
vi.mock('@/api/client/payment-path', () => ({
  paymentPath: async (locale: string) => `/${locale}/checkout/payment-required?ref=r1`,
}));

import { goLiveSchema } from '@/api/contracts/onboarding-v2';

import { goLive } from './live-actions';

beforeEach(() => {
  api.post.mockReset();
  warn.mockClear();
});

describe('★★ the press', () => {
  it('POST /go-live with confirm, and the name only when one was typed (trimmed)', async () => {
    const live = goLiveSchema.parse({ employee: { id: 'a1', name: 'Noa', status: 'ACTIVE' } });
    api.post.mockResolvedValue(live);
    expect(await goLive(' Noa ')).toEqual({ ok: true, live, payAt: null });
    const call = api.post.mock.calls[0]![0];
    expect(call.endpoint.path).toBe('/api/onboarding/go-live');
    expect(call.body).toEqual({ confirm: true, employeeName: 'Noa' });
    expect(call.payload).toBe(goLiveSchema);
    await goLive('   ');
    expect(api.post.mock.calls[1]![0].body).toEqual({ confirm: true });
  });

  it.each([
    ['NOT_LEARNED', 'not_learned'],
    ['TENANT_SUSPENDED', 'suspended'],
    ['NO_ACTIVE_ADMIN', 'no_admin'],
    ['GO_LIVE_FAILED', 'failed'],
  ])(
    '★ %s reads as %s (by code, whatever kind the client filed it under)',
    async (code, reason) => {
      api.post.mockRejectedValue(
        new ApiError({
          kind: code.startsWith('TENANT_') ? 'tenant_inactive' : 'conflict',
          status: 409,
          code,
        }),
      );
      expect(await goLive('')).toEqual({ ok: false, reason });
    },
  );

  it('★★ set up but awaiting payment (Backend 5c073c64): where it pays, in the interface language', async () => {
    const live = goLiveSchema.parse({
      employee: { id: 'a1', name: 'Noa', status: 'ACTIVE' },
      activation: { opened: false, awaitingPayment: true, billingEntity: 'provisioned' },
      paymentRequired: true,
    });
    api.post.mockResolvedValue(live);
    expect(await goLive('')).toEqual({
      ok: true,
      live,
      payAt: '/he/checkout/payment-required?ref=r1',
    });
  });

  it('a network failure is failed, and logged', async () => {
    api.post.mockRejectedValue(new ApiError({ kind: 'network' }));
    expect(await goLive('')).toEqual({ ok: false, reason: 'failed' });
    expect(warn).toHaveBeenCalledWith('onboarding.go_live_failed', expect.anything());
  });
});
