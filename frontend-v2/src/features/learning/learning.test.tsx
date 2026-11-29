import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createFormatter, createTranslator, NextIntlClientProvider } from 'next-intl';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { isLearningDate, learningDaySchema, learningDaysSchema } from '@/api/contracts/learning';
import en from '@/i18n/messages/en/knowledge.json';
import he from '@/i18n/messages/he/knowledge.json';
import { PermissionsProvider } from '@/permissions/permissions-context';

const { setLearningEnabled, undoLearned } = vi.hoisted(() => ({
  setLearningEnabled: vi.fn(async (..._a: unknown[]): Promise<unknown> => {
    throw new Error('a test must never change learning for real');
  }),
  undoLearned: vi.fn(async (..._a: unknown[]): Promise<unknown> => {
    throw new Error('a test must never undo for real');
  }),
}));
vi.mock('./learning-actions', () => ({ setLearningEnabled, undoLearned }));
vi.mock('server-only', () => ({}));
vi.mock('next-intl/server', () => ({
  getTranslations: async (namespace: string) =>
    createTranslator({ locale: 'en', messages: { knowledge: en }, namespace: namespace as never }),
  getFormatter: async () => createFormatter({ locale: 'en', timeZone: 'UTC' }),
}));
vi.mock('@/i18n/navigation', () => ({
  Link: ({
    href,
    children,
    ...rest
  }: {
    href: string | { pathname: string; query?: Record<string, string> };
    children: ReactNode;
  }) => (
    <a
      href={
        typeof href === 'string'
          ? href
          : `${href.pathname}${href.query ? `?${new URLSearchParams(href.query)}` : ''}`
      }
      {...rest}
    >
      {children}
    </a>
  ),
}));

import { LearningSwitch, UndoLearned } from './LearningControls';
import { LearningScreen } from './LearningScreen';

const ADMIN = ['ai:knowledge:read', 'ai:knowledge:write'];
const wrap = (node: ReactNode, permissions = ADMIN, locale: 'en' | 'he' = 'en') =>
  render(
    <NextIntlClientProvider
      locale={locale}
      messages={{ knowledge: locale === 'en' ? en : he }}
      timeZone="UTC"
    >
      <PermissionsProvider permissions={permissions as never} tenantId="t1">
        {node}
      </PermissionsProvider>
    </NextIntlClientProvider>,
  );

const DAY = learningDaySchema.parse({
  date: '2026-11-28',
  enabled: true,
  runs: [{ runId: 'r1', status: 'done', startedAt: null, finishedAt: null, conversations: 14 }],
  items: [
    {
      id: 'i1',
      kind: 'knowledge',
      title: 'Shipping to Eilat',
      text: 'Two to four business days.',
      question: 'How long to Eilat?',
      conversationIds: ['c1'],
      learnedAt: '2026-11-28T02:00:00Z',
      runId: 'r1',
    },
    {
      id: 'i2',
      kind: 'rule',
      title: 'Stock first',
      text: 'Check stock before promising a date.',
      employeeName: 'Sari',
      runId: 'r1',
    },
    { id: 'bad', kind: 'poem', title: 'x', text: 'y', runId: 'r1' },
  ],
  conflicts: [
    {
      question: 'Do you ship abroad?',
      newAnswer: 'Yes, to Europe.',
      existingTitle: 'Shipping',
      conversationIds: [],
    },
  ],
  skipped: { duplicates: 3 },
});

beforeEach(() => {
  setLearningEnabled.mockReset();
  undoLearned.mockReset();
});

describe('★★ the contract', () => {
  it('a day reads; one unreadable item drops that item, never the day', () => {
    expect(DAY.items.map((i) => i.id)).toEqual(['i1', 'i2']);
    expect(DAY.skipped.duplicates).toBe(3);
  });

  it('the days list, and only a real calendar day is a date to ask for', () => {
    expect(
      learningDaysSchema.parse([{ date: '2026-11-28', items: 2, conflicts: 1 }, 'x']),
    ).toHaveLength(1);
    expect(isLearningDate('2026-11-28')).toBe(true);
    expect(isLearningDate('2026-02-30')).toBe(false);
    expect(isLearningDate('28/11/2026')).toBe(false);
    expect(isLearningDate(undefined)).toBe(false);
  });
});

