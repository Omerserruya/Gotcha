import { act, fireEvent, render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { provisionablePlansSchema, tenantBillingSchema } from '@/api/contracts/console';
import consoleEn from '@/i18n/messages/en/console.json';
import consoleHe from '@/i18n/messages/he/console.json';

/** Editing an existing tenant's billing. Mocked: nothing is quoted or saved for real. */
const { create, refresh } = vi.hoisted(() => ({
  create: { quoteProvisioning: vi.fn(), setTenantTerms: vi.fn(), createTenant: vi.fn() },
  refresh: vi.fn(),
}));
vi.mock('./create-actions', () => create);
vi.mock('@/i18n/navigation', () => ({ useRouter: () => ({ refresh }) }));

import { editEffect, TenantTermsEdit } from './TenantTermsEdit';

const plans = provisionablePlansSchema.parse([
  {
    id: 'pv4',
    key: 'ai_workforce',
    name: 'AI Workforce',
    chatVolumeEnabled: false,
    voiceVolumeEnabled: false,
    chatOptions: [],
    voiceOptions: [],
    billingInterval: 'MONTHLY',
    includedCredits: 1250,
  },
]);
const row = (over: object = {}) =>
  tenantBillingSchema.parse({
    mode: 'POC',
    planName: 'POC',
    status: 'ACTIVE',
    interval: null,
    monthlyCredits: 100000,
    creditsLeft: 99786.4,
    hasCard: false,
    chargeDateSet: false,
    firstChargeAt: null,
    aiStopped: false,
    ...over,
  });
const quote = (current: ReturnType<typeof row> | null) => ({
  plan: { id: 'pv4', name: 'AI Workforce', nameHe: null },
  interval: 'MONTHLY',
  currency: 'ILS',
  monthlyPrice: '1990.00',
  fullAmount: '1990.00',
  annualDiscountPercent: 0,
  discountedAmount: '1990.00',
  discount: null,
  includedCredits: 1250,
  trialDays: 14,
  firstChargeAt: '2026-12-19',
  chargeable: true,
  current,
});
/** What the edit asks by default: keep the plan, its own credits, 14 days, no discount. */
const kept = {
  billingInterval: 'MONTHLY',
  chatVolumeOptionKey: null,
  voiceVolumeOptionKey: null,
  monthlyCreditsOverride: null,
  trialDays: 14,
  discount: null,
};

const show = (locale: 'en' | 'he' = 'en') =>
  render(
    <NextIntlClientProvider
      locale={locale}
      messages={{ console: locale === 'he' ? consoleHe : consoleEn }}
    >
      <TenantTermsEdit tenantId="t1" plans={plans} />
    </NextIntlClientProvider>,
  );
const openIt = async () => {
  await act(async () => fireEvent.click(screen.getByTestId('terms-open')));
};

beforeEach(() => {
  create.quoteProvisioning.mockReset();
  create.setTenantTerms.mockReset();
  create.quoteProvisioning.mockResolvedValue({ ok: true, quote: quote(row()) });
});

describe('★★ edit billing on an existing tenant (PLAN.md 3.8)', () => {
  it('★ the effect follows the tenant’s state today', () => {
    expect(editEffect(null)).toBe('starts');
    expect(editEffect(row())).toBe('starts');
    expect(editEffect(row({ mode: 'NONE', planName: null }))).toBe('starts');
    expect(editEffect(row({ mode: 'PLAN', status: 'CANCELED' }))).toBe('starts');
    expect(editEffect(row({ mode: 'PLAN', status: 'ACTIVE' }))).toBe('pauses');
    expect(editEffect(row({ mode: 'PLAN', status: 'TRIALING' }))).toBe('replaces');
  });

  it('★★ a closed card asks nothing', () => {
    show();
    expect(create.quoteProvisioning).not.toHaveBeenCalled();
  });

  it('★★ opened, it asks the tenant’s quote keeping its plan, and draws its billing today', async () => {
    show();
    await openIt();
    expect(create.quoteProvisioning).toHaveBeenCalledWith(kept, 't1');
    const today = screen.getByTestId('terms-today');
    expect(today).toHaveTextContent('POC');
    expect(today).toHaveTextContent('100,000 a month');
    expect(today).toHaveTextContent('99,786 left');
    expect(today).toHaveTextContent('Not set');
    expect(screen.getByTestId('terms-effect')).toHaveTextContent(
      'They move onto AI Workforce with a trial. The first charge is on December 19, 2026',
    );
  });

  it('★ a paying plan is told its charges pause until the date', async () => {
    create.quoteProvisioning.mockResolvedValue({
      ok: true,
      quote: quote(
        row({ mode: 'PLAN', planName: 'AI Workforce', status: 'ACTIVE', hasCard: true }),
      ),
    });
    show();
    await openIt();
    expect(screen.getByTestId('terms-effect')).toHaveTextContent(
      'No charge until December 19, 2026.',
    );
  });

  it('★★ a refused quote says why, and Save stays off', async () => {
    create.quoteProvisioning.mockResolvedValue({ ok: false, reason: 'in_dunning' });
    show();
    await openIt();
    expect(screen.getByTestId('edit-quote-refused')).toHaveTextContent('unpaid charge');
    expect(screen.getByTestId('terms-submit-open')).toBeDisabled();
  });

  it('★★ Save sends what was quoted, to this tenant', async () => {
    create.setTenantTerms.mockResolvedValue({ ok: true, firstChargeAt: '2026-12-19' });
    show();
    await openIt();
    fireEvent.click(screen.getByTestId('terms-submit-open'));
    await act(async () => fireEvent.click(screen.getByTestId('terms-submit-yes')));
    expect(create.setTenantTerms).toHaveBeenCalledWith('t1', kept);
    expect(screen.getByTestId('terms-submit-outcome')).toHaveTextContent(
      'Saved. The first charge is on December 19, 2026.',
    );
  });

  it('★ a changed credits number is sent as the override', async () => {
    show();
    await openIt();
    await act(async () =>
      fireEvent.change(screen.getByTestId('edit-credits'), { target: { value: '2000' } }),
    );
    expect(create.quoteProvisioning).toHaveBeenLastCalledWith(
      { ...kept, monthlyCreditsOverride: 2000 },
      't1',
    );
  });

  it('★ a held save says so', async () => {
    create.setTenantTerms.mockResolvedValue({ ok: false, reason: 'held' });
    show('he');
    await openIt();
    fireEvent.click(screen.getByTestId('terms-submit-open'));
    await act(async () => fireEvent.click(screen.getByTestId('terms-submit-yes')));
    expect(screen.getByTestId('terms-submit-outcome')).toHaveTextContent(
      'כתיבות חיוב כבויות בסביבה הזו',
    );
  });
});
