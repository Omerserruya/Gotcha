import { render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

import billingEn from '@/i18n/messages/en/billing.json';
import billingHe from '@/i18n/messages/he/billing.json';

/** The card entry is mocked: no session is ever started. */
vi.mock('./card-session', () => ({ startCardSession: vi.fn() }));
vi.mock('@/features/support/SupportRefused', () => ({
  SupportRefused: ({ children }: { children: React.ReactNode }) => children,
}));

import { TrialBanner } from './TrialBanner';
import type { TrialPhase } from './trial-phase';

const show = (phase: TrialPhase, locale: 'en' | 'he' = 'en', live = true) =>
  render(
    <NextIntlClientProvider
      locale={locale}
      timeZone="UTC"
      messages={{ billing: locale === 'en' ? billingEn : billingHe }}
    >
      <TrialBanner phase={phase} endsAt="2026-12-19T10:00:00.000Z" live={live} />
    </NextIntlClientProvider>,
  );

describe('★★ the trial banner', () => {
  it('4 days: the count and the date the AI needs a card by', () => {
    show({ phase: 'days', days: 4 });
    expect(screen.getByTestId('trial-banner')).toHaveTextContent(
      '4 days left in your trial. Add a card so the AI keeps working after December 19.',
    );
    expect(screen.getByRole('status')).toBe(screen.getByTestId('trial-banner'));
  });

  it('the day before and the day itself', () => {
    show({ phase: 'tomorrow' });
    expect(screen.getByTestId('trial-banner')).toHaveTextContent('Your trial ends tomorrow.');
  });

  it('★ after: the AI has stopped, said as an alert', () => {
    show({ phase: 'ended' });
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Your trial has ended, and the AI stopped answering customers. Add a card to turn it back on.',
    );
  });

  it('★★ no dead end: its button is the card entry, right here', () => {
    show({ phase: 'today' });
    expect(screen.getByTestId('trial-add-card')).toHaveTextContent('Add a card');
  });

  it('in Hebrew', () => {
    show({ phase: 'days', days: 3 }, 'he');
    expect(screen.getByTestId('trial-banner')).toHaveTextContent('נשארו 3 ימים לתקופת הניסיון');
    expect(screen.getByTestId('trial-add-card')).toHaveTextContent('הוספת כרטיס');
  });
});
