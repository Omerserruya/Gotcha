import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { factCardsSchema, type FactCard } from '@/api/contracts/onboarding-v2';
import onboardingEn from '@/i18n/messages/en/onboarding.json';
import onboardingHe from '@/i18n/messages/he/onboarding.json';

/** Step 4's questions. ⚠ Mocked: nothing is answered on any workspace. */
const { actions, router } = vi.hoisted(() => ({
  actions: { readFactCards: vi.fn(), answerFactCard: vi.fn() },
  router: { refresh: vi.fn() },
}));
vi.mock('./fact-actions', () => actions);
vi.mock('@/i18n/navigation', () => ({ useRouter: () => router }));

import { draftOf, FactCards, FactsUnread, firstOpen, PREPARING_WAITS_MS } from './FactCards';

const card = (over: Record<string, unknown> = {}): FactCard =>
  factCardsSchema.parse({
    status: 'ready',
    cards: [
      {
        id: 'c1',
        category: 'shipping',
        order: 1,
        statement: 'Shipping is free over 300 NIS.',
        details: [{ label: 'Delivery', value: '3-5 business days' }],
        source: { kind: 'shopify', url: null, title: 'Shipping zones' },
        missing: false,
        answer: null,
        ...over,
      },
    ],
  }).cards[0]!;

const three = () => [
  card(),
  card({ id: 'c2', category: 'returns', order: 2, statement: 'Returns within 14 days.' }),
  card({
    id: 'c3',
    category: 'hours',
    order: 3,
    missing: true,
    statement: '',
    details: [],
    source: null,
  }),
];

const show = (cards: readonly FactCard[], { status = 'ready', preview = false, he = false } = {}) =>
  render(
    <NextIntlClientProvider
      locale={he ? 'he' : 'en'}
      messages={{ onboarding: he ? onboardingHe : onboardingEn }}
    >
      <FactCards
        initial={{ status: status as 'ready', cards: [...cards] }}
        preview={preview}
        after={<div data-testid="go-live-slot" />}
      />
    </NextIntlClientProvider>,
  );

const answered = (
  c: FactCard,
  verdict: 'confirmed' | 'rejected' | 'corrected',
  text: string | null = null,
) => ({
  ok: true,
  answer: {
    card: { ...c, answer: { verdict, text, at: '2026-12-06T10:00:00Z' } },
    effect: { knowledge: 'written', rule: 'none' },
  },
});

beforeEach(() => {
  actions.readFactCards.mockReset();
  actions.answerFactCard.mockReset();
  router.refresh.mockReset();
});

describe('★★ the contract', () => {
  it('★ cards by their order; an unknown category is "other"; a card that does not parse is dropped, not the list', () => {
    const read = factCardsSchema.parse({
      status: 'ready',
      cards: [
        { id: 'b', category: 'returns', order: 2, statement: 'B' },
        { id: 'a', category: 'loyalty', order: 1, statement: 'A' },
        { category: 'hours' },
      ],
    });
    expect(read.cards.map((c) => [c.id, c.category])).toEqual([
      ['a', 'other'],
      ['b', 'returns'],
    ]);
  });

  it('at most 4 details; an unknown status reads as ready (never polled forever)', () => {
    const read = factCardsSchema.parse({
      status: 'thinking',
      cards: [{ id: 'a', details: [1, 2, 3, 4, 5].map((n) => ({ label: `L${n}`, value: 'v' })) }],
    });
    expect(read.status).toBe('ready');
    expect(read.cards[0]!.details).toHaveLength(4);
  });
});

