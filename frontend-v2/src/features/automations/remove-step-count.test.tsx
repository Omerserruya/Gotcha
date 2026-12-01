import { act, fireEvent, render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { automationSchema, catalogSchema, type Automation } from '@/api/contracts/automations';
import automationsMessages from '@/i18n/messages/en/automations.json';
import commonMessages from '@/i18n/messages/en/common.json';
import heAutomationsMessages from '@/i18n/messages/he/automations.json';
import heCommonMessages from '@/i18n/messages/he/common.json';

/**
 * A4 (Omer, 01.12): removing one step from its panel said it would remove 2
 * and removed 1. The confirm now counts what Remove actually takes: a step
 * with one way on goes alone and its neighbours are joined; only a branching
 * step takes what only it leads to.
 * ⚠ The platform is mocked: nothing is saved.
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

const NOW = new Date('2026-12-01T10:00:00Z');

const msg = (id: string) => ({ id, type: 'send_message', data: { text: `hello ${id}` } });
const edge = (source: string, target: string, sourceHandle: string | null = null) => ({
  id: `${source}-${target}`,
  source,
  target,
  sourceHandle,
});

const automation = (nodes: unknown[], edges: unknown[]): Automation =>
  automationSchema.parse({
    id: 'r1',
    name: 'Welcome',
    description: null,
    status: 'live',
    trigger: { type: 'conversation_started', config: { channels: ['WHATSAPP'] } },
    nodes: [{ id: 't', type: 'automation_trigger', data: {} }, ...nodes],
    edges,
    stats: { runsThisWeek: 0, lastRunAt: null, lastRunStatus: null },
    updatedAt: '2026-12-01T09:00:00Z',
  });

const catalog = catalogSchema.parse({
  data: {
    context: { channel: null, firstStep: false, hasCustomer: true, afterNodeType: null },
    groups: [],
    variables: [],
  },
}).data;

const choices = {
  employees: [],
  teams: [],
  members: [],
  activeMembers: [],
  activeTeams: [],
  skills: [],
  hours: { configured: true, aiSilent: false },
};

const show = (a: Automation, open: string, locale: 'en' | 'he' = 'en') => {
  render(
    <NextIntlClientProvider
      locale={locale}
      timeZone="Asia/Jerusalem"
      now={NOW}
      messages={
        locale === 'he'
          ? { automations: heAutomationsMessages, common: heCommonMessages }
          : { automations: automationsMessages, common: commonMessages }
      }
    >
      <Builder automation={a} catalog={catalog} stats={{}} webhook={null} choices={choices} />
    </NextIntlClientProvider>,
  );
  fireEvent.click(screen.getByTestId(`node-${open}`));
  fireEvent.click(screen.getByTestId('inspector-remove'));
};

/** Publish, and the graph as it was sent. */
const published = async () => {
  await act(async () => {
    fireEvent.click(screen.getByTestId('builder-publish'));
  });
  return actions.publishAutomation.mock.calls.at(-1)![1] as {
    nodes: { id: string }[];
    edges: { source: string; target: string }[];
  };
};

beforeEach(() => {
  actions.publishAutomation.mockReset().mockResolvedValue({ ok: false, reason: 'failed' });
});

describe('★★ A4: removing one step says what it removes', () => {
  // t → a → b → c: removing b joins a to c.
  const line = automation(
    [msg('a'), msg('b'), msg('c')],
    [edge('t', 'a'), edge('a', 'b'), edge('b', 'c')],
  );

  it('★★ a step in the middle of a line: "this step", never "and 1 step after it"', () => {
    show(line, 'b');
    const said = screen.getByRole('alert');
    expect(said).toHaveTextContent(automationsMessages.inspector.removeOne);
    expect(said).not.toHaveTextContent(/only it leads to/);
  });

  it('★★ and Remove takes that one step only, joining its neighbours', async () => {
    show(line, 'b');
    fireEvent.click(screen.getByTestId('inspector-remove-yes'));
    const sent = await published();
    expect(sent.nodes.map((n) => n.id).sort()).toEqual(['a', 'c', 't']);
    expect(sent.edges.some((e) => e.source === 'a' && e.target === 'c')).toBe(true);
  });

  it('★ the last step: "this step"', () => {
    show(line, 'c');
    expect(screen.getByRole('alert')).toHaveTextContent(automationsMessages.inspector.removeOne);
  });

  // t → if → (true: x → y, false: z): removing the condition takes x, y and z.
  const branching = automation(
    [{ id: 'if', type: 'condition_group', data: {} }, msg('x'), msg('y'), msg('z')],
    [edge('t', 'if'), edge('if', 'x', 'true'), edge('x', 'y'), edge('if', 'z', 'false')],
  );

  it('★★ a branching step names exactly what goes with it, and that is what goes', async () => {
    show(branching, 'if');
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Remove this step and the 3 steps only it leads to?',
    );
    fireEvent.click(screen.getByTestId('inspector-remove-yes'));
    const sent = await published();
    expect(sent.nodes.map((n) => n.id)).toEqual(['t']);
  });

  it('★ Hebrew, a branch with one step after it: the singular', () => {
    show(
      automation(
        [{ id: 'if', type: 'condition_group', data: {} }, msg('x')],
        [edge('t', 'if'), edge('if', 'x', 'true')],
      ),
      'if',
      'he',
    );
    expect(screen.getByRole('alert')).toHaveTextContent(
      'להסיר את הצעד ואת הצעד שרק הוא מוביל אליו?',
    );
  });
});
