import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { automationSchema, catalogSchema, type Automation } from '@/api/contracts/automations';
import automationsMessages from '@/i18n/messages/en/automations.json';
import commonMessages from '@/i18n/messages/en/common.json';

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
  decideJudge: vi.fn(),
}));
vi.mock('./automation-actions', () => actions);

import { Builder } from './Builder';

/** A comment flow: the trigger, then (optionally) a judge, then the reply. */
const automation = (reply: Record<string, unknown>, judge = false): Automation =>
  automationSchema.parse({
    id: 'r1',
    name: 'Comments',
    description: null,
    status: 'live',
    trigger: { type: 'comment_received', config: { channels: ['INSTAGRAM'] } },
    nodes: [
      { id: 't', type: 'automation_trigger', data: {} },
      ...(judge ? [{ id: 'j', type: 'ai_comment_judge', data: {} }] : []),
      { id: 'reply', type: 'send_comment_reply', data: reply },
    ],
    edges: judge
      ? [
          { id: 'e0', source: 't', target: 'j', sourceHandle: null },
          { id: 'e1', source: 'j', target: 'reply', sourceHandle: 'public_dm' },
        ]
      : [{ id: 'e0', source: 't', target: 'reply', sourceHandle: null }],
    stats: { runsThisWeek: 0, lastRunAt: null, lastRunStatus: null },
    updatedAt: '2026-12-14T09:00:00Z',
  });

const catalog = catalogSchema.parse({
  data: {
    context: { channel: null, firstStep: false, hasCustomer: true, afterNodeType: null },
    groups: [],
    variables: ['comment.text'],
  },
}).data;

const choices = {
  employees: [{ id: 'e1', name: 'Noa' }],
  teams: [],
  members: [],
  activeMembers: [],
  activeTeams: [],
  skills: [],
  hours: { configured: true, aiSilent: false },
};

const open = (reply: Record<string, unknown>, judge = false) => {
  render(
    <NextIntlClientProvider
      locale="en"
      timeZone="Asia/Jerusalem"
      messages={{ automations: automationsMessages, common: commonMessages }}
    >
      <Builder
        automation={automation(reply, judge)}
        catalog={catalog}
        stats={{}}
        webhook={null}
        choices={choices}
      />
    </NextIntlClientProvider>,
  );
  fireEvent.click(screen.getByTestId('node-reply'));
  return within(screen.getByTestId('inspector'));
};

const published = async () => {
  await act(async () => {
    fireEvent.click(screen.getByTestId('builder-publish'));
  });
  const body = actions.publishAutomation.mock.calls.at(-1)![1] as {
    nodes: { id: string; data: Record<string, unknown> }[];
  };
  return body.nodes.find((n) => n.id === 'reply')!.data;
};

beforeEach(() => {
  actions.publishAutomation.mockReset();
  actions.publishAutomation.mockResolvedValue({ ok: false, reason: 'failed' });
});

describe('★★ "Reply to the comment": public, DM or both (Instagram-Team 14.12)', () => {
  it('★★ an older reply (no replyIn) reads as public: the public text alone', () => {
    const inspector = open({ mode: 'text', text: 'Thanks' });
    expect(inspector.getByTestId('inspector-reply-in-public')).toBeChecked();
    expect(inspector.getByTestId('inspector-reply-text')).toHaveValue('Thanks');
    expect(inspector.queryByTestId('inspector-reply-dm')).toBeNull();
  });

  it('★★ both: the public text and the DM, each sent as written', async () => {
    const inspector = open({ mode: 'text', text: 'Thanks' });
    fireEvent.click(inspector.getByTestId('inspector-reply-in-both'));
    fireEvent.change(inspector.getByTestId('inspector-reply-dm'), { target: { value: 'Details' } });
    expect(await published()).toMatchObject({ replyIn: 'both', text: 'Thanks', dmText: 'Details' });
  });

  it('★ DM only: no public text to write', () => {
    const inspector = open({ mode: 'text', replyIn: 'dm', dmText: 'Hi' });
    expect(inspector.queryByTestId('inspector-reply-text')).toBeNull();
    expect(inspector.getByTestId('inspector-reply-dm')).toHaveValue('Hi');
  });

  it('★★ after a judge: its two texts are offered, and go in as their tokens', () => {
    const inspector = open({ mode: 'text', replyIn: 'both' }, true);
    const dm = inspector.getByTestId('inspector-reply-dm');
    const field = dm.closest('label') ?? dm.parentElement!;
    fireEvent.click(
      within(field as HTMLElement).getByRole('button', { name: 'The proposed private message' }),
    );
    expect(inspector.getByTestId('inspector-reply-dm')).toHaveValue('{{judge.dmText}}');
  });

  it('★ no judge in the flow: its texts are not offered', () => {
    const inspector = open({ mode: 'text' });
    expect(inspector.queryByRole('button', { name: 'The proposed public reply' })).toBeNull();
  });

  it('★ written by AI: the employee, instructions bounded as the route bounds them, and a fallback', () => {
    const inspector = open({ mode: 'ai', agentId: 'e1' });
    expect(inspector.getByTestId('inspector-reply-instructions')).toHaveAttribute(
      'maxLength',
      '1000',
    );
    expect(inspector.getByTestId('inspector-reply-fallback')).toBeInTheDocument();
    expect(inspector.queryByTestId('inspector-reply-text')).toBeNull();
  });
});

