import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '@/api/client/api-error';

/** Mocked read: the subscription (PLAN.md 3.4). */
const { api } = vi.hoisted(() => ({ api: { get: vi.fn() } }));
vi.mock('server-only', () => ({}));
vi.mock('@/api/client/server-api', () => ({ serverApi: () => api }));
vi.mock('@/api/client/billing-writes', () => ({ billingWritesEnabled: () => false }));
vi.mock('@/observability/logger', () => ({ logger: { warn: vi.fn() } }));

import { loadTrial } from './load-trial';

const SUB = { planKey: 'ai_workforce', status: 'TRIALING', trialEndsAt: '2026-12-19T21:59:59Z' };
const serve = (subscription: object | null) =>
  api.get.mockImplementation(async (r: { payload: { parse: (v: unknown) => unknown } }) =>
    r.payload.parse({ subscription }),
  );

beforeEach(() => {
  api.get.mockReset();
});

describe('★ the trial banner’s reading', () => {
  it('trial_ending, 2 days, no card: the banner, held here', async () => {
    serve({ ...SUB, aiState: 'trial_ending', trialDaysLeft: 2, hasCard: false });
    expect(await loadTrial()).toEqual({
      phase: { phase: 'days', days: 2 },
      endsAt: SUB.trialEndsAt,
      live: false,
    });
  });

  it('★ the route before Backend’s fields: none', async () => {
    serve(SUB);
    expect(await loadTrial()).toBeNull();
  });

  it('★ a failed read draws no banner - never a wrong one', async () => {
    api.get.mockRejectedValue(new ApiError({ kind: 'authorization', status: 403 }));
    expect(await loadTrial()).toBeNull();
  });
});
