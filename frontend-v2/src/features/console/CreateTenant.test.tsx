import { act, fireEvent, render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { provisionablePlansSchema, provisioningQuoteSchema } from '@/api/contracts/console';
import consoleEn from '@/i18n/messages/en/console.json';
import consoleHe from '@/i18n/messages/he/console.json';

/** Creating a tenant. Mocked: nothing is created, nothing is quoted for real. */
const { create, refresh } = vi.hoisted(() => ({
  create: { createTenant: vi.fn(), quoteProvisioning: vi.fn() },
  refresh: vi.fn(),
}));
vi.mock('./create-actions', () => create);
vi.mock('./actions', () => ({}));
vi.mock('./coupon-actions', () => ({}));
vi.mock('@/i18n/navigation', () => ({ useRouter: () => ({ refresh }) }));

import { dayAfter, daysUntil, dotted, fromDotted, jerusalemToday } from './billing-terms';
import { CreateTenant, slugify } from './CreateTenant';

const plans = provisionablePlansSchema.parse([
  {
    id: 'pv1',
    key: 'growth',
    name: 'Growth',
    chatVolumeEnabled: true,
    voiceVolumeEnabled: false,
    chatOptions: [
      { key: 'chat_50', dailyVolume: 50, additionalCredits: 0, additionalPrice: '100' },
    ],
    voiceOptions: [],
    billingInterval: 'MONTHLY',
    includedCredits: 1250,
  },
  {
    id: 'pv2',
    key: 'growth_annual',
    name: 'Growth, annual',
    chatVolumeEnabled: false,
    voiceVolumeEnabled: false,
    chatOptions: [],
    voiceOptions: [],
    billingInterval: 'ANNUAL',
    includedCredits: 1250,
  },
]);
/** The asks for a plain selection: the default trial, no discount. */
const asked = (more: object = {}) => ({
  planVersionId: 'pv1',
  billingInterval: 'MONTHLY',
  chatVolumeOptionKey: null,
  voiceVolumeOptionKey: null,
  monthlyCreditsOverride: null,
  trialDays: 14,
  discount: null,
  ...more,
});
const today = jerusalemToday();
/** The server's quote (PLAN.md 3.2): no discount, chargeable. */
const quote = {
  plan: { id: 'pv1', name: 'Growth', nameHe: null },
  interval: 'MONTHLY',
  currency: 'ILS',
  monthlyPrice: '599.00',
  fullAmount: '599.00',
  annualDiscountPercent: 0,
  discountedAmount: '599.00',
  discount: null,
  includedCredits: 1250,
  trialDays: 14,
  firstChargeAt: '2026-12-19',
  chargeable: true,
};

const show = (props: Partial<Parameters<typeof CreateTenant>[0]> = {}) =>
  render(
    <NextIntlClientProvider locale="en" messages={{ console: consoleEn }}>
      <CreateTenant plans={plans} {...props} />
    </NextIntlClientProvider>,
  );
const type = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
const fillWho = () => {
  type('Organization name', 'Acme Ltd');
  type("Admin's name", 'Dana');
  type("Admin's email", 'dana@acme.co');
};

beforeEach(() => {
  create.createTenant.mockReset();
  create.quoteProvisioning.mockReset();
  create.quoteProvisioning.mockResolvedValue({ ok: true, quote });
});

describe('★★ creating a tenant', () => {
  it('slugify is the route’s rule', () => {
    expect(slugify('  Acme Ltd. (IL) ')).toBe('acme-ltd-il');
  });

  it('★ the slug follows the name until it is edited', async () => {
    show();
    fireEvent.click(screen.getByTestId('create-open'));
    type('Organization name', 'Acme Ltd');
    expect(screen.getByLabelText('Slug')).toHaveValue('acme-ltd');
    type('Slug', 'acme');
    type('Organization name', 'Acme Group');
    expect(screen.getByLabelText('Slug')).toHaveValue('acme');
  });

  it('★★ paid: the SERVER’s quote, asked again on every change; no quote, no create', async () => {
    show();
    fireEvent.click(screen.getByTestId('create-open'));
    fillWho();
    expect(screen.getByTestId('create-submit-open')).toBeDisabled();
    await act(async () => {
      fireEvent.change(screen.getByTestId('create-plan'), { target: { value: 'pv1' } });
    });
    expect(create.quoteProvisioning).toHaveBeenLastCalledWith(asked());
    await act(async () => {
      fireEvent.change(screen.getByTestId('create-chat'), { target: { value: 'chat_50' } });
    });
    expect(create.quoteProvisioning).toHaveBeenLastCalledWith(
      asked({ chatVolumeOptionKey: 'chat_50' }),
    );
    expect(screen.getByTestId('create-quote')).toHaveTextContent('599');
    expect(screen.queryByTestId('create-not-chargeable')).toBeNull();
    expect(screen.getByTestId('create-submit-open')).toBeEnabled();
  });

  it('★★ an answer counts only for the selection it was asked for - never a stale price', async () => {
    let answerChat!: (value: unknown) => void;
    show();
    fireEvent.click(screen.getByTestId('create-open'));
    fillWho();
    await act(async () => {
      fireEvent.change(screen.getByTestId('create-plan'), { target: { value: 'pv1' } });
    });
    expect(screen.getByTestId('create-quote')).toHaveTextContent('599');
    create.quoteProvisioning.mockReturnValueOnce(new Promise((resolve) => (answerChat = resolve)));
    await act(async () => {
      fireEvent.change(screen.getByTestId('create-chat'), { target: { value: 'chat_50' } });
    });
    // The plan's earlier price must not stand for the new selection.
    expect(screen.queryByTestId('create-quote')).toBeNull();
    expect(screen.getByTestId('create-submit-open')).toBeDisabled();
    await act(async () => answerChat({ ok: true, quote: { ...quote, fullAmount: '699.00' } }));
    expect(screen.getByTestId('create-quote')).toHaveTextContent('699');
    expect(screen.getByTestId('create-submit-open')).toBeEnabled();
  });

  it('★ a refused quote is said, and blocks creating', async () => {
    create.quoteProvisioning.mockResolvedValue({ ok: false, reason: 'plan_gone' });
    show();
    fireEvent.click(screen.getByTestId('create-open'));
    fillWho();
    await act(async () => {
      fireEvent.change(screen.getByTestId('create-plan'), { target: { value: 'pv1' } });
    });
    expect(screen.getByTestId('create-quote-refused')).toHaveTextContent('no longer available');
    expect(screen.getByTestId('create-submit-open')).toBeDisabled();
  });

  it('★★ confirmed, then created: the form as the route takes it', async () => {
    create.createTenant.mockResolvedValue({ ok: true, tenantId: 't9' });
    show();
    fireEvent.click(screen.getByTestId('create-open'));
    fillWho();
    await act(async () => {
      fireEvent.change(screen.getByTestId('create-plan'), { target: { value: 'pv1' } });
    });
    fireEvent.click(screen.getByTestId('create-submit-open'));
    expect(screen.getByRole('group', { name: 'Create tenant' })).toHaveTextContent(
      'Create Acme Ltd on Growth, with a 14-day trial?',
    );
    expect(screen.getByRole('group', { name: 'Create tenant' })).toHaveTextContent(
      'dana@acme.co is emailed a setup link.',
    );
    await act(async () => fireEvent.click(screen.getByTestId('create-submit-yes')));
    expect(create.createTenant).toHaveBeenCalledWith({
      name: 'Acme Ltd',
      slug: 'acme-ltd',
      adminEmail: 'dana@acme.co',
      adminName: 'Dana',
      locale: 'he',
      billing: asked(),
    });
    expect(screen.getByRole('status')).toHaveTextContent('Acme Ltd was created.');
  });

  it('★★ created but billing incomplete: repair, never create again', async () => {
    create.createTenant.mockResolvedValue({
      ok: false,
      reason: 'setup_incomplete',
      tenantId: 't9',
    });
    show();
    fireEvent.click(screen.getByTestId('create-open'));
    fillWho();
    await act(async () => {
      fireEvent.change(screen.getByTestId('create-plan'), { target: { value: 'pv1' } });
    });
    fireEvent.click(screen.getByTestId('create-submit-open'));
    await act(async () => fireEvent.click(screen.getByTestId('create-submit-yes')));
    expect(screen.getByRole('alert')).toHaveTextContent("don't create it again");
  });

  it('★★ no POC: a plan is always chosen, and nothing creates without one', () => {
    show();
    fireEvent.click(screen.getByTestId('create-open'));
    fillWho();
    expect(screen.queryByTestId('mode-POC')).toBeNull();
    expect(screen.queryByText('POC')).toBeNull();
    expect(screen.getByTestId('create-submit-open')).toBeDisabled();
  });

  it('★ a currency that cannot be charged yet: said, and nothing is created on it', async () => {
    create.quoteProvisioning.mockResolvedValue({
      ok: true,
      quote: { ...quote, chargeable: false },
    });
    show();
    fireEvent.click(screen.getByTestId('create-open'));
    fillWho();
    await act(async () => {
      fireEvent.change(screen.getByTestId('create-plan'), { target: { value: 'pv1' } });
    });
    expect(screen.getByTestId('create-not-chargeable')).toBeInTheDocument();
    expect(screen.getByTestId('create-submit-open')).toBeDisabled();
  });

  it('★★ monthly or annual is sent with the plan; annual offers only 12 months or forever', async () => {
    show();
    fireEvent.click(screen.getByTestId('create-open'));
    const options = () =>
      [...screen.getByTestId('create-plan').querySelectorAll('option')].map((o) => o.value);
    expect(screen.getByTestId('interval-MONTHLY')).toHaveAttribute('aria-checked', 'true');
    // One plan version serves both periods: the list does not change.
    expect(options()).toEqual(['', 'pv1', 'pv2']);
    await act(async () => {
      fireEvent.change(screen.getByTestId('create-plan'), { target: { value: 'pv1' } });
    });
    fireEvent.click(screen.getByTestId('discount-PERCENT'));
    await act(async () => type('Percent off', '20'));
    await act(async () => fireEvent.click(screen.getByTestId('interval-ANNUAL')));
    const durations = [
      ...screen.getByTestId('create-discount-duration').querySelectorAll('option'),
    ].map((o) => o.value);
    expect(durations).toEqual(['12', 'forever']);
    expect(create.quoteProvisioning).toHaveBeenLastCalledWith(
      asked({
        billingInterval: 'ANNUAL',
        discount: { type: 'PERCENT', value: 20, durationMonths: 12 },
      }),
    );
  });

  it('★★ credits: the plan’s own, prefilled; sent as an override only when changed', async () => {
    create.createTenant.mockResolvedValue({ ok: true, tenantId: 't9' });
    show();
    fireEvent.click(screen.getByTestId('create-open'));
    fillWho();
    await act(async () => {
      fireEvent.change(screen.getByTestId('create-plan'), { target: { value: 'pv1' } });
    });
    expect(screen.getByTestId('create-credits')).toHaveValue('1250');
    type('Credits a month', '0');
    expect(screen.getByTestId('create-submit-open')).toBeDisabled();
    await act(async () => type('Credits a month', '2000'));
    fireEvent.click(screen.getByTestId('create-submit-open'));
    await act(async () => fireEvent.click(screen.getByTestId('create-submit-yes')));
    expect(create.createTenant.mock.calls[0]![0].billing.monthlyCreditsOverride).toBe(2000);
    expect(create.quoteProvisioning).toHaveBeenLastCalledWith(
      asked({ monthlyCreditsOverride: 2000 }),
    );
  });

  it('★★ dates are written as Israel writes them, and only a real day reads', () => {
    expect(dotted('2026-12-19')).toBe('19.12.2026');
    expect(fromDotted('19.12.2026')).toBe('2026-12-19');
    expect(fromDotted(' 1/2/2027 ')).toBe('2027-02-01');
    expect(fromDotted('31.02.2027')).toBeNull();
    expect(fromDotted('12/19/2026')).toBeNull();
    expect(fromDotted('2026-12-19')).toBeNull();
  });

  it('★★ the first charge field never shows the browser’s format; a wrong day says so', async () => {
    show();
    fireEvent.click(screen.getByTestId('create-open'));
    await act(async () => {
      fireEvent.change(screen.getByTestId('create-plan'), { target: { value: 'pv1' } });
    });
    const field = screen.getByTestId('create-first-charge');
    expect(field).not.toHaveAttribute('type', 'date');
    expect(field).toHaveValue(dotted(dayAfter(today, 14)));
    await act(async () => type('First charge', dotted(dayAfter(today, 400))));
    expect(screen.getByText(/Write a day from today to/)).toBeInTheDocument();
    expect(screen.getByTestId('create-trial-days')).toHaveValue('14');
    // The calendar sets it too.
    const picker = document.querySelector('input[type="date"]') as HTMLInputElement;
    await act(async () => {
      fireEvent.change(picker, { target: { value: dayAfter(today, 21) } });
    });
    expect(screen.getByTestId('create-trial-days')).toHaveValue('21');
    expect(field).toHaveValue(dotted(dayAfter(today, 21)));
  });

  it('★★ the trial: 14 days by default, and its days and first charge move each other', async () => {
    show();
    fireEvent.click(screen.getByTestId('create-open'));
    await act(async () => {
      fireEvent.change(screen.getByTestId('create-plan'), { target: { value: 'pv1' } });
    });
    expect(screen.getByTestId('create-trial-days')).toHaveValue('14');
    expect(screen.getByTestId('create-first-charge')).toHaveValue(dotted(dayAfter(today, 14)));
    await act(async () => type('Trial days', '30'));
    expect(screen.getByTestId('create-first-charge')).toHaveValue(dotted(dayAfter(today, 30)));
    expect(create.quoteProvisioning).toHaveBeenLastCalledWith(asked({ trialDays: 30 }));
    await act(async () => type('First charge', dotted(dayAfter(today, 7))));
    expect(screen.getByTestId('create-trial-days')).toHaveValue('7');
    expect(screen.getByTestId('create-trial-line')).toHaveTextContent(
      'The organization needs to add a card by',
    );
    await act(async () => type('Trial days', '0'));
    expect(screen.getByTestId('create-trial-line')).toHaveTextContent(
      'No trial: the first charge is today.',
    );
    await act(async () => type('Trial days', '366'));
    expect(screen.queryByTestId('create-trial-line')).toBeNull();
    expect(screen.getByTestId('create-submit-open')).toBeDisabled();
  });

  it('★★ clearing one field clears the other; a wrong value never moves the other (Omer 06.12)', async () => {
    show();
    fireEvent.click(screen.getByTestId('create-open'));
    await act(async () => {
      fireEvent.change(screen.getByTestId('create-plan'), { target: { value: 'pv1' } });
    });
    const days = screen.getByTestId('create-trial-days');
    const date = screen.getByTestId('create-first-charge');
    // Days out of range: the date stays on its last good day.
    await act(async () => type('Trial days', '400'));
    expect(date).toHaveValue(dotted(dayAfter(today, 14)));
    expect(screen.getByTestId('create-submit-open')).toBeDisabled();
    // A past date says so, and the days keep theirs.
    await act(async () => type('Trial days', '10'));
    await act(async () => type('First charge', dotted(dayAfter(today, -1))));
    expect(screen.getByText(/Write a day from today to/)).toHaveTextContent(
      `Write a day from today to ${dotted(dayAfter(today, 365))}.`,
    );
    expect(days).toHaveValue('10');
    // The trial line would name a day the date field does not show: hidden.
    expect(screen.queryByTestId('create-trial-line')).toBeNull();
    // The days typed after it replace the wrong date with theirs.
    await act(async () => type('Trial days', '365'));
    expect(date).toHaveValue(dotted(dayAfter(today, 365)));
    expect(screen.queryByText(/Write a day from today to/)).toBeNull();
    expect(screen.getByTestId('create-trial-line')).toHaveTextContent(
      'The organization needs to add a card by',
    );
    // Cleared days clear the date.
    await act(async () => type('Trial days', ''));
    expect(date).toHaveValue('');
    expect(screen.queryByTestId('create-trial-line')).toBeNull();
    // A date fills both again, then a cleared date clears the days.
    await act(async () => type('First charge', dotted(today)));
    expect(days).toHaveValue('0');
    await act(async () => type('First charge', ''));
    expect(days).toHaveValue('');
    // Cleared is not wrong: no error under the date.
    expect(screen.queryByText(/Write a day from today to/)).toBeNull();
    expect(screen.getByTestId('create-submit-open')).toBeDisabled();
  });

  it('dayAfter and daysUntil are each other’s inverse', () => {
    expect(dayAfter('2026-12-05', 14)).toBe('2026-12-19');
    expect(daysUntil('2026-12-05', '2026-12-19')).toBe(14);
    expect(dayAfter('2026-12-25', 14)).toBe('2027-01-08');
  });

  it('★★ a discount is asked of the server, and the line says what they pay and until when', async () => {
    create.quoteProvisioning.mockImplementation(async (selection: { discount: unknown }) => ({
      ok: true,
      quote: selection.discount
        ? {
            ...quote,
            discountedAmount: '479.20',
            discount: { type: 'PERCENT', value: 20, endsAt: '2027-03-19' },
          }
        : quote,
    }));
    show();
    fireEvent.click(screen.getByTestId('create-open'));
    await act(async () => {
      fireEvent.change(screen.getByTestId('create-plan'), { target: { value: 'pv1' } });
    });
    expect(screen.getByTestId('create-pays')).toHaveTextContent('They pay ₪599 a month.');
    fireEvent.click(screen.getByTestId('discount-PERCENT'));
    await act(async () => type('Percent off', '20'));
    expect(create.quoteProvisioning).toHaveBeenLastCalledWith(
      asked({ discount: { type: 'PERCENT', value: 20, durationMonths: 3 } }),
    );
    expect(screen.getByTestId('create-pays')).toHaveTextContent(
      'They pay ₪479.20 a month, and the full ₪599 from the charge on March 19, 2027.',
    );
    await act(async () => {
      fireEvent.change(screen.getByTestId('create-discount-duration'), {
        target: { value: 'forever' },
      });
    });
    expect(create.quoteProvisioning).toHaveBeenLastCalledWith(
      asked({ discount: { type: 'PERCENT', value: 20, durationMonths: null } }),
    );
    await act(async () => type('Percent off', '150'));
    expect(screen.getByText('A whole number from 1 to 100.')).toBeInTheDocument();
    expect(screen.getByTestId('create-submit-open')).toBeDisabled();
  });

  it('★ a discount the server has not priced draws no line - never a figure the screen made up', async () => {
    show();
    fireEvent.click(screen.getByTestId('create-open'));
    await act(async () => {
      fireEvent.change(screen.getByTestId('create-plan'), { target: { value: 'pv1' } });
    });
    fireEvent.click(screen.getByTestId('discount-FIXED'));
    await act(async () => type('Amount off', '100'));
    expect(create.quoteProvisioning).toHaveBeenLastCalledWith(
      asked({ discount: { type: 'FIXED', value: 100, durationMonths: 3 } }),
    );
    expect(screen.queryByTestId('create-pays')).toBeNull();
  });

  it('★★ the workspace language: Hebrew unless chosen, and English is sent as "en"', async () => {
    create.createTenant.mockResolvedValue({ ok: true, tenantId: 't9' });
    show();
    fireEvent.click(screen.getByTestId('create-open'));
    const group = screen.getByRole('radiogroup', { name: 'Workspace language' });
    expect(group).toHaveTextContent('עבריתEnglish');
    expect(screen.getByTestId('locale-he')).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByTestId('locale-en')).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(screen.getByTestId('locale-en'));
    expect(screen.getByTestId('locale-he')).toHaveAttribute('aria-checked', 'false');
    fillWho();
    await act(async () => {
      fireEvent.change(screen.getByTestId('create-plan'), { target: { value: 'pv1' } });
    });
    fireEvent.click(screen.getByTestId('create-submit-open'));
    await act(async () => fireEvent.click(screen.getByTestId('create-submit-yes')));
    expect(create.createTenant.mock.calls[0]![0].locale).toBe('en');
  });

  it('the language in Hebrew: its label, and each language named in itself', () => {
    render(
      <NextIntlClientProvider locale="he" messages={{ console: consoleHe }}>
        <CreateTenant plans={plans} />
      </NextIntlClientProvider>,
    );
    fireEvent.click(screen.getByTestId('create-open'));
    expect(screen.getByRole('radiogroup', { name: 'שפת הארגון' })).toHaveTextContent(
      'עבריתEnglish',
    );
    expect(screen.getByTestId('locale-en')).toHaveAttribute('lang', 'en');
  });

  it('plans unread: said, not an empty picker', () => {
    show({ plans: undefined });
    fireEvent.click(screen.getByTestId('create-open'));
    expect(screen.getByTestId('create-plans-unread')).toBeInTheDocument();
  });

  it('★★ a rejected quote action reads as failed - never "quoting" forever', async () => {
    create.quoteProvisioning.mockRejectedValue(new Error('Failed to fetch'));
    show();
    fireEvent.click(screen.getByTestId('create-open'));
    fillWho();
    await act(async () => {
      fireEvent.change(screen.getByTestId('create-plan'), { target: { value: 'pv1' } });
    });
    expect(screen.getByTestId('create-quote-refused')).toHaveTextContent(
      consoleEn.create.quoteRefused.failed,
    );
    expect(screen.getByTestId('create-submit-open')).toBeDisabled();
  });

  it('★★ a rejected create action is said, and the confirm does not stay on "working"', async () => {
    create.createTenant.mockRejectedValue(new Error('Failed to fetch'));
    show();
    fireEvent.click(screen.getByTestId('create-open'));
    fillWho();
    await act(async () => {
      fireEvent.change(screen.getByTestId('create-plan'), { target: { value: 'pv1' } });
    });
    fireEvent.click(screen.getByTestId('create-submit-open'));
    await act(async () => fireEvent.click(screen.getByTestId('create-submit-yes')));
    expect(screen.getByRole('alert')).toHaveTextContent(consoleEn.confirm.unconfirmed);
    expect(screen.queryByTestId('create-submit-yes')).toBeNull();
    expect(screen.getByTestId('create-submit-open')).toBeEnabled();
  });

  it('a held paid create says so', async () => {
    create.createTenant.mockResolvedValue({ ok: false, reason: 'held' });
    show();
    fireEvent.click(screen.getByTestId('create-open'));
    fillWho();
    await act(async () => {
      fireEvent.change(screen.getByTestId('create-plan'), { target: { value: 'pv1' } });
    });
    fireEvent.click(screen.getByTestId('create-submit-open'));
    await act(async () => fireEvent.click(screen.getByTestId('create-submit-yes')));
    expect(screen.getByRole('alert')).toHaveTextContent('Nothing was created.');
  });
});