describe('★★ one card at a time', () => {
  it('★★ the fact, its details, where it came from, and the three answers; "1 of 3"', () => {
    show(three());
    expect(screen.getByTestId('fact-progress')).toHaveTextContent('1 of 3');
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '1');
    expect(screen.getByTestId('fact-statement')).toHaveTextContent(
      'Shipping is free over 300 NIS.',
    );
    expect(screen.getByTestId('fact-details')).toHaveTextContent('Delivery3-5 business days');
    expect(screen.getByTestId('fact-source')).toHaveTextContent(/^From Shopify$/);
    expect(screen.getByTestId('fact-yes')).toHaveTextContent('Right');
    expect(screen.getByTestId('fact-no')).toHaveTextContent('Wrong');
    expect(screen.getByTestId('fact-fix')).toHaveTextContent('Correct it');
    expect(screen.queryByTestId('fact-back')).toBeNull();
    expect(screen.queryByTestId('go-live-slot')).toBeNull();
  });

  it('★★ a reload starts at the first card without an answer; every card answered opens on the summary', () => {
    const cards = three();
    expect(firstOpen(cards)).toBe(0);
    const first = { ...cards[0]!, answer: { verdict: 'confirmed' as const, text: null, at: null } };
    expect(firstOpen([first, cards[1]!, cards[2]!])).toBe(1);
    expect(firstOpen([first])).toBe(1);
    show([first, cards[1]!]);
    expect(screen.getByTestId('fact-progress')).toHaveTextContent('2 of 2');
  });

  it('★★ Right saves, then the next card', async () => {
    const cards = three();
    actions.answerFactCard.mockResolvedValue(answered(cards[0]!, 'confirmed'));
    show(cards);
    await userEvent.click(screen.getByTestId('fact-yes'));
    expect(actions.answerFactCard).toHaveBeenCalledWith('c1', 'confirmed', expect.any(String));
    expect(screen.getByTestId('fact-c2')).toBeInTheDocument();
    expect(screen.getByTestId('fact-progress')).toHaveTextContent('2 of 3');
  });

  it('★★ Wrong asks what is right from an empty box; Save sends it as a correction', async () => {
    const cards = three();
    actions.answerFactCard.mockResolvedValue(answered(cards[0]!, 'corrected', 'Free over 400.'));
    show(cards);
    await userEvent.click(screen.getByTestId('fact-no'));
    expect(actions.answerFactCard).not.toHaveBeenCalled();
    expect(screen.getByText("What's right?")).toBeInTheDocument();
    expect(screen.getByTestId('fact-text')).toHaveValue('');
    await userEvent.type(screen.getByTestId('fact-text'), 'Free over 400.');
    await userEvent.click(screen.getByTestId('fact-save'));
    expect(actions.answerFactCard).toHaveBeenCalledWith('c1', 'corrected', 'Free over 400.');
  });

  it('★★ Wrong, then Just remove it, saves "rejected"', async () => {
    const cards = three();
    actions.answerFactCard.mockResolvedValue(answered(cards[0]!, 'rejected'));
    show(cards);
    await userEvent.click(screen.getByTestId('fact-no'));
    await userEvent.click(screen.getByTestId('fact-remove'));
    expect(actions.answerFactCard.mock.calls[0]?.[1]).toBe('rejected');
  });

  it('★★ Correct it opens the words to edit, filled with the fact; Save sends them; Cancel keeps nothing', async () => {
    const cards = three();
    actions.answerFactCard.mockResolvedValue(answered(cards[0]!, 'corrected', 'Free over 250.'));
    show(cards);
    await userEvent.click(screen.getByTestId('fact-fix'));
    expect(screen.getByTestId('fact-text')).toHaveValue(
      'Shipping is free over 300 NIS.\nDelivery: 3-5 business days',
    );
    await userEvent.click(screen.getByTestId('fact-cancel'));
    expect(screen.queryByTestId('fact-text')).toBeNull();
    expect(actions.answerFactCard).not.toHaveBeenCalled();
    await userEvent.click(screen.getByTestId('fact-fix'));
    await userEvent.clear(screen.getByTestId('fact-text'));
    await userEvent.type(screen.getByTestId('fact-text'), 'Free over 250.');
    await userEvent.click(screen.getByTestId('fact-save'));
    expect(actions.answerFactCard).toHaveBeenCalledWith('c1', 'corrected', 'Free over 250.');
    expect(screen.getByTestId('fact-c2')).toBeInTheDocument();
  });

  it('★★ an empty correction is refused here, never sent', async () => {
    show(three());
    await userEvent.click(screen.getByTestId('fact-fix'));
    await userEvent.clear(screen.getByTestId('fact-text'));
    await userEvent.click(screen.getByTestId('fact-save'));
    expect(actions.answerFactCard).not.toHaveBeenCalled();
    expect(screen.getByTestId('fact-refused')).toHaveTextContent('Write the answer before saving.');
  });

  it('★★ a missing card asks its question, opens on the text box, and has no Right or Wrong', async () => {
    const cards = three();
    show([cards[2]!]);
    expect(screen.getByTestId('fact-missing')).toHaveTextContent(
      "We didn't find your opening hours. When are you available?",
    );
    expect(screen.getByTestId('fact-text')).toHaveValue('');
    expect(screen.getByText('Your answer')).toBeInTheDocument();
    expect(screen.queryByTestId('fact-yes')).toBeNull();
    expect(screen.queryByTestId('fact-no')).toBeNull();
    expect(screen.queryByTestId('fact-cancel')).toBeNull();
    expect(screen.getByTestId('fact-skip')).toBeInTheDocument();
  });

  it('★★ Skip saves nothing and moves on; Back returns to the card before', async () => {
    show(three());
    await userEvent.click(screen.getByTestId('fact-skip'));
    expect(actions.answerFactCard).not.toHaveBeenCalled();
    expect(screen.getByTestId('fact-c2')).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('fact-back'));
    expect(screen.getByTestId('fact-c1')).toBeInTheDocument();
  });

  it('★ each refusal is said in words, and the card stays', async () => {
    show(three());
    for (const [reason, words] of [
      ['text_too_long', 'The answer is too long'],
      ['card_not_found', 'This question no longer exists'],
      ['onboarding_done', 'Setup is already finished'],
      ['failed', 'Saving failed, try again'],
    ] as const) {
      actions.answerFactCard.mockResolvedValueOnce({ ok: false, reason });
      await userEvent.click(screen.getByTestId('fact-yes'));
      expect(screen.getByTestId('fact-refused')).toHaveTextContent(words);
      expect(screen.getByTestId('fact-c1')).toBeInTheDocument();
    }
  });

  it('★ an answer that rejects reads as failed, never hangs', async () => {
    actions.answerFactCard.mockRejectedValue(new Error('Failed to fetch'));
    show(three());
    await userEvent.click(screen.getByTestId('fact-yes'));
    expect(screen.getByTestId('fact-refused')).toHaveTextContent('Saving failed');
  });

  it('★★ preview: the cards turn and nothing is saved', async () => {
    show(three(), { preview: true });
    await userEvent.click(screen.getByTestId('fact-yes'));
    expect(actions.answerFactCard).not.toHaveBeenCalled();
    expect(screen.getByTestId('fact-c2')).toBeInTheDocument();
  });

  it('a draft of a missing card is empty; of a fact, the statement then "label: value" lines', () => {
    const cards = three();
    expect(draftOf(cards[2]!)).toBe('');
    expect(draftOf(cards[1]!)).toBe('Returns within 14 days.\nDelivery: 3-5 business days');
  });
});

