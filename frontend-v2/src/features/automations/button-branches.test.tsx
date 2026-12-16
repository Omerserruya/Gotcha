import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  automationSchema,
  catalogSchema,
  type Automation,
  type AutomationNode,
} from '@/api/contracts/automations';
import automationsMessages from '@/i18n/messages/en/automations.json';
import commonMessages from '@/i18n/messages/en/common.json';
import heAutomationsMessages from '@/i18n/messages/he/automations.json';
import heCommonMessages from '@/i18n/messages/he/common.json';

/**
 * A5/A7 (Omer, 01.12; Backend 7ce4bb3f, 3d364b64): a buttons step branches on
 * itself - one way on per reply button, "any other reply", and "no reply"
 * once it waits a set time - and each button is a reply or a link, within
 * each channel's limits. The shape every existing automation has (buttons,
 * then a wait for reply) keeps working as it was.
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

import { Builder, branchName } from './Builder';
import { buttonRules } from './Inspector';
import { freeHandles, outputsOf, withButtonStep, type Graph } from './graph';

const en = automationsMessages.inspector.buttonRules;
const NOW = new Date('2026-12-01T10:00:00Z');

const node = (id: string, type: string, data: Record<string, unknown> = {}): AutomationNode =>
  ({ id, type, position: { x: 0, y: 0 }, data }) as AutomationNode;
const edge = (source: string, target: string, sourceHandle: string | null = null) => ({
  id: `${source}-${target}-${sourceHandle ?? 'next'}`,
  source,
  target,
  sourceHandle,
});
const BUTTONS = [
  { id: 'yes', type: 'reply', title: 'Yes' },
  { id: 'site', type: 'url', title: 'Our site', url: 'https://example.com' },
  { id: 'no', type: 'reply', title: 'No' },
];

describe('★★ A5: the buttons step’s own branches', () => {
  it('★★ a new step: one per REPLY button, then any other reply - a link gets none, no "next"', () => {
    const b = node('b', 'send_buttons', { text: 'Pick', buttons: BUTTONS });
    const g: Graph = { nodes: [node('t', 'automation_trigger'), b], edges: [edge('t', 'b')] };
    expect(outputsOf(b, g)).toEqual(['btn:yes', 'btn:no', 'other']);
  });

  it('★★ "no reply" only once it waits a set time', () => {
    const b = node('b', 'send_buttons', { buttons: BUTTONS, timeoutMinutes: 30 });
    const g: Graph = { nodes: [node('t', 'automation_trigger'), b], edges: [edge('t', 'b')] };
    expect(outputsOf(b, g)).toEqual(['btn:yes', 'btn:no', 'other', 'timeout']);
    const zero = node('b', 'send_buttons', { buttons: BUTTONS, timeoutMinutes: 0 });
    expect(outputsOf(zero, { ...g, nodes: [g.nodes[0]!, zero] })).not.toContain('timeout');
  });

  it('★★ the existing shape (buttons, a plain line on to a wait for reply) works as it did', () => {
    const b = node('b', 'send_buttons', { buttons: BUTTONS });
    const w = node('w', 'wait_for_reply', {});
    const g: Graph = {
      nodes: [node('t', 'automation_trigger'), b, w, node('x', 'add_tag')],
      edges: [edge('t', 'b'), edge('b', 'w'), edge('w', 'x', 'btn:yes')],
    };
    expect(outputsOf(b, g)).toEqual(['next']);
    expect(freeHandles(b, g)).toEqual([]);
    expect(outputsOf(w, g)).toEqual(['btn:yes', 'btn:site', 'btn:no', 'reply', 'timeout']);
  });

  it('★ one with branches never offers a plain line beside them (buttons_next_with_branches)', () => {
    const b = node('b', 'send_buttons', { buttons: BUTTONS });
    const g: Graph = {
      nodes: [node('t', 'automation_trigger'), b, node('x', 'add_tag')],
      edges: [edge('t', 'b'), edge('b', 'x', 'btn:yes')],
    };
    expect(freeHandles(b, g)).toEqual(['btn:no', 'other']);
  });

  it('★★ a button removed takes its branch’s line and the steps only it reached, counted', () => {
    const b = node('b', 'send_buttons', { buttons: BUTTONS });
    const g: Graph = {
      nodes: [
        node('t', 'automation_trigger'),
        b,
        node('x', 'add_tag'),
        node('y', 'add_tag'),
        node('z', 'add_tag'),
      ],
      edges: [edge('t', 'b'), edge('b', 'x', 'btn:yes'), edge('x', 'y'), edge('b', 'z', 'other')],
    };
    const made = withButtonStep(g, 'b', {
      buttons: BUTTONS.filter((x) => x.id !== 'yes') as never,
    });
    expect(made.lost).toBe(2);
    expect(made.graph.nodes.map((n) => n.id)).toEqual(['t', 'b', 'z']);
    expect(made.graph.edges.map((e) => e.sourceHandle)).toEqual([null, 'other']);
  });

  it('★ a step still reached another way is kept; a reply made a link drops its line', () => {
    const b = node('b', 'send_buttons', { buttons: BUTTONS });
    const g: Graph = {
      nodes: [node('t', 'automation_trigger'), b, node('x', 'add_tag')],
      edges: [edge('t', 'b'), edge('b', 'x', 'btn:yes'), edge('b', 'x', 'other')],
    };
    const made = withButtonStep(g, 'b', {
      buttons: BUTTONS.map((x) => (x.id === 'yes' ? { ...x, type: 'url' } : x)) as never,
    });
    expect(made.lost).toBe(0);
    expect(made.graph.edges.map((e) => e.sourceHandle)).toEqual([null, 'other']);
  });

  it('★ the wait cleared drops the "no reply" line', () => {
    const b = node('b', 'send_buttons', { buttons: BUTTONS, timeoutMinutes: 30 });
    const g: Graph = {
      nodes: [node('t', 'automation_trigger'), b, node('x', 'add_tag')],
      edges: [edge('t', 'b'), edge('b', 'x', 'timeout')],
    };
    const made = withButtonStep(g, 'b', { timeoutMinutes: undefined });
    expect(made.lost).toBe(1);
    expect(made.graph.edges).toHaveLength(1);
  });
});

describe('★★ A7: what the trigger’s channels allow', () => {
  const rules = (type: string, channels: string[] = []) =>
    buttonRules({ type, config: { channels } } as never);
  it('★★ WhatsApp in reach: its rule; Instagram/Messenger: theirs; both when both', () => {
    expect(rules('message_received', ['WHATSAPP'])).toEqual({
      whatsapp: true,
      meta: false,
      commentInstagram: false,
      links: true,
    });
    expect(rules('message_received', ['INSTAGRAM'])).toEqual({
      whatsapp: false,
      meta: true,
      commentInstagram: false,
      links: true,
    });
    expect(rules('message_received')).toMatchObject({ whatsapp: true, meta: true, links: true });
  });
  it('★ a comment’s private reply, or only email and web chat: no link buttons', () => {
    expect(rules('comment_received').links).toBe(false);
    expect(rules('comment_received', ['INSTAGRAM', 'MESSENGER']).links).toBe(false);
    expect(rules('comment_received', ['MESSENGER']).links).toBe(false);
  });
  it('★★ a comment automation on Instagram alone: links, under its own rule (Backend 15.12)', () => {
    expect(rules('comment_received', ['INSTAGRAM'])).toMatchObject({
      commentInstagram: true,
      links: true,
    });
    expect(rules('message_received', ['EMAIL', 'WEBCHAT']).links).toBe(false);
  });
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

const automation = (
  nodes: unknown[],
  edges: unknown[],
  trigger: Record<string, unknown> = {
    type: 'message_received',
    config: { channels: ['WHATSAPP'] },
  },
): Automation =>
  automationSchema.parse({
    id: 'r1',
    name: 'Menu',
    description: null,
    status: 'live',
    trigger,
    nodes: [{ id: 't', type: 'automation_trigger', data: {} }, ...nodes],
    edges,
    stats: { runsThisWeek: 0, lastRunAt: null, lastRunStatus: null },
    updatedAt: '2026-12-01T09:00:00Z',
  });

const show = (a: Automation, locale: 'en' | 'he' = 'en') => {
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
  fireEvent.click(screen.getByTestId('node-b'));
};

const published = async () => {
  await act(async () => {
    fireEvent.click(screen.getByTestId('builder-publish'));
  });
  return actions.publishAutomation.mock.calls.at(-1)![1] as {
    nodes: { id: string; data: Record<string, unknown> }[];
    edges: { source: string; target: string; sourceHandle: string | null }[];
  };
};

beforeEach(() => {
  actions.publishAutomation.mockReset().mockResolvedValue({ ok: false, reason: 'failed' });
});

const fresh = (buttons: unknown[] = [{ id: 'yes', type: 'reply', title: 'Yes' }], data = {}) =>
  automation(
    [{ id: 'b', type: 'send_buttons', data: { text: 'Pick', buttons, ...data } }],
    [{ id: 'e1', source: 't', target: 'b', sourceHandle: null }],
  );

describe('★★ the canvas and the step’s panel', () => {
  it('★★ a new step: each reply button and "Any other reply" are free branches on the canvas', () => {
    show(
      fresh([
        { id: 'yes', type: 'reply', title: 'Yes' },
        { id: 'no', type: 'reply', title: 'No' },
      ]),
    );
    expect(screen.getByTestId('add-b-btn:yes')).toHaveTextContent('Yes');
    expect(screen.getByTestId('add-b-btn:no')).toHaveTextContent('No');
    expect(screen.getByTestId('add-b-other')).toHaveTextContent(automationsMessages.branches.reply);
    expect(screen.queryByTestId('add-b-next')).toBeNull();
  });

  it('★★ "+ Link button" adds a link: named so on it, a link field, no branch for it, and it says why', () => {
    show(fresh([{ id: 'yes', type: 'reply', title: 'Yes' }]));
    expect(screen.queryByTestId('inspector-button-type-0')).toBeNull();
    expect(screen.getByTestId('inspector-button-kind-0')).toHaveTextContent(
      automationsMessages.inspector.buttonKind.reply,
    );
    fireEvent.click(screen.getByTestId('inspector-add-link'));
    expect(screen.getByTestId('inspector-button-kind-1')).toHaveTextContent(
      automationsMessages.inspector.buttonKind.url,
    );
    expect(screen.getByLabelText(automationsMessages.inspector.buttonUrl)).toBe(
      screen.getByTestId('inspector-button-url-1'),
    );
    expect(screen.getByTestId('inspector-button-note-1')).toHaveTextContent(en.linkNoBranch);
    expect(screen.queryByTestId('add-b-btn:site')).toBeNull();
  });

  it('★★ WhatsApp: a link with replies, and two links, are said at once', () => {
    show(
      fresh([
        { id: 'a', type: 'reply', title: 'A' },
        { id: 'l1', type: 'url', title: 'L1', url: 'https://a.example' },
      ]),
    );
    expect(screen.getByTestId('inspector-button-problem')).toHaveTextContent(en.linkAlone);
    fireEvent.click(screen.getByTestId('inspector-button-remove-0'));
    fireEvent.click(screen.getByTestId('inspector-add-link'));
    expect(screen.getByTestId('inspector-button-problem')).toHaveTextContent(en.oneLink);
    expect(screen.getByTestId('inspector-button-rules')).toHaveTextContent(en.whatsapp);
  });

  it('★ Instagram only: links and replies together are fine there', () => {
    show(
      automation(
        [
          {
            id: 'b',
            type: 'send_buttons',
            data: {
              text: 'Pick',
              buttons: [
                { id: 'a', type: 'reply', title: 'A' },
                { id: 'l1', type: 'url', title: 'L1', url: 'https://a.example' },
              ],
            },
          },
        ],
        [{ id: 'e1', source: 't', target: 'b', sourceHandle: null }],
        { type: 'message_received', config: { channels: ['INSTAGRAM'] } },
      ),
    );
    expect(screen.queryByTestId('inspector-button-problem')).toBeNull();
    expect(screen.getByTestId('inspector-button-rules')).toHaveTextContent(en.meta);
  });

  it('★ an address that is not https:// is said at its button', () => {
    show(fresh([{ id: 'l', type: 'url', title: 'Site', url: 'http://plain.example' }]));
    expect(screen.getByTestId('inspector-button-note-0')).toHaveTextContent(en.badUrl);
  });

  it('★★ a comment automation on Instagram alone: links allowed, and its own rule (Backend 15.12)', () => {
    show(
      automation(
        [
          {
            id: 'b',
            type: 'send_buttons',
            data: {
              text: 'Pick',
              buttons: [
                { id: 'y', type: 'reply', title: 'Y' },
                { id: 'l', type: 'url', title: 'Shop', url: 'https://a.example' },
              ],
            },
          },
        ],
        [{ id: 'e1', source: 't', target: 'b', sourceHandle: null }],
        { type: 'comment_received', config: { channels: ['INSTAGRAM'] } },
      ),
    );
    expect(screen.getByTestId('inspector-add-link')).toBeInTheDocument();
    expect(screen.queryByTestId('inspector-button-problem')).toBeNull();
    const rules = screen.getByTestId('inspector-button-rules');
    expect(rules).toHaveTextContent(en.commentInstagram);
    expect(rules).not.toHaveTextContent(en.meta);
  });

  it('★★ a comment automation with Messenger too: no "+ Link button", and a link already there is said', () => {
    show(
      automation(
        [
          {
            id: 'b',
            type: 'send_buttons',
            data: {
              text: 'Pick',
              buttons: [{ id: 'l', type: 'url', title: 'Shop', url: 'https://a.example' }],
            },
          },
        ],
        [{ id: 'e1', source: 't', target: 'b', sourceHandle: null }],
        { type: 'comment_received', config: { channels: ['INSTAGRAM', 'MESSENGER'] } },
      ),
    );
    expect(screen.queryByTestId('inspector-add-link')).toBeNull();
    expect(screen.getByTestId('inspector-add-option')).toBeInTheDocument();
    expect(screen.getByTestId('inspector-button-problem')).toHaveTextContent(en.noLinks);
  });

  it('★ a comment automation: reply buttons only, said', () => {
    show(
      automation(
        [
          {
            id: 'b',
            type: 'send_buttons',
            data: { text: 'Pick', buttons: [{ id: 'y', title: 'Y' }] },
          },
        ],
        [{ id: 'e1', source: 't', target: 'b', sourceHandle: null }],
        { type: 'comment_received', config: {} },
      ),
    );
    expect(screen.queryByTestId('inspector-add-link')).toBeNull();
    expect(screen.getByTestId('inspector-button-rules')).toHaveTextContent(en.noLinks);
  });

  it('★★ a wait set: "No reply" becomes a branch, and it is published in minutes', async () => {
    show(fresh());
    expect(screen.queryByTestId('add-b-timeout')).toBeNull();
    fireEvent.change(screen.getByTestId('inspector-button-timeout'), { target: { value: '45' } });
    expect(screen.getByTestId('add-b-timeout')).toHaveTextContent(
      automationsMessages.branches.timeout,
    );
    const sent = await published();
    expect(sent.nodes.find((n) => n.id === 'b')!.data.timeoutMinutes).toBe(45);
  });

  it('★★ removing a button with steps on its branch asks first, with how many; Keep keeps them', async () => {
    show(
      automation(
        [
          {
            id: 'b',
            type: 'send_buttons',
            data: {
              text: 'Pick',
              buttons: [
                { id: 'yes', type: 'reply', title: 'Yes' },
                { id: 'no', type: 'reply', title: 'No' },
              ],
            },
          },
          { id: 'x', type: 'add_tag', data: { tag: 'a' } },
          { id: 'y', type: 'add_tag', data: { tag: 'b' } },
        ],
        [
          { id: 'e1', source: 't', target: 'b', sourceHandle: null },
          { id: 'e2', source: 'b', target: 'x', sourceHandle: 'btn:yes' },
          { id: 'e3', source: 'x', target: 'y', sourceHandle: null },
        ],
      ),
    );
    fireEvent.click(screen.getByTestId('inspector-button-remove-0'));
    expect(screen.getByTestId('inspector-button-confirm')).toHaveTextContent(
      'This removes the 2 steps on its branch too.',
    );
    fireEvent.click(
      within(screen.getByTestId('inspector-button-confirm')).getByText(
        automationsMessages.inspector.keep,
      ),
    );
    expect(screen.getByTestId('node-x')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('inspector-button-remove-0'));
    fireEvent.click(screen.getByTestId('inspector-button-confirm-yes'));
    const sent = await published();
    expect(sent.nodes.map((n) => n.id)).toEqual(['t', 'b']);
    expect((sent.nodes[1]!.data.buttons as { id: string }[]).map((b) => b.id)).toEqual(['no']);
  });

  it('★★ the existing shape says where its branches are, and offers no wait of its own', () => {
    show(
      automation(
        [
          {
            id: 'b',
            type: 'send_buttons',
            data: { text: 'Pick', buttons: [{ id: 'yes', title: 'Yes' }] },
          },
          { id: 'w', type: 'wait_for_reply', data: {} },
        ],
        [
          { id: 'e1', source: 't', target: 'b', sourceHandle: null },
          { id: 'e2', source: 'b', target: 'w', sourceHandle: null },
        ],
      ),
      'he',
    );
    expect(screen.getByTestId('inspector-buttons-legacy')).toHaveTextContent(
      heAutomationsMessages.inspector.buttonRules.legacy,
    );
    expect(screen.queryByTestId('inspector-button-timeout')).toBeNull();
  });
});

describe('★ the branch names', () => {
  it('a button branch is the button’s title; "other" is any other reply', () => {
    const b = node('b', 'send_buttons', { buttons: BUTTONS });
    const g: Graph = { nodes: [node('t', 'automation_trigger'), b], edges: [edge('t', 'b')] };
    const t = ((key: string) => (key === 'branches.reply' ? 'Any other reply' : key)) as never;
    expect(branchName(b, 'btn:yes', g, t, 'en')).toBe('Yes');
    expect(branchName(b, 'other', g, t, 'en')).toBe('Any other reply');
  });
});