describe('★★ the chat options read the route’s estimate, never the key (Omer 06.12, billing 280bea284)', () => {
  /** AI Workforce v4 as the route serves it: 1,250 credits at 5 a conversation. */
  const workforce = provisionablePlansSchema.parse([
    {
      id: 'pv4',
      key: 'ai_workforce',
      name: 'AI Workforce',
      chatVolumeEnabled: true,
      voiceVolumeEnabled: true,
      chatOptions: [
        { key: 'chat_10', dailyVolume: 10, estimate: { monthly: 250, daily: 10 } },
        { key: 'chat_50', dailyVolume: 50, estimate: { monthly: 1850, daily: 74.8 } },
        // A billing that predates the estimate: the key, never "50 a day".
        { key: 'chat_100', dailyVolume: 100 },
      ],
      voiceOptions: [{ key: 'voice_10', dailyVolume: 10 }],
      includedCredits: 1250,
    },
  ]);
  const open = async () => {
    show({ plans: workforce });
    fireEvent.click(screen.getByTestId('create-open'));
    await act(async () => {
      fireEvent.change(screen.getByTestId('create-plan'), { target: { value: 'pv4' } });
    });
  };
  const optionText = (testid: string) =>
    [...screen.getByTestId(testid).querySelectorAll('option')].map((o) => o.textContent);

  it('about N a day, rounded down; no estimate reads the key', async () => {
    await open();
    expect(optionText('create-chat')).toEqual([
      "The plan's default",
      'About 10 a day',
      'About 74 a day',
      'chat_100',
    ]);
  });

  it('voice keeps its volume (the ai_voice copy is a later decision)', async () => {
    await open();
    expect(optionText('create-voice')).toEqual(["The plan's default", '10 a day']);
  });

  it('the quote says about how many chats the credits last, rounded down', async () => {
    create.quoteProvisioning.mockResolvedValue({
      ok: true,
      quote: provisioningQuoteSchema.parse({
        ...quote,
        estimatedChatsMonthly: 1850.6,
        estimatedChatsDaily: 74.9,
      }),
    });
    await open();
    expect(screen.getByTestId('create-quote-chats')).toHaveTextContent(
      'About 1,850 a month, 74 a business day',
    );
  });

  it('a quote without the figures draws no row', async () => {
    await open();
    expect(screen.getByTestId('create-quote')).toBeInTheDocument();
    expect(screen.queryByTestId('create-quote-chats')).toBeNull();
  });

  it('half the figures is no row either, never "about 0"', async () => {
    for (const half of [{ estimatedChatsDaily: 74 }, { estimatedChatsMonthly: 1850 }]) {
      create.quoteProvisioning.mockResolvedValue({
        ok: true,
        quote: provisioningQuoteSchema.parse({ ...quote, ...half }),
      });
      const { unmount } = await (async () => {
        const view = show({ plans: workforce });
        fireEvent.click(screen.getByTestId('create-open'));
        await act(async () => {
          fireEvent.change(screen.getByTestId('create-plan'), { target: { value: 'pv4' } });
        });
        return view;
      })();
      expect(screen.getByTestId('create-quote')).toBeInTheDocument();
      expect(screen.queryByTestId('create-quote-chats')).toBeNull();
      unmount();
    }
  });

  it('Hebrew: בערך N ביום', async () => {
    render(
      <NextIntlClientProvider locale="he" messages={{ console: consoleHe }}>
        <CreateTenant plans={workforce} />
      </NextIntlClientProvider>,
    );
    fireEvent.click(screen.getByTestId('create-open'));
    await act(async () => {
      fireEvent.change(screen.getByTestId('create-plan'), { target: { value: 'pv4' } });
    });
    expect(optionText('create-chat')).toContain('בערך 74 ביום');
  });
});