describe('★★ after the last card', () => {
  it('★★ the summary counts each answer and what was left as learned; then the go-live press', async () => {
    const cards = three();
    actions.answerFactCard
      .mockResolvedValueOnce(answered(cards[0]!, 'confirmed'))
      .mockResolvedValueOnce(answered(cards[1]!, 'corrected', 'x'));
    show(cards);
    await userEvent.click(screen.getByTestId('fact-yes'));
    await userEvent.click(screen.getByTestId('fact-fix'));
    await userEvent.click(screen.getByTestId('fact-save'));
    await userEvent.click(screen.getByTestId('fact-skip'));
    expect(screen.getByTestId('facts-summary-confirmed')).toHaveTextContent('Confirmed: 1');
    expect(screen.getByTestId('facts-summary-corrected')).toHaveTextContent('Corrected: 1');
    expect(screen.getByTestId('facts-summary-left')).toHaveTextContent('Left as learned: 1');
    expect(screen.queryByTestId('facts-summary-rejected')).toBeNull();
    expect(screen.getByTestId('go-live-slot')).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('facts-summary-back'));
    expect(screen.getByTestId('fact-c3')).toBeInTheDocument();
    expect(screen.queryByTestId('go-live-slot')).toBeNull();
  });

  it('★ going back to an answered card says what was answered; a correction opens on its own words', async () => {
    const c = card({ answer: { verdict: 'corrected', text: 'Free over 250.', at: null } });
    show([c, card({ id: 'c2', order: 2 })]);
    expect(screen.getByTestId('fact-c2')).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('fact-back'));
    expect(screen.getByTestId('fact-answered')).toHaveTextContent('You corrected this');
    await userEvent.click(screen.getByTestId('fact-fix'));
    expect(screen.getByTestId('fact-text')).toHaveValue('Free over 250.');
  });

  it('★★ a corrected card is the owner’s words alone: no detail or source from the old text', async () => {
    const c = card({
      statement: 'Returns within 14 days.',
      details: [{ label: 'Return window (days)', value: '14' }],
      source: { kind: 'woocommerce', url: 'https://shop.test/returns', title: null },
      answer: { verdict: 'corrected', text: 'We never promise a delivery date.', at: null },
    });
    show([c, card({ id: 'c2', order: 2 })]);
    await userEvent.click(screen.getByTestId('fact-back'));
    expect(screen.getByTestId('fact-statement')).toHaveTextContent(
      /^We never promise a delivery date\.$/,
    );
    expect(screen.queryByTestId('fact-details')).toBeNull();
    expect(screen.queryByTestId('fact-source')).toBeNull();
    expect(screen.getByTestId('fact-answered')).toHaveTextContent('You corrected this');
  });

  it('confirmed or rejected: the details and the source stay', async () => {
    show([
      // A text left on a non-correction does not replace what was read.
      card({ answer: { verdict: 'confirmed', text: 'A stray text.', at: null } }),
      card({ id: 'c2', order: 2 }),
    ]);
    await userEvent.click(screen.getByTestId('fact-back'));
    expect(screen.getByTestId('fact-statement')).toHaveTextContent(
      /^Shipping is free over 300 NIS\.$/,
    );
    expect(screen.getByTestId('fact-details')).toHaveTextContent('3-5 business days');
    expect(screen.getByTestId('fact-source')).toBeInTheDocument();
  });

  it('★ no cards: said, and the go-live press at once', () => {
    show([]);
    expect(screen.getByTestId('facts-none')).toHaveTextContent('We have no questions this time.');
    expect(screen.getByTestId('go-live-slot')).toBeInTheDocument();
  });
});