describe('★★ the screen', () => {
  const screenWith = async (over: Partial<Parameters<typeof LearningScreen>[0]> = {}) =>
    wrap(
      await LearningScreen({
        enabled: true,
        days: [{ date: '2026-11-28', items: 2, conflicts: 1 }],
        day: DAY,
        dayFailed: false,
        selected: null,
        ...over,
      }),
    );

  it('★ the day: its run, each item with its kind and an undo, the conflicts, the duplicates', async () => {
    await screenWith();
    expect(screen.getByTestId('learning-run-r1')).toHaveTextContent(
      'Learned from 14 conversations.',
    );
    expect(screen.getByTestId('learning-item-i1')).toHaveTextContent('Knowledge');
    expect(screen.getByTestId('learning-item-i1')).toHaveTextContent('How long to Eilat?');
    expect(screen.getByTestId('learning-item-i2')).toHaveTextContent('Rule');
    expect(screen.getByTestId('learning-item-i2')).toHaveTextContent('Sari');
    expect(screen.getByTestId('learning-undo-i1')).toBeInTheDocument();
    expect(screen.getByTestId('learning-undo-run-r1')).toHaveTextContent(
      'Undo everything learned this day',
    );
    expect(screen.getByTestId('learning-conflicts')).toHaveTextContent(
      'Nothing in it was changed.',
    );
    expect(screen.getByTestId('learning-skipped')).toHaveTextContent('3 answers weren’t added');
    expect(screen.getByTestId('learning-day-2026-11-28')).toHaveAttribute('aria-current', 'page');
    expect(screen.getByTestId('learning-day-2026-11-28')).toHaveAttribute(
      'href',
      '/studio/learning?date=2026-11-28',
    );
  });

  it('★★ an unread day says so: never "nothing was learned"', async () => {
    await screenWith({ day: null, dayFailed: true, selected: '2026-11-27' });
    expect(screen.getByTestId('learning-day-failed')).toBeInTheDocument();
    expect(screen.queryByTestId('learning-day-empty')).toBeNull();
  });

  it('★★ an unread setting draws no switch and says so: never "off"', async () => {
    await screenWith({ enabled: null });
    expect(screen.getByTestId('learning-settings-failed')).toBeInTheDocument();
    expect(screen.queryByTestId('learning-switch')).toBeNull();
    expect(screen.queryByTestId('learning-off')).toBeNull();
  });

  it('off: says what turning it on does', async () => {
    await screenWith({ enabled: false, days: [], day: null });
    expect(screen.getByTestId('learning-off')).toHaveTextContent('Daily learning is off.');
    expect(screen.getByTestId('learning-no-days')).toBeInTheDocument();
  });

  it('a day with nothing: says so', async () => {
    await screenWith({ day: { ...DAY, items: [], conflicts: [], skipped: { duplicates: 0 } } });
    expect(screen.getByTestId('learning-day-empty')).toHaveTextContent(
      'Nothing was learned this day.',
    );
    expect(screen.queryByTestId('learning-undo-run-r1')).toBeNull();
  });
});

describe('★★ the controls', () => {
  it('the switch: on, saved; a refusal moves it back and says why', async () => {
    setLearningEnabled.mockResolvedValueOnce({ ok: false, reason: 'forbidden' });
    wrap(<LearningSwitch enabled={false} />);
    await userEvent.click(screen.getByTestId('learning-switch'));
    expect(setLearningEnabled).toHaveBeenCalledWith(true);
    expect(screen.getByTestId('learning-switch')).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByTestId('learning-switch-problem')).toHaveTextContent(
      'Only admins can change this.',
    );
  });

  it('without the knowledge write permission: disabled, and says who can', () => {
    wrap(<LearningSwitch enabled />, ['ai:knowledge:read']);
    expect(screen.getByTestId('learning-switch')).toBeDisabled();
    expect(screen.getByTestId('learning-switch-row')).toHaveTextContent(
      'Only admins can change this.',
    );
  });

  it('★ one item: undone at once', async () => {
    undoLearned.mockResolvedValueOnce({ ok: true });
    wrap(<UndoLearned target={{ item: 'i1' }} />);
    await userEvent.click(screen.getByTestId('learning-undo-i1'));
    expect(undoLearned).toHaveBeenCalledWith({ item: 'i1' });
    expect(screen.getByTestId('learning-undo-i1-done')).toHaveTextContent('Undone.');
  });

  it('★★ a whole day asks first, saying how many', async () => {
    undoLearned.mockResolvedValueOnce({ ok: true });
    wrap(<UndoLearned target={{ run: 'r1' }} count={2} />);
    await userEvent.click(screen.getByTestId('learning-undo-run-r1'));
    expect(undoLearned).not.toHaveBeenCalled();
    expect(screen.getByTestId('learning-undo-run-r1-ask')).toHaveTextContent(
      'Undo all 2 items learned this day?',
    );
    await userEvent.click(screen.getByTestId('learning-undo-run-r1-yes'));
    expect(undoLearned).toHaveBeenCalledWith({ run: 'r1' });
  });

  it('a refusal says why', async () => {
    undoLearned.mockResolvedValueOnce({ ok: false, reason: 'gone' });
    wrap(<UndoLearned target={{ item: 'i1' }} />);
    await userEvent.click(screen.getByTestId('learning-undo-i1'));
    expect(screen.getByTestId('learning-undo-i1-problem')).toHaveTextContent(
      'This was already undone.',
    );
  });

  it('★ in Hebrew', () => {
    wrap(<UndoLearned target={{ item: 'i1' }} />, ADMIN, 'he');
    expect(screen.getByTestId('learning-undo-i1')).toHaveTextContent('לבטל');
  });
});