describe('★★ a private Shopify app at create (Supervisor 06.12, Backend 06.12)', () => {
  const LINK = 'https://admin.shopify.com/oauth/install_custom_app?client_id=cid_12345';
  const SECRET = 'shpss_secret_123';
  const ready = async () => {
    show();
    fireEvent.click(screen.getByTestId('create-open'));
    fillWho();
    await act(async () => {
      fireEvent.change(screen.getByTestId('create-plan'), { target: { value: 'pv1' } });
    });
  };
  const fill = (id: string, value: string) =>
    fireEvent.change(screen.getByTestId(`create-app-${id}`), { target: { value } });
  const fillApp = () => {
    fireEvent.click(screen.getByTestId('create-app-open'));
    fill('shop', 'acme');
    fill('client-id', 'cid_12345');
    fill('client-secret', SECRET);
    fill('install-link', LINK);
  };
  const submit = async () => {
    fireEvent.click(screen.getByTestId('create-submit-open'));
    await act(async () => fireEvent.click(screen.getByTestId('create-submit-yes')));
  };

  it('collapsed by default: no fields, and the create sends no block', async () => {
    create.createTenant.mockResolvedValue({ ok: true, tenantId: 't9' });
    await ready();
    expect(screen.getByTestId('create-app-open')).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('create-app')).toBeNull();
    await submit();
    expect(create.createTenant.mock.calls[0]![0]).not.toHaveProperty('shopifyCustomApp');
  });

  it('★★ filled: sent with the create, the store address made whole, and said in the confirm', async () => {
    create.createTenant.mockResolvedValue({ ok: true, tenantId: 't9' });
    await ready();
    fillApp();
    expect(screen.getByTestId('create-app-client-secret')).toHaveAttribute('type', 'password');
    expect(screen.getByTestId('create-app')).toHaveTextContent('The link is valid for 7 days.');
    fireEvent.click(screen.getByTestId('create-submit-open'));
    expect(screen.getByRole('group', { name: 'Create tenant' })).toHaveTextContent(
      'The private app for acme.myshopify.com is saved, and the install link is emailed to the owner once they accept the invite.',
    );
    await act(async () => fireEvent.click(screen.getByTestId('create-submit-yes')));
    expect(create.createTenant.mock.calls[0]![0].shopifyCustomApp).toEqual({
      shopDomain: 'acme.myshopify.com',
      clientId: 'cid_12345',
      clientSecret: SECRET,
      installLink: LINK,
    });
  });

  it('★★ the secret is gone from the page after the send, and a refusal says what to fix', async () => {
    create.createTenant.mockResolvedValue({ ok: false, reason: 'custom_app', code: 'shop_in_use' });
    await ready();
    fillApp();
    await submit();
    expect(screen.getByTestId('create-submit-outcome')).toHaveTextContent(
      'The store acme.myshopify.com already belongs to another organization on GOTCHA. Nothing was created.',
    );
    expect(screen.getByTestId('create-app-client-secret')).toHaveValue('');
    expect(
      screen.getByText('The secret is not kept on the page. Type it again.'),
    ).toBeInTheDocument();
    expect(screen.getByTestId('create-submit-open')).toBeDisabled();
    // The other fields stay, to fix the one the server refused.
    expect(screen.getByTestId('create-app-shop')).toHaveValue('acme');
  });

  it.each([
    ['shop', 'acme.com', 'Write an address that ends in myshopify.com'],
    ['client-id', 'short', '8 to 128 letters, digits, - or _.'],
    ['client-secret', 'short', '8 to 256 characters.'],
    ['install-link', 'https://example.com/x', 'Paste the link from the Partner Dashboard.'],
  ])('★ %s wrong: said at the field, and nothing submits', async (id, value, said) => {
    await ready();
    fillApp();
    expect(screen.getByTestId('create-submit-open')).toBeEnabled();
    fill(id, value);
    expect(screen.getByTestId('create-app')).toHaveTextContent(said);
    expect(screen.getByTestId('create-submit-open')).toBeDisabled();
  });

  it('remove clears it: the create goes without the app', async () => {
    create.createTenant.mockResolvedValue({ ok: true, tenantId: 't9' });
    await ready();
    fillApp();
    fill('client-id', 'x');
    expect(screen.getByTestId('create-submit-open')).toBeDisabled();
    fireEvent.click(screen.getByTestId('create-app-remove'));
    expect(screen.queryByTestId('create-app')).toBeNull();
    await submit();
    expect(create.createTenant.mock.calls[0]![0]).not.toHaveProperty('shopifyCustomApp');
    // Opened again: empty, never the old secret.
    fireEvent.click(screen.getByTestId('create-app-open'));
    expect(screen.getByTestId('create-app-client-secret')).toHaveValue('');
    expect(screen.getByTestId('create-app-client-id')).toHaveValue('');
    expect(screen.getByTestId('create-app-shop')).toHaveValue('');
    expect(screen.getByTestId('create-app-install-link')).toHaveValue('');
  });
});
