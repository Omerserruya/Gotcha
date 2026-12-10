import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import en from '@/i18n/messages/en/inbox.json';

import type { SurveyCloseResult } from './conversation-actions';
import { ConversationVerbs, forgetCloseSurvey } from './ConversationVerbs';

/**
 * Night item 3b: Resolve stays one click; a chevron beside it - only when the
 * owner offers a survey - closes AND sends it. The survey is a real message to
 * a real customer, so both calls are mocks that record what was asked.
 */

const readCloseSurvey = vi.hoisted(() => vi.fn<() => Promise<boolean>>());
const closeConversation = vi.hoisted(() => vi.fn(async () => ({ ok: true }) as const));
const closeConversationWithSurvey = vi.hoisted(() =>
  vi.fn<(id: string) => Promise<SurveyCloseResult>>(),
);
vi.mock('./conversation-actions', () => ({
  readCloseSurvey,
  closeConversation,
  closeConversationWithSurvey,
  claimConversation: async () => {
    throw new Error('a test must never call claimConversation');
  },
  returnToAi: async () => {
    throw new Error('a test must never call returnToAi');
  },
  transferConversation: async () => {
    throw new Error('a test must never call transferConversation');
  },
}));
vi.mock('@/i18n/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));

const show = (resolved = false) =>
  render(
    <NextIntlClientProvider locale="en" messages={{ inbox: en }}>
      <ConversationVerbs
        conversationId="c1"
        mine={true}
        handedOver={true}
        hasAiEmployee={true}
        greeting={false}
        colleagues={[]}
        resolved={resolved}
        meKnown={true}
      />
    </NextIntlClientProvider>,
  );

beforeEach(() => {
  forgetCloseSurvey();
  readCloseSurvey.mockReset().mockResolvedValue(true);
  closeConversation.mockClear();
  closeConversationWithSurvey.mockReset().mockResolvedValue({ ok: true, survey: 'queued' });
});

const openMenu = async () => {
  const more = await screen.findByTestId('resolve-more-c1');
  fireEvent.keyDown(more, { key: 'Enter' });
  return screen.findByTestId('resolve-survey-c1');
};

describe('★★ Resolve, and the survey beside it', () => {
  it('★★ not offered: Resolve alone, no chevron', async () => {
    readCloseSurvey.mockResolvedValue(false);
    show();
    await act(async () => {});
    expect(screen.getByTestId('resolve-c1')).toBeInTheDocument();
    expect(screen.queryByTestId('resolve-more-c1')).toBeNull();
  });

  it('★★ Resolve is still one click and sends no survey', async () => {
    show();
    await screen.findByTestId('resolve-more-c1');
    fireEvent.click(screen.getByTestId('resolve-c1'));
    await waitFor(() => expect(closeConversation).toHaveBeenCalledWith('c1'));
    expect(closeConversationWithSurvey).not.toHaveBeenCalled();
  });

  it('★★ the menu item closes with the survey, and says it is queued (never "sent")', async () => {
    show();
    fireEvent.click(await openMenu());
    await waitFor(() => expect(closeConversationWithSurvey).toHaveBeenCalledWith('c1'));
    expect(closeConversation).not.toHaveBeenCalled();
    expect(await screen.findByTestId('resolve-survey-outcome-c1')).toHaveTextContent(
      'Closed, and the survey is queued.',
    );
  });

  it.each([
    ['window_closed', "Closed. The survey wasn't sent because the reply window has closed."],
    ['not_configured', "Closed. The survey wasn't sent because there is no survey text."],
    ['no_channel', "Closed. The survey wasn't sent because there is no channel to send it on."],
  ] as const)('★ skipped (%s): closed, and why the survey did not go', async (survey, words) => {
    closeConversationWithSurvey.mockResolvedValue({ ok: true, survey });
    show();
    fireEvent.click(await openMenu());
    expect(await screen.findByTestId('resolve-survey-outcome-c1')).toHaveTextContent(words);
  });

  it('★ a failed close says so, with no survey outcome', async () => {
    closeConversationWithSurvey.mockResolvedValue({ ok: false, reason: 'failed' });
    show();
    fireEvent.click(await openMenu());
    expect(await screen.findByTestId('verb-problem-c1')).toBeInTheDocument();
    expect(screen.queryByTestId('resolve-survey-outcome-c1')).toBeNull();
  });

  it('★ asked once per tab, however many conversations open', async () => {
    const first = show();
    await screen.findByTestId('resolve-more-c1');
    first.unmount();
    show();
    await screen.findByTestId('resolve-more-c1');
    expect(readCloseSurvey).toHaveBeenCalledTimes(1);
  });

  it('already resolved: neither control', async () => {
    show(true);
    await act(async () => {});
    expect(screen.queryByTestId('resolve-c1')).toBeNull();
    expect(screen.queryByTestId('resolve-more-c1')).toBeNull();
  });
});
