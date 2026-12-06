import { describe, expect, it } from 'vitest';

import { tenantBillingSchema } from '@/api/contracts/console';

import { billingBadge } from './billing-badge';

const row = (over: object) =>
  tenantBillingSchema.parse({ mode: 'PLAN', status: 'ACTIVE', ...over });

describe('★★ the list’s billing badge comes from the row’s billing', () => {
  it('★ each state its own word', () => {
    expect(billingBadge(row({ mode: 'POC' }))).toEqual({ kind: 'poc' });
    expect(billingBadge(row({ mode: 'NONE', status: null }))).toEqual({ kind: 'none' });
    expect(billingBadge(row({}))).toEqual({ kind: 'paying' });
    expect(billingBadge(row({ status: 'CANCELED' }))).toEqual({ kind: 'canceled' });
    expect(billingBadge(row({ status: 'PAST_DUE' }))).toEqual({ kind: 'dunning' });
    expect(billingBadge(row({ status: 'SOMETHING_NEW' }))).toEqual({ kind: 'other' });
  });

  it('★★ a trial until the date the console set, else its end', () => {
    expect(
      billingBadge(
        row({
          status: 'TRIALING',
          firstChargeAt: '2026-12-19',
          trialEndsAt: '2026-12-20T00:00:00Z',
        }),
      ),
    ).toEqual({ kind: 'trial', until: '2026-12-19' });
    expect(billingBadge(row({ status: 'TRIALING', trialEndsAt: '2026-12-20T00:00:00Z' }))).toEqual({
      kind: 'trial',
      until: '2026-12-20T00:00:00Z',
    });
  });

  it('★★ the AI stopped outranks the trial and the POC', () => {
    expect(billingBadge(row({ status: 'TRIALING', aiStopped: true }))).toEqual({ kind: 'stopped' });
    expect(billingBadge(row({ mode: 'POC', aiStopped: true }))).toEqual({ kind: 'stopped' });
  });
});
