import { act, fireEvent, render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import billingEn from '@/i18n/messages/en/billing.json';

/** Mocked: nothing is canceled. */
const { action } = vi.hoisted(() => ({ action: { cancelSubscription: vi.fn() } }));
vi.mock('./cancel-action', () => action);
vi.mock('@/features/support/SupportRefused', () => ({
  SupportRefused: ({ children }: { children: React.ReactNode }) => children,
}));

import { CancelPlan } from './CancelPlan';

const show = (until: string | null = 'January 4', trialing = false) =>
  render(
    <NextIntlClientProvider locale="en" messages={{ billing: billingEn }}>
      <CancelPlan plan="AI Workforce" until={until} trialing={trialing} />
    </NextIntlClientProvider>,
  );

beforeEach(() => {
  action.cancelSubscription.mockReset();
});

describe('★★ cancel anytime', () => {
  it('★ asked first, with until when it stays on; Keep it cancels nothing', () => {
    show();
    fireEvent.click(screen.getByTestId('cancel-plan-open'));
    expect(screen.getByRole('alertdialog')).toHaveTextContent(
      'Cancel your subscription? AI Workforce stays on until January 4, and nothing more is charged.',
    );
    fireEvent.click(screen.getByTestId('cancel-plan-no'));
    expect(action.cancelSubscription).not.toHaveBeenCalled();
    expect(screen.getByTestId('cancel-plan-open')).toBeInTheDocument();
  });

  it('★★ confirmed: canceled, and said so', async () => {
    action.cancelSubscription.mockResolvedValue({ ok: true });
    show();
    fireEvent.click(screen.getByTestId('cancel-plan-open'));
    await act(async () => fireEvent.click(screen.getByTestId('cancel-plan-yes')));
    expect(action.cancelSubscription).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('status')).toHaveTextContent(
      'Canceled. AI Workforce stays on until January 4',
    );
  });

  it('★★ in a trial: immediate and nothing charged - asked and said that way', async () => {
    action.cancelSubscription.mockResolvedValue({ ok: true });
    show('December 19', true);
    fireEvent.click(screen.getByTestId('cancel-plan-open'));
    expect(screen.getByRole('alertdialog')).toHaveTextContent(
      'Cancel your trial? It ends now and nothing is charged.',
    );
    expect(screen.getByRole('alertdialog')).not.toHaveTextContent('stays on until');
    await act(async () => fireEvent.click(screen.getByTestId('cancel-plan-yes')));
    expect(screen.getByRole('status')).toHaveTextContent(
      'Your trial has ended and nothing was charged.',
    );
  });

  it('★ held, refused or unconfirmed: each said, never "canceled"', async () => {
    for (const [reason, words] of [
      ['held', 'nothing was canceled from here'],
      ['forbidden', 'needs the billing permission'],
      ['failed', 'couldn’t confirm the cancellation'],
      ['no_subscription', 'no subscription to cancel'],
      ['already_canceled', 'already canceled'],
    ] as const) {
      action.cancelSubscription.mockResolvedValueOnce({ ok: false, reason });
      const { unmount } = show();
      fireEvent.click(screen.getByTestId('cancel-plan-open'));
      await act(async () => fireEvent.click(screen.getByTestId('cancel-plan-yes')));
      expect(screen.getByRole('alert')).toHaveTextContent(words);
      expect(screen.queryByTestId('cancel-done')).toBeNull();
      unmount();
    }
  });

  it('★ a rejected action reads as unconfirmed', async () => {
    action.cancelSubscription.mockRejectedValue(new Error('Failed to fetch'));
    show(null);
    fireEvent.click(screen.getByTestId('cancel-plan-open'));
    expect(screen.getByRole('alertdialog')).toHaveTextContent('until the end of the period');
    await act(async () => fireEvent.click(screen.getByTestId('cancel-plan-yes')));
    expect(screen.getByRole('alert')).toHaveTextContent('couldn’t confirm the cancellation');
  });
});
