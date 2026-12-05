import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '@/api/client/api-error';

/*
 * Creating a tenant and quoting its plan, at the wire. ⚠ Mocked - nothing is
 * sent: a paid tenant provisions a real checkout and emails a real person.
 */
const { api, writes } = vi.hoisted(() => ({
  api: { post: vi.fn() },
  writes: { on: true },
}));
vi.mock('server-only', () => ({}));
vi.mock('@/api/client/server-api', () => ({ serverApi: () => api }));
vi.mock('@/api/client/billing-writes', () => ({ billingWritesEnabled: () => writes.on }));
vi.mock('@/api/client/signed-out', () => ({ signInIfSignedOut: async () => {} }));
vi.mock('@/observability/logger', () => ({ logger: { warn: vi.fn() } }));

import {
  createTenant,
  quoteProvisioning,
  type NewTenant,
  type PaidSelection,
} from './create-actions';

const paid: NewTenant = {
  name: 'Acme',
  slug: 'acme',
  adminEmail: 'owner@acme.co',
  adminName: 'Dana',
  locale: 'he',
  billing: {
    planVersionId: 'pv1',
    billingInterval: 'MONTHLY',
    chatVolumeOptionKey: 'chat_50',
    voiceVolumeOptionKey: null,
    monthlyCreditsOverride: 1500,
    trialDays: 14,
    discount: { type: 'PERCENT', value: 20, durationMonths: 3 },
  },
};
const created = { tenant: { id: 't9', name: 'Acme', slug: 'acme', status: 'PENDING_PAYMENT' } };
const parseWith = (body: unknown) =>
  api.post.mockImplementation(async (r: { payload: { parse: (v: unknown) => unknown } }) =>
    r.payload.parse(body),
  );

beforeEach(() => {
  api.post.mockReset();
  writes.on = true;
});

describe('★★ createTenant', () => {
  it('★★ every tenant is held unless BILLING_WRITES=on, before any call: each has a plan', async () => {
    writes.on = false;
    expect(await createTenant(paid)).toEqual({ ok: false, reason: 'held' });
    expect(api.post).not.toHaveBeenCalled();
  });

  it('★ POSTs the form as the route takes it: keys, the trial and the discount; no price', async () => {
    parseWith(created);
    expect(await createTenant(paid)).toEqual({ ok: true, tenantId: 't9' });
    expect(api.post.mock.calls[0]![0]).toMatchObject({
      endpoint: { path: '/api/system/tenants' },
      body: paid,
    });
  });

  it('★★ a 502 is "created, billing incomplete" with the tenant - never "create it again"', async () => {
    api.post.mockRejectedValueOnce(
      new ApiError({
        kind: 'server',
        status: 502,
        developerMessage: 'Tenant created but plan setup did not complete',
        code: 'provisioning_failed',
        errorData: { tenant: { id: 't9', name: 'Acme' }, billing: { canRepair: true } },
      }),
    );
    expect(await createTenant(paid)).toEqual({
      ok: false,
      reason: 'setup_incomplete',
      tenantId: 't9',
    });
  });

  it('★ each refusal its own reason', async () => {
    api.post.mockRejectedValueOnce(
      new ApiError({
        kind: 'conflict',
        status: 409,
        developerMessage: 'A tenant with this slug already exists',
      }),
    );
    expect(await createTenant(paid)).toMatchObject({ reason: 'slug_taken' });
    for (const [code, reason] of [
      ['poc_retired', 'poc_retired'],
      ['plan_not_active', 'plan_gone'],
      ['trial_dates_disagree', 'trial_invalid'],
      ['credits_override_out_of_range', 'credits_invalid'],
      ['discount_value_invalid', 'discount_invalid'],
      ['discount_duration_invalid_for_annual', 'discount_annual'],
      ['currency_not_chargeable', 'not_chargeable'],
    ] as const) {
      api.post.mockRejectedValueOnce(
        new ApiError({ kind: 'validation', status: 400, developerMessage: code, code }),
      );
      expect(await createTenant(paid)).toMatchObject({ reason });
    }
    api.post.mockRejectedValueOnce(
      new ApiError({ kind: 'validation', status: 400, developerMessage: 'Validation failed' }),
    );
    expect(await createTenant(paid)).toMatchObject({ reason: 'invalid' });
  });

  it('★ a 500 or a timeout is "could not confirm" - it may have been created', async () => {
    api.post.mockRejectedValueOnce(new ApiError({ kind: 'timeout' }));
    expect(await createTenant(paid)).toEqual({ ok: false, reason: 'failed' });
  });
});

const selection: PaidSelection = {
  planVersionId: 'pv1',
  billingInterval: 'ANNUAL',
  chatVolumeOptionKey: null,
  voiceVolumeOptionKey: null,
  monthlyCreditsOverride: null,
  trialDays: 14,
  discount: { type: 'PERCENT', value: 20, durationMonths: 12 },
};

describe('★ quoteProvisioning', () => {
  it('asks for the selection by key and reads the server’s figures (PLAN.md 3.2)', async () => {
    parseWith({
      plan: { id: 'pv1', key: 'ai_workforce', version: 4, name: 'AI Workforce', nameHe: null },
      interval: 'ANNUAL',
      currency: 'ILS',
      monthlyPrice: '1990.00',
      fullAmount: '21492.00',
      annualDiscountPercent: 10,
      discountedAmount: '17193.60',
      discount: { type: 'PERCENT', value: 20, durationMonths: 12, endsAt: '2027-12-19' },
      includedCredits: 1250,
      trialDays: 14,
      firstChargeAt: '2026-12-19',
      chargeable: true,
    });
    const result = await quoteProvisioning(selection);
    expect(result).toMatchObject({
      ok: true,
      quote: {
        fullAmount: '21492.00',
        discountedAmount: '17193.60',
        discount: { endsAt: '2027-12-19' },
        firstChargeAt: '2026-12-19',
      },
    });
    expect(api.post.mock.calls[0]![0]).toMatchObject({
      endpoint: { path: '/api/admin/pricing/provisioning/quote' },
      body: selection,
    });
  });

  it('★ the route’s codes, each its own reason; anything else is failed', async () => {
    for (const [code, reason] of [
      ['plan_not_found', 'plan_gone'],
      ['interval_invalid', 'interval_invalid'],
      ['first_charge_in_past', 'trial_invalid'],
      ['discount_duration_invalid', 'discount_invalid'],
      ['discount_duration_invalid_for_annual', 'discount_annual'],
      ['currency_not_chargeable', 'not_chargeable'],
      ['something_new', 'failed'],
    ] as const) {
      api.post.mockRejectedValueOnce(
        new ApiError({ kind: 'validation', status: 400, developerMessage: code, code }),
      );
      expect(await quoteProvisioning(selection)).toEqual({ ok: false, reason });
    }
  });
});
