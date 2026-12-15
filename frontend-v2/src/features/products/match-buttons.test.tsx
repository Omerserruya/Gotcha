import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import knowledge from '@/i18n/messages/en/knowledge.json';

const decideMatch = vi.hoisted(() => vi.fn());
vi.mock('./instagram-actions', () => ({ decideMatch }));

import { MatchButtons } from './MatchButtons';

const show = () =>
  render(
    <NextIntlClientProvider locale="en" messages={{ knowledge }}>
      <MatchButtons contentId="c1" productId="p1" />
    </NextIntlClientProvider>,
  );

beforeEach(() => {
  decideMatch.mockReset();
});

describe('★★ Right and Wrong on one match', () => {
  it.each([
    ['ig-confirm-c1-p1', 'confirm'],
    ['ig-reject-c1-p1', 'reject'],
  ] as const)('%s sends %s for this post and product', async (testid, action) => {
    decideMatch.mockResolvedValue({ ok: true });
    show();
    await userEvent.click(screen.getByTestId(testid));
    expect(decideMatch).toHaveBeenCalledExactlyOnceWith('c1', 'p1', action);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('★ both are off while the answer is on its way', async () => {
    let answer!: (value: unknown) => void;
    decideMatch.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    show();
    await userEvent.click(screen.getByTestId('ig-confirm-c1-p1'));
    expect(screen.getByTestId('ig-confirm-c1-p1')).toBeDisabled();
    expect(screen.getByTestId('ig-reject-c1-p1')).toBeDisabled();
    await act(async () => answer({ ok: true }));
    expect(screen.getByTestId('ig-confirm-c1-p1')).toBeEnabled();
  });

  it.each([
    ['decided', 'Someone already decided this one. The page now shows their choice.'],
    ['gone', 'This post or product is no longer here.'],
    ['forbidden', 'Only an owner or admin can decide.'],
    ['failed', "Couldn't save. Try again."],
  ] as const)('★ a refusal (%s) is said under the buttons', async (reason, words) => {
    decideMatch.mockResolvedValue({ ok: false, reason });
    show();
    await userEvent.click(screen.getByTestId('ig-reject-c1-p1'));
    expect(await screen.findByRole('alert')).toHaveTextContent(words);
  });
});
