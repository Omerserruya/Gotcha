import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import en from '@/i18n/messages/en/knowledge.json';
import he from '@/i18n/messages/he/knowledge.json';
import { PermissionsProvider } from '@/permissions/permissions-context';

const { setLearningEnabled } = vi.hoisted(() => ({
  setLearningEnabled: vi.fn(async (..._a: unknown[]): Promise<unknown> => {
    throw new Error('a test must never change learning for real');
  }),
}));
vi.mock('./learning-actions', () => ({ setLearningEnabled, undoLearned: vi.fn() }));
vi.mock('@/i18n/navigation', () => ({
  Link: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

import { LearningInKnowledge } from './LearningInKnowledge';

const ADMIN = ['ai:knowledge:read', 'ai:knowledge:write'];
const show = (enabled: boolean | null, permissions = ADMIN, locale: 'en' | 'he' = 'en') =>
  render(
    <NextIntlClientProvider
      locale={locale}
      messages={{ knowledge: locale === 'en' ? en : he }}
      timeZone="UTC"
    >
      <PermissionsProvider permissions={permissions as never} tenantId="t1">
        <LearningInKnowledge enabled={enabled} />
      </PermissionsProvider>
    </NextIntlClientProvider>,
  );

beforeEach(() => {
  setLearningEnabled.mockReset();
});

describe('★★ daily learning on Knowledge (Omer 08.12): a row, not an area', () => {
  it('Hebrew: its name, one line, the switch, and "What was learned" to the day screen', () => {
    show(true, ADMIN, 'he');
    const row = screen.getByTestId('knowledge-learning');
    expect(row).toHaveTextContent('למידה יומית');
    expect(row).toHaveTextContent('GOTCHA לומדת כל לילה מהתשובות של הצוות ומוסיפה לידע.');
    expect(screen.getByRole('switch', { name: 'למידה יומית' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    expect(screen.getByTestId('knowledge-learning-days')).toHaveTextContent('מה נלמד');
    expect(screen.getByTestId('knowledge-learning-days').getAttribute('href')).toBe(
      '/studio/learning',
    );
    // The tour's step finds it here now.
    expect(row.getAttribute('data-tour')).toBe('knowledge-learning');
  });

  it('★ an admin switches it: PUT, optimistic', async () => {
    setLearningEnabled.mockResolvedValue({ ok: true });
    show(false);
    const toggle = screen.getByRole('switch', { name: 'Daily learning' });
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    await userEvent.click(toggle);
    expect(setLearningEnabled).toHaveBeenCalledWith(true);
    expect(toggle).toHaveAttribute('aria-checked', 'true');
  });

  it('★ without ai:knowledge:write: the state is seen, the switch cannot move', () => {
    show(true, ['ai:knowledge:read']);
    expect(screen.getByRole('switch')).toBeDisabled();
    expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByTestId('learning-switch-row')).toHaveTextContent(
      'Only admins can change this.',
    );
  });

  it('★ unread: said, never drawn as off; the way to the days stays', () => {
    show(null);
    expect(screen.queryByRole('switch')).toBeNull();
    expect(screen.getByTestId('learning-settings-failed')).toBeInTheDocument();
    expect(screen.getByTestId('knowledge-learning-days')).toBeInTheDocument();
  });
});
