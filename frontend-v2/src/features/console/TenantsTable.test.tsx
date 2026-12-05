import { render, screen, within } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { tenantRowSchema, type ProvisioningStatus } from '@/api/contracts/console';
import consoleEn from '@/i18n/messages/en/console.json';
import consoleHe from '@/i18n/messages/he/console.json';

vi.mock('@/i18n/navigation', () => ({
  Link: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

import { TenantsTable } from './TenantsTable';

const tenant = (id: string, over: Record<string, unknown> = {}) =>
  tenantRowSchema.parse({
    id,
    name: `Org ${id}`,
    slug: `org-${id}`,
    status: 'ACTIVE',
    isActive: true,
    createdAt: '2026-10-01T09:00:00.000Z',
    _count: { users: 4, conversations: 2, channelAccounts: 1 },
    planAccess: { state: 'ACTIVE_PAID', label: 'Paid plan', active: true, needsReview: false },
    ...over,
  });
const request = (state: string): ProvisioningStatus => ({
  id: 'p',
  state,
  mode: 'PAID_PLAN',
  attemptCount: 1,
  lastAttemptAt: null,
  lastFailureCode: null,
  lastFailureMessage: null,
  canRepair: true,
  canResend: false,
});

const show = (
  props: Partial<Parameters<typeof TenantsTable>[0]> & {
    tenants: Parameters<typeof TenantsTable>[0]['tenants'];
  },
  locale: 'en' | 'he' = 'en',
) =>
  render(
    <NextIntlClientProvider
      locale={locale}
      messages={{ console: locale === 'he' ? consoleHe : consoleEn }}
    >
      <TenantsTable total={props.tenants.length} provisioning={{}} search="" {...props} />
    </NextIntlClientProvider>,
  );

const rowOf = (id: string) => screen.getByTestId(`tenant-${id}`);

describe('★★ the tenants table', () => {
  it('★ each row: name, slug, the counts, the plan and the status', () => {
    show({ tenants: [tenant('a')] });
    const row = rowOf('a');
    expect(row).toHaveTextContent('Org a');
    expect(row).toHaveTextContent('org-a');
    expect(
      within(row)
        .getAllByRole('cell')
        .map((c) => c.textContent),
    ).toEqual([
      'Org aorg-a',
      '-',
      '-',
      '-',
      '-',
      '4 users2 open conversations · 1 channel',
      '-Active',
    ]);
  });

  it('★ the name opens the tenant’s own page', () => {
    show({ tenants: [tenant('a')] });
    expect(within(rowOf('a')).getByRole('link')).toHaveAttribute('href', '/system/tenants/a');
  });

  it('★★ the plan badge comes from the row’s billing, never the plan resolver', () => {
    const billing = (over: object) => ({ mode: 'PLAN', status: 'ACTIVE', ...over });
    show({
      tenants: [
        tenant('poc', { billing: billing({ mode: 'POC' }) }),
        tenant('none', { billing: billing({ mode: 'NONE', status: null }) }),
        tenant('trial', { billing: billing({ status: 'TRIALING', firstChargeAt: '2026-12-19' }) }),
        tenant('paying', { billing: billing({}) }),
        tenant('stopped', { billing: billing({ status: 'TRIALING', aiStopped: true }) }),
        tenant('unread', { billing: null }),
      ],
    });
    const badge = (id: string) => within(rowOf(id)).getByTestId('tenant-plan');
    expect(badge('poc')).toHaveTextContent(/^POC$/);
    expect(badge('none')).toHaveTextContent(/^No plan$/);
    expect(badge('trial')).toHaveTextContent(/^Trial until Dec 19$/);
    expect(badge('paying')).toHaveTextContent(/^Paying$/);
    expect(badge('stopped')).toHaveTextContent(/^AI stopped$/);
    // Billing not read: "-", like every billing cell, never a guessed plan.
    expect(badge('unread')).toHaveTextContent(/^-$/);
    // Every row's plan access said "paid plan"; no badge repeats it.
    expect(screen.queryByText('Paid plan')).toBeNull();
  });

  it('★★ awaiting payment: the tenant’s own request decides which problem it is', () => {
    show({
      tenants: [
        tenant('ready', { status: 'PENDING_PAYMENT' }),
        tenant('none', { status: 'PENDING_PAYMENT' }),
        tenant('failed', { status: 'PENDING_PAYMENT' }),
        tenant('unread', { status: 'PENDING_PAYMENT' }),
      ],
      provisioning: {
        ready: request('COMPLETED'),
        none: null,
        failed: request('FAILED_RETRYABLE'),
      },
    });
    const status = (id: string) => within(rowOf(id)).getByTestId('tenant-status');
    expect(status('ready')).toHaveTextContent(/^Pending payment$/);
    expect(status('none')).toHaveTextContent(/^Billing setup incomplete$/);
    expect(status('failed')).toHaveTextContent(/^Billing setup incomplete$/);
    expect(status('unread')).toHaveTextContent(/^Billing state unread$/);
  });

  it('★ disabled outranks the status - a disabled ACTIVE tenant cannot sign in', () => {
    show({ tenants: [tenant('a', { isActive: false })] });
    expect(within(rowOf('a')).getByTestId('tenant-status')).toHaveTextContent(/^Disabled$/);
  });

  it('a count the route did not send is "-", never 0', () => {
    show({ tenants: [tenant('a', { _count: undefined })] });
    const cells = within(rowOf('a')).getAllByRole('cell');
    expect(cells.slice(1, 4).map((c) => c.textContent)).toEqual(['-', '-', '-']);
  });

  it('★ more than one page: says how many it is showing of how many', () => {
    show({ tenants: [tenant('a'), tenant('b')], total: 75 });
    expect(screen.getByTestId('tenants-shown')).toHaveTextContent(
      'Showing the newest 2 of 75. Search to find the others.',
    );
  });

  it('one page: no count line', () => {
    show({ tenants: [tenant('a')] });
    expect(screen.queryByTestId('tenants-shown')).toBeNull();
  });

  it('★ empty, and a search that matches nothing, are two sentences', () => {
    const { unmount } = show({ tenants: [] });
    expect(screen.getByTestId('tenants-empty')).toHaveTextContent('There are no tenants yet.');
    unmount();
    show({ tenants: [], search: 'acme' });
    expect(screen.getByTestId('tenants-empty')).toHaveTextContent('contains “acme”');
  });

  it('in Hebrew', () => {
    show(
      {
        tenants: [
          tenant('a', {
            billing: { mode: 'PLAN', status: 'TRIALING', firstChargeAt: '2026-12-19' },
          }),
        ],
      },
      'he',
    );
    expect(within(rowOf('a')).getByTestId('tenant-plan')).toHaveTextContent(/^ניסיון עד 19 בדצמ׳$/);
    expect(within(rowOf('a')).getByTestId('tenant-status')).toHaveTextContent('פעיל');
  });
});

describe('★★ the billing columns (PLAN.md 3.7)', () => {
  const billing = (over: object = {}) => ({
    mode: 'POC',
    planKey: 'poc',
    planVersion: 1,
    planName: 'POC',
    status: 'ACTIVE',
    interval: null,
    monthlyCredits: 100000,
    creditsLeft: 99786.4,
    hasCard: false,
    chargeDateSet: false,
    firstChargeAt: null,
    trialEndsAt: null,
    currentPeriodEnd: null,
    aiStopped: false,
    ...over,
  });

  it('★ the mode, credits a month and left, the card, and the date the console set', () => {
    show({
      tenants: [
        tenant('a', { billing: billing() }),
        tenant('b', {
          billing: billing({
            mode: 'PLAN',
            planName: 'AI Workforce',
            status: 'TRIALING',
            monthlyCredits: 1250,
            creditsLeft: 812,
            hasCard: true,
            chargeDateSet: true,
            firstChargeAt: '2026-12-19',
          }),
        }),
        tenant('c', {
          billing: billing({ mode: 'NONE', planName: null, monthlyCredits: null, creditsLeft: 0 }),
        }),
      ],
    });
    const cell = (id: string, key: string) => within(rowOf(id)).getByTestId(`tenant-${key}`);
    expect(cell('a', 'mode')).toHaveTextContent(/^POC$/);
    expect(cell('a', 'credits')).toHaveTextContent('100,000 a month99,786 left');
    expect(cell('a', 'card')).toHaveTextContent('No');
    expect(cell('a', 'firstCharge')).toHaveTextContent('Not set');
    expect(cell('b', 'mode')).toHaveTextContent('PlanAI Workforce');
    expect(cell('b', 'card')).toHaveTextContent('Yes');
    expect(cell('b', 'firstCharge')).toHaveTextContent('Dec 19, 2026');
    expect(cell('c', 'mode')).toHaveTextContent(/^None$/);
    expect(cell('c', 'credits')).toHaveTextContent('-0 left');
  });

  it('★★ a date the console never set reads "Not set", even with a trial end', () => {
    show({
      tenants: [
        tenant('a', {
          billing: billing({ chargeDateSet: false, firstChargeAt: '2026-12-19' }),
        }),
      ],
    });
    expect(within(rowOf('a')).getByTestId('tenant-firstCharge')).toHaveTextContent(/^Not set$/);
  });

  it('★ the AI stopped is said under the date', () => {
    show({
      tenants: [
        tenant('a', {
          billing: billing({ chargeDateSet: true, firstChargeAt: '2026-12-01', aiStopped: true }),
        }),
      ],
    });
    expect(within(rowOf('a')).getByTestId('tenant-firstCharge')).toHaveTextContent(
      'Dec 1, 2026AI stopped',
    );
  });

  it('★★ unread billing is "-" in every cell, never "No" or "None"', () => {
    show({ tenants: [tenant('a', { billing: null }), tenant('b')] });
    for (const id of ['a', 'b']) {
      for (const key of ['mode', 'credits', 'card', 'firstCharge']) {
        expect(within(rowOf(id)).getByTestId(`tenant-${key}`)).toHaveTextContent(/^-$/);
      }
    }
  });

  it('in Hebrew', () => {
    show(
      {
        tenants: [tenant('a', { billing: billing({ hasCard: false, aiStopped: true }) })],
      },
      'he',
    );
    expect(within(rowOf('a')).getByTestId('tenant-card')).toHaveTextContent('אין');
    expect(within(rowOf('a')).getByTestId('tenant-credits')).toHaveTextContent('בחודש');
    expect(within(rowOf('a')).getByTestId('tenant-firstCharge')).toHaveTextContent('לא נקבע');
  });
});

describe('★ usage: one column, each count in words', () => {
  it('★ plural by count; a count the route did not send is "-"', () => {
    show({
      tenants: [
        tenant('a', { _count: { users: 1, conversations: 1, channelAccounts: 3 } }),
        tenant('b', { _count: { users: 2, conversations: null, channelAccounts: 0 } }),
      ],
    });
    expect(within(rowOf('a')).getByTestId('tenant-usage')).toHaveTextContent(
      '1 user1 open conversation · 3 channels',
    );
    expect(within(rowOf('b')).getByTestId('tenant-usage')).toHaveTextContent(
      '2 users- · 0 channels',
    );
  });

  it('in Hebrew', () => {
    show(
      { tenants: [tenant('a', { _count: { users: 1, conversations: 5, channelAccounts: 1 } })] },
      'he',
    );
    expect(within(rowOf('a')).getByTestId('tenant-usage')).toHaveTextContent(
      'משתמש אחד5 שיחות פתוחות · ערוץ אחד',
    );
  });
});