describe('★★ the public reply in several wordings (Omer, 15.12)', () => {
  it('★★ one wording: the field as before, and "+ Add a variant"; no hint yet', () => {
    const inspector = open({ mode: 'text', text: 'Thanks' });
    expect(inspector.getByTestId('inspector-reply-text')).toHaveValue('Thanks');
    expect(inspector.getByTestId('inspector-variant-add')).toHaveTextContent('+ Add a variant');
    expect(inspector.queryByTestId('inspector-variants-hint')).toBeNull();
    expect(inspector.getByTestId('inspector-reply-text')).toHaveAttribute('maxlength', '2200');
  });

  it('★★ added and written: saved as textVariants beside text; the hint says it is picked at random', async () => {
    const inspector = open({ mode: 'text', text: 'Thanks' });
    fireEvent.click(inspector.getByTestId('inspector-variant-add'));
    fireEvent.change(inspector.getByTestId('inspector-variant-text-2'), {
      target: { value: 'Thank you!' },
    });
    fireEvent.click(inspector.getByTestId('inspector-variant-add'));
    fireEvent.change(inspector.getByTestId('inspector-variant-text-3'), {
      target: { value: 'Sent you a DM' },
    });
    expect(inspector.getByTestId('inspector-variants-hint')).toHaveTextContent(
      'Each comment gets one of them, picked at random.',
    );
    expect(inspector.getByText('Variant 1')).toBeInTheDocument();
    expect(inspector.getByTestId('inspector-variant-text-3')).toHaveAttribute('maxlength', '2200');
    expect(await published()).toMatchObject({
      text: 'Thanks',
      textVariants: ['Thank you!', 'Sent you a DM'],
    });
  });

  it('★★ an empty wording is dropped on save, and with none left there is no textVariants', async () => {
    const inspector = open({ mode: 'text', text: 'Thanks', textVariants: ['Hi'] });
    expect(inspector.getByTestId('inspector-variant-text-2')).toHaveValue('Hi');
    fireEvent.click(inspector.getByTestId('inspector-variant-add'));
    expect((await published()).textVariants).toEqual(['Hi']);
    fireEvent.click(inspector.getByTestId('inspector-variant-remove-2'));
    const data = await published();
    expect(data).not.toHaveProperty('textVariants');
    expect(data.text).toBe('Thanks');
  });

  it('★ at most ten others: the eleventh cannot be added', () => {
    const inspector = open({
      mode: 'text',
      text: 'a',
      textVariants: Array.from({ length: 10 }, (_, i) => `v${i}`),
    });
    expect(inspector.getByTestId('inspector-variant-add')).toBeDisabled();
  });

  it('★ the DM stays one text: no variants when only the DM is sent', () => {
    const inspector = open({ mode: 'text', replyIn: 'dm', dmText: 'Hi', textVariants: ['x'] });
    expect(inspector.queryByTestId('inspector-reply-variants')).toBeNull();
    expect(inspector.queryByTestId('inspector-variant-add')).toBeNull();
  });
});

