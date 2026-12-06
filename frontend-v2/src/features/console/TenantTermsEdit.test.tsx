import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  planAccessSchema,
  provisionablePlansSchema,
  tenantBillingSchema,
} from '@/api/contracts/console';
import consoleEn from '@/i18n/messages/en/console.json';
import consoleHe from '@/i18n/messages/he/console.json';

/** Editing an existing tenant's billing. Mocked: nothing is quoted or saved for real. */
const { create, edit, refresh } = vi.hoisted(() => ({
  create: { quoteProvisioning: vi.fn(), setTenantTerms: vi.fn(), createTenant: vi.fn() },
  edit: { manualBillingEdit: vi.fn() },
  refresh: vi.fn(),
}));
vi.mock('./create-actions', () => create);
vi.mock('./edit-actions', () => edit);
vi.mock('./actions', () => ({
  repairBilling: vi.fn(),
  resendPaymentLink: vi.fn(),
  assignPaidPlan: vi.fn(),
}));
vi.mock('@/i18n/navigation', () => ({ useRouter: () => ({ refresh }) }));

import { dayAfter, dotted, jerusalemToday } from './billing-terms';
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

const show = (locale: 'en' | 'he' = 'en', state = 'ACTIVE_POC') =>
  render(
    <NextIntlClientProvider
      locale={locale}
      messages={{ console: locale === 'he' ? consoleHe : consoleEn }}
    >
      <TenantTermsEdit
        tenantId="t1"
        plans={plans}
        billing={{
          status: 'ACTIVE',
          access: planAccessSchema.parse({ state, label: 'POC', active: true }),
          provisioning: null,
          plans: undefined,
        }}
      />
    </NextIntlClientProvider>,
  );
const openIt = async () => {
  await act(async () => fireEvent.click(screen.getByTestId('terms-open')));
};

beforeEach(() => {
  edit.manualBillingEdit.mockReset();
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

  it('★★ on a POC the empty plan choice says it moves onto AI Workforce; on any other plan it keeps it (Omer 06.12)', async () => {
    const empty = () =>
      screen.getByTestId('edit-plan').querySelector('option[value=""]')?.textContent;
    const first = show();
    await openIt();
    expect(empty()).toBe('Move to AI Workforce');
    first.unmount();
    const he = show('he');
    await openIt();
    expect(empty()).toBe('מעבר לחבילת צוות הבינה המלאכותית');
    he.unmount();
    for (const state of ['ACTIVE_PAID', 'ACTIVE_TRIAL', 'EXPIRED', 'MISSING']) {
      const other = show('en', state);
      await openIt();
      expect(empty()).toBe('Keep the current plan');
      other.unmount();
    }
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

  it('★★ the trial’s days and date move each other, counted from today (Omer 06.12)', async () => {
    show();
    await openIt();
    const today = jerusalemToday();
    const days = screen.getByTestId('edit-trial-days');
    const date = screen.getByTestId('edit-first-charge');
    expect(date).toHaveValue(dotted(dayAfter(today, 14)));
    await act(async () => fireEvent.change(days, { target: { value: '0' } }));
    expect(date).toHaveValue(dotted(today));
    await act(async () =>
      fireEvent.change(date, { target: { value: dotted(dayAfter(today, 45)) } }),
    );
    expect(days).toHaveValue('45');
    expect(create.quoteProvisioning).toHaveBeenLastCalledWith({ ...kept, trialDays: 45 }, 't1');
    await act(async () =>
      fireEvent.change(date, { target: { value: dotted(dayAfter(today, 366)) } }),
    );
    expect(days).toHaveValue('45');
    expect(screen.getByText(/Write a day from today to/)).toBeInTheDocument();
    expect(screen.queryByTestId('edit-trial-line')).toBeNull();
    // The effect would name the last good date: hidden too.
    expect(screen.queryByTestId('terms-effect')).toBeNull();
    await act(async () => fireEvent.change(days, { target: { value: '30' } }));
    expect(date).toHaveValue(dotted(dayAfter(today, 30)));
    expect(screen.getByTestId('edit-trial-line')).toBeInTheDocument();
    expect(screen.getByTestId('terms-effect')).toBeInTheDocument();
    await act(async () => fireEvent.change(days, { target: { value: '' } }));
    expect(date).toHaveValue('');
    expect(screen.getByTestId('terms-submit-open')).toBeDisabled();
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

describe('★★ one billing card (Supervisor 05.12)', () => {
  it('★★ the setup facts are inside it, closed and open, with no card or title of their own', async () => {
    show();
    const card = screen.getByTestId('tenant-terms');
    const setup = screen.getByTestId('tenant-billing');
    expect(card).toContainElement(setup);
    expect(setup.tagName).toBe('DIV');
    expect(screen.getAllByRole('heading', { level: 2 })).toHaveLength(1);
    expect(setup).toHaveTextContent(consoleEn.billingPanel.setupNone);
    // The plan is the organization card's line; the setup does not repeat it.
    expect(within(setup).queryByText(consoleEn.billingPanel.plan)).toBeNull();
    await openIt();
    expect(screen.getByTestId('tenant-terms')).toContainElement(
      screen.getByTestId('tenant-billing'),
    );
  });

  it('★★ no plan, end date or POC edit: credits only, a one-off grant under its own label', async () => {
    show();
    for (const gone of ['Switch to POC', 'Set end date', 'Change plan']) {
      expect(screen.queryByText(gone)).toBeNull();
    }
    const grant = screen.getByTestId('credit-grant');
    expect(screen.getByTestId('tenant-terms')).toContainElement(grant);
    expect(grant).toHaveTextContent(consoleEn.terms.grant.title);
    const submit = () => screen.getByTestId('credit-grant-submit-open');
    const credits = screen.getByLabelText(consoleEn.edit.plan.credits);
    for (const bad of ['0', '-5', '2.5', '1000001', 'ten']) {
      fireEvent.change(credits, { target: { value: bad } });
      expect(submit()).toBeDisabled();
    }
    fireEvent.change(credits, { target: { value: '250' } });
    fireEvent.click(submit());
    const group = screen.getByRole('group');
    expect(group).toHaveTextContent(
      "250 credits are added to the tenant's balance, with no charge.",
    );
    expect(group).toHaveTextContent(consoleEn.edit.plan.renewalUnchanged);
    edit.manualBillingEdit.mockResolvedValue({
      ok: true,
      renewal: 'unchanged',
      after: null,
      warnings: [],
    });
    fireEvent.change(screen.getByLabelText(consoleEn.edit.reason), {
      target: { value: 'goodwill' },
    });
    await act(async () => fireEvent.click(screen.getByTestId('credit-grant-submit-yes')));
    expect(edit.manualBillingEdit).toHaveBeenCalledWith(
      't1',
      { action: 'add_credits', units: 250 },
      'goodwill',
    );
    expect(screen.getByRole('status')).toHaveTextContent(consoleEn.edit.plan.done.add_credits);
    // A grant is never a quote or a terms save.
    expect(create.setTenantTerms).not.toHaveBeenCalled();
  });
});
