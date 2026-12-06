import type { ReactElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/** Step 4: the questions when the server has them, the old review when it has not. Mocked: no reads. */
const m = vi.hoisted(() => ({
  readFactCards: vi.fn(),
  readLearned: vi.fn(),
  FactCards: () => null,
  FactsUnread: () => null,
  ReviewStep: () => null,
  ReviewUnavailable: () => null,
  GoLiveStep: () => null,
  OnboardingShell: () => null,
}));
vi.mock('@/features/onboarding/fact-actions', () => ({ readFactCards: m.readFactCards }));
vi.mock('@/features/onboarding/learned-actions', () => ({ readLearned: m.readLearned }));
vi.mock('@/features/onboarding/FactCards', () => ({
  FactCards: m.FactCards,
  FactsUnread: m.FactsUnread,
}));
vi.mock('@/features/onboarding/ReviewStep', () => ({
  ReviewStep: m.ReviewStep,
  ReviewUnavailable: m.ReviewUnavailable,
}));
vi.mock('@/features/onboarding/GoLiveStep', () => ({ GoLiveStep: m.GoLiveStep }));
vi.mock('@/features/onboarding/OnboardingShell', () => ({ OnboardingShell: m.OnboardingShell }));
vi.mock('@/features/onboarding/load-onboarding', () => ({
  loadChannelsStep: async () => ({ channels: null, install: null }),
  loadSavedStep: async () => null,
}));
vi.mock('@/features/onboarding/channel-reach', () => ({
  reachableChannels: () => null,
  channelsPhrase: () => '',
}));
vi.mock('next-intl/server', () => ({
  getLocale: async () => 'he',
  getTranslations: async () => () => '',
}));
vi.mock('@/shell/page-metadata', () => ({ pageMetadata: () => () => ({}) }));

const { default: Page } = await import('./page');

/** What the step draws inside the shell. */
const drawn = async () => {
  const shell = (await Page({ searchParams: Promise.resolve({}) })) as ReactElement<{
    children: ReactElement<{ after?: ReactElement }>;
  }>;
  return shell.props.children;
};

beforeEach(() => {
  m.readFactCards.mockReset();
  m.readLearned.mockReset();
  m.readLearned.mockResolvedValue({ ok: true, learned: {} });
});

describe('★★ step 4 draws the questions, or the old review on a server without them', () => {
  it('★★ the questions, with the go-live press after them', async () => {
    m.readFactCards.mockResolvedValue({ ok: true, facts: { status: 'ready', cards: [] } });
    const child = await drawn();
    expect(child.type).toBe(m.FactCards);
    expect(child.props.after?.type).toBe(m.GoLiveStep);
  });

  it('★★ a server without them (404, absent): the old review, as it was', async () => {
    m.readFactCards.mockResolvedValue({ ok: false, reason: 'absent' });
    const child = await drawn();
    expect(child.type).toBe(m.ReviewStep);
    expect(child.props.after?.type).toBe(m.GoLiveStep);
  });

  it('★ the questions unread: said, with the press - never the old review in their place', async () => {
    m.readFactCards.mockResolvedValue({ ok: false, reason: 'unread' });
    const child = await drawn();
    expect(child.type).toBe(m.FactsUnread);
    expect(child.props.after?.type).toBe(m.GoLiveStep);
  });

  it('absent and nothing learned: the old way back', async () => {
    m.readFactCards.mockResolvedValue({ ok: false, reason: 'absent' });
    m.readLearned.mockResolvedValue({ ok: false, reason: 'not_learned' });
    expect((await drawn()).type).toBe(m.ReviewUnavailable);
  });
});