describe('★★ while the questions are prepared', () => {
  it('★★ asks again with backoff, then shows the cards when ready', async () => {
    vi.useFakeTimers();
    try {
      actions.readFactCards
        .mockResolvedValueOnce({ ok: true, facts: { status: 'preparing', cards: [] } })
        .mockResolvedValueOnce({ ok: true, facts: { status: 'ready', cards: three() } });
      show([], { status: 'preparing' });
      expect(screen.getByTestId('facts-preparing')).toBeInTheDocument();
      expect(screen.queryByTestId('go-live-slot')).toBeNull();
      await act(async () => vi.advanceTimersByTime(PREPARING_WAITS_MS[0] - 1));
      expect(actions.readFactCards).not.toHaveBeenCalled();
      await act(async () => vi.advanceTimersByTime(1));
      expect(actions.readFactCards).toHaveBeenCalledTimes(1);
      await act(async () => vi.advanceTimersByTime(PREPARING_WAITS_MS[1]));
      expect(actions.readFactCards).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId('fact-c1')).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('★★ after every wait: Check again or Carry on (the go-live press, without the questions)', async () => {
    vi.useFakeTimers();
    try {
      actions.readFactCards.mockResolvedValue({
        ok: true,
        facts: { status: 'preparing', cards: [] },
      });
      show([], { status: 'preparing' });
      for (const wait of PREPARING_WAITS_MS) await act(async () => vi.advanceTimersByTime(wait));
      expect(actions.readFactCards).toHaveBeenCalledTimes(PREPARING_WAITS_MS.length);
      expect(screen.getByTestId('facts-preparing-long')).toBeInTheDocument();
      await act(async () => vi.advanceTimersByTime(120_000));
      expect(actions.readFactCards).toHaveBeenCalledTimes(PREPARING_WAITS_MS.length);
      fireEvent.click(screen.getByTestId('facts-check-again'));
      await act(async () => vi.advanceTimersByTime(PREPARING_WAITS_MS[0]));
      expect(actions.readFactCards).toHaveBeenCalledTimes(PREPARING_WAITS_MS.length + 1);
      for (const wait of PREPARING_WAITS_MS.slice(1))
        await act(async () => vi.advanceTimersByTime(wait));
      fireEvent.click(screen.getByTestId('facts-carry-on'));
      expect(screen.getByTestId('facts-none')).toBeInTheDocument();
      expect(screen.getByTestId('go-live-slot')).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('★ unread', () => {
  it('said, Try again refreshes, and the go-live press is still there', async () => {
    render(
      <NextIntlClientProvider locale="en" messages={{ onboarding: onboardingEn }}>
        <FactsUnread after={<div data-testid="go-live-slot" />} />
      </NextIntlClientProvider>,
    );
    expect(screen.getByRole('alert')).toHaveTextContent("We couldn't load the questions just now.");
    await userEvent.click(screen.getByTestId('facts-retry'));
    expect(router.refresh).toHaveBeenCalled();
    expect(screen.getByTestId('go-live-slot')).toBeInTheDocument();
  });
});

describe("★★ where a fact came from: the owner's own title only, in the workspace's words", () => {
  const sourceOf = (source: unknown) => {
    show([card({ source })]);
    return screen.queryByTestId('fact-source');
  };
  it.each([
    ['website', 'Returns policy', 'From your website: Returns policy'],
    ['upload', 'policies.pdf', 'From a file you uploaded: policies.pdf'],
    ['shopify', 'Shipping zones', 'From Shopify'],
    ['woocommerce', 'Shipping zones', 'From WooCommerce'],
    ['history', 'Your WhatsApp chats', 'From your chats with customers'],
  ])('%s titled "%s" reads "%s"', (kind, title, line) => {
    expect(sourceOf({ kind, url: null, title })).toHaveTextContent(new RegExp(`^${line}$`));
  });
  it('★ a kind we do not know draws no line, never "From your website"', () => {
    expect(sourceOf({ kind: 'crm', url: null, title: 'HubSpot' })).toBeNull();
  });
});

describe('★★ Hebrew', () => {
  it('plural address, the store with a non-breaking hyphen, GOTCHA feminine', () => {
    show(three(), { he: true });
    expect(screen.getByTestId('fact-source')).toHaveTextContent(/^מ‑Shopify$/);
    expect(screen.getByTestId('fact-skip')).toHaveTextContent('דלגו');
    expect(screen.getByText(/GOTCHA תגיד/)).toBeInTheDocument();
  });
});
