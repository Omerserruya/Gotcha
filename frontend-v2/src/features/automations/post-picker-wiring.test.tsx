import { fireEvent, render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { automationSchema, catalogSchema } from '@/api/contracts/automations';
import automationsMessages from '@/i18n/messages/en/automations.json';
import commonMessages from '@/i18n/messages/en/common.json';

/**
 * A1 (Omer, 01.12): the comment trigger picks its posts by thumbnail when the
 * accounts were read; otherwise the ids are typed, as before.
 * ⚠ The platform is mocked: nothing is read or saved.
 */
vi.mock('@/i18n/navigation', () => ({
  Link: ({ href, children, ...rest }: { href: unknown; children: ReactNode }) => (
    <a href={typeof href === 'string' ? href : JSON.stringify(href)} {...rest}>
      {children}
    </a>
  ),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
const actions = vi.hoisted(() => ({
  setLive: vi.fn(),
  readCatalog: vi.fn(),
  createAutomation: vi.fn(),
  publishAutomation: vi.fn(),
  readRuns: vi.fn(),
  readRun: vi.fn(),
  provisionWebhook: vi.fn(),
  deleteAutomation: vi.fn(),
  checkGraph: vi.fn(),
}));
vi.mock('./automation-actions', () => actions);

vi.mock('./post-actions', () => ({
  readPosts: vi.fn(async () => ({ ok: true, posts: [], nextCursor: null })),
}));

import { Builder } from './Builder';

const catalog = catalogSchema.parse({
  data: {
    context: { channel: null, firstStep: false, hasCustomer: true, afterNodeType: null },
    groups: [],
    variables: [],
  },
}).data;

const show = (accounts: unknown) => {
  render(
    <NextIntlClientProvider
      locale="en"
      timeZone="Asia/Jerusalem"
      messages={{ automations: automationsMessages, common: commonMessages }}
    >
      <Builder
        automation={automationSchema.parse({
          id: 'r1',
          name: 'Comments',
          description: null,
          status: 'live',
          trigger: { type: 'comment_received', config: { postIds: ['p1'] } },
          nodes: [{ id: 't', type: 'automation_trigger', data: {} }],
          edges: [],
          stats: { runsThisWeek: 0, lastRunAt: null, lastRunStatus: null },
          updatedAt: '2026-12-01T09:00:00Z',
        })}
        catalog={catalog}
        stats={{}}
        webhook={null}
        choices={{
          employees: [],
          teams: [],
          members: [],
          activeMembers: [],
          activeTeams: [],
          skills: [],
          hours: { configured: true, aiSilent: false },
          accounts: accounts as never,
        }}
      />
    </NextIntlClientProvider>,
  );
  fireEvent.click(screen.getByTestId('node-t'));
};

describe('★★ A1: the comment trigger’s posts', () => {
  it('★★ Instagram or Messenger accounts read: the picker, with the saved post chosen', () => {
    show([
      { id: 'ig1', channel: 'INSTAGRAM', name: '@shop' },
      { id: 'wa1', channel: 'WHATSAPP', name: '+972' },
    ]);
    expect(screen.getByTestId('post-picker')).toBeInTheDocument();
    expect(screen.getByTestId('post-picker-chosen')).toBeChecked();
    expect(screen.queryByTestId('inspector-post-ids')).toBeNull();
  });

  it('★ none read (or none of those channels): the ids typed, as before', () => {
    show(null);
    expect(screen.queryByTestId('post-picker')).toBeNull();
    expect(screen.getByTestId('inspector-post-ids')).toHaveValue('p1');
  });

  it('★ the keywords come before the posts (Omer, 15.12), with the typed ids and with the picker', () => {
    show([{ id: 'ig1', channel: 'INSTAGRAM', name: '@shop' }]);
    expect(
      isBefore(screen.getByTestId('inspector-keywords'), screen.getByTestId('post-picker')),
    ).toBe(true);
  });

  it('★ and when the ids are typed, the keywords still come first', () => {
    show(null);
    expect(
      isBefore(screen.getByTestId('inspector-keywords'), screen.getByTestId('inspector-post-ids')),
    ).toBe(true);
  });
});

/** a comes before b in the document. */
const isBefore = (a: Element, b: Element) =>
  Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
