import { fireEvent, render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { automationSchema, catalogSchema } from '@/api/contracts/automations';
import automationsMessages from '@/i18n/messages/en/automations.json';
import commonMessages from '@/i18n/messages/en/common.json';
import heAutomationsMessages from '@/i18n/messages/he/automations.json';
import heCommonMessages from '@/i18n/messages/he/common.json';

/**
 * "Turn it on?" (Supervisor, 01.12, the A6 run): a keyword-only trigger runs
 * only on a message or comment with the keyword, and the question says so.
 * ⚠ The platform is mocked: nothing is published.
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

import { Builder } from './Builder';

const catalog = catalogSchema.parse({
  data: {
    context: { channel: null, firstStep: false, hasCustomer: true, afterNodeType: null },
    groups: [],
    variables: [],
  },
}).data;

const ask = (trigger: Record<string, unknown>, locale: 'en' | 'he' = 'en') => {
  render(
    <NextIntlClientProvider
      locale={locale}
      timeZone="Asia/Jerusalem"
      messages={
        locale === 'he'
          ? { automations: heAutomationsMessages, common: heCommonMessages }
          : { automations: automationsMessages, common: commonMessages }
      }
    >
      <Builder
        automation={automationSchema.parse({
          id: 'r1',
          name: 'Check',
          description: null,
          status: 'draft',
          trigger,
          nodes: [
            { id: 't', type: 'automation_trigger', data: {} },
            { id: 'm', type: 'send_message_text', data: { text: 'Hi' } },
          ],
          edges: [{ id: 'e', source: 't', target: 'm', sourceHandle: null }],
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
        }}
      />
    </NextIntlClientProvider>,
  );
  fireEvent.click(screen.getByTestId('builder-publish'));
  return screen.getByTestId('builder-turn-on');
};

describe('★★ "Turn it on?" says what runs it', () => {
  it('★★ a message trigger with a keyword: "a message with the keyword"', () => {
    expect(
      ask({ type: 'message_received', config: { keywords: ['A6-CHECK-1201'], match: 'exact' } }),
    ).toHaveTextContent('From now on, every time a message with the keyword comes in, this runs.');
  });

  it('★ without one: every message, as before', () => {
    expect(ask({ type: 'message_received', config: {} })).toHaveTextContent(
      'every time a message comes in, this runs.',
    );
  });

  it('★ blank keywords are no keyword', () => {
    expect(ask({ type: 'message_received', config: { keywords: ['  '] } })).toHaveTextContent(
      'every time a message comes in',
    );
  });

  it('★ a comment trigger with a keyword, in Hebrew', () => {
    expect(
      ask({ type: 'comment_received', config: { keywords: ['מחיר'] } }, 'he'),
    ).toHaveTextContent('שמישהו מגיב עם מילת המפתח על אחד הפוסטים שלה');
  });
});

describe('★ the route’s "no end" warning, in our words', () => {
  it('no_terminal reads as how the flow ends, never the route’s "never completes"', async () => {
    const { issueWords } = await import('./issue-words');
    expect(
      issueWords({
        severity: 'warning',
        code: 'no_terminal',
        nodeId: null,
        message: 'No reachable end or route step - the process never completes.',
      } as never),
    ).toEqual({ key: 'issues.no_terminal' });
    expect(automationsMessages.issues.no_terminal).toBe('the flow ends after its last step');
  });
});
