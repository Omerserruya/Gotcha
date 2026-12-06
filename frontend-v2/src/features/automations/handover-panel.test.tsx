import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { automationSchema, catalogSchema, type Automation } from '@/api/contracts/automations';
import automationsMessages from '@/i18n/messages/en/automations.json';
import commonMessages from '@/i18n/messages/en/common.json';
import heAutomationsMessages from '@/i18n/messages/he/automations.json';
import heCommonMessages from '@/i18n/messages/he/common.json';

/**
 * The hand_to_ai step's "when the employee hands over to a person" (Omer,
 * 29.11), as a merchant uses it: the choices, the pickers that list only who
 * can take a hand-over, the first message, and what is published.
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

const NOW = new Date('2026-11-29T10:00:00Z');

const route = (data: Record<string, unknown>): Automation =>
  automationSchema.parse({
    id: 'r1',
    name: 'Who answers the website chat',
    description: null,
    status: 'live',
    trigger: { type: 'conversation_started', config: { channels: ['WEBCHAT'] } },
    nodes: [
      { id: 't', type: 'automation_trigger', data: {} },
      { id: 'ai', type: 'hand_to_ai', data: { aiAgentId: 'e1', ...data } },
    ],
    edges: [{ id: 'e', source: 't', target: 'ai', sourceHandle: null }],
    stats: { runsThisWeek: 0, lastRunAt: null, lastRunStatus: null },
    updatedAt: '2026-11-29T09:00:00Z',
  });

const catalog = catalogSchema.parse({
  data: {
    context: { channel: null, firstStep: false, hasCustomer: true, afterNodeType: null },
    groups: [],
    variables: [],
  },
}).data;

const choices = {
  employees: [{ id: 'e1', name: 'Sheri' }],
  teams: [
    { id: 'd1', name: 'Sales' },
    { id: 'd2', name: 'Closed desk' },
  ],
  members: [
    { id: 'u1', name: 'Dana' },
    { id: 'u2', name: 'Former Avi' },
  ],
  activeMembers: [{ id: 'u1', name: 'Dana' }],
  activeTeams: [{ id: 'd1', name: 'Sales' }],
  skills: [],
};

const show = (
  data: Record<string, unknown> = {},
  locale: 'en' | 'he' = 'en',
  hours: { configured: boolean; aiSilent: boolean } | null = { configured: true, aiSilent: false },
  extra: Record<string, unknown> = {},
) => {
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
      <Builder
        automation={route(data)}
        catalog={catalog}
        stats={{}}
        webhook={null}
        choices={{ ...choices, hours, ...extra }}
      />
    </NextIntlClientProvider>,
  );
  fireEvent.click(screen.getByTestId('node-ai'));
};

/** Publish, and the hand_to_ai step's data as it was sent. */
const published = async () => {
  await act(async () => {
    fireEvent.click(screen.getByTestId('builder-publish'));
  });
  const body = actions.publishAutomation.mock.calls.at(-1)![1] as {
    nodes: { id: string; data: Record<string, unknown> }[];
  };
  return body.nodes.find((n) => n.id === 'ai')!.data;
};

const options = (testid: string) =>
  Array.from((screen.getByTestId(testid) as HTMLSelectElement).options).map((o) => o.textContent);

beforeEach(() => {
  actions.publishAutomation.mockReset().mockResolvedValue({ ok: false, reason: 'failed' });
});

describe('★★ who gets the conversation', () => {
  it('★★ one place only: three choices, no "as in the general settings" (Omer, 29.11)', () => {
    show();
    expect(screen.queryByTestId('inspector-handover-who-inherit')).toBeNull();
    expect(screen.getByTestId('inspector-handover-who')).not.toHaveTextContent(
      'As in the general settings',
    );
    expect(within(screen.getByTestId('inspector-handover-who')).getAllByRole('radio')).toHaveLength(
      3,
    );
  });

  it('★★ a step saved before, with no section, shows the whole team', () => {
    show();
    expect(screen.getByTestId('inspector-handover-who-none')).toBeChecked();
  });

  it('★ a person and back to the team: the first message stays', async () => {
    show({
      handover: {
        assign: { kind: 'user', userId: 'u1' },
        firstMessage: { enabled: true, text: 'Hi' },
      },
    });
    fireEvent.click(screen.getByTestId('inspector-handover-who-none'));
    expect((await published()).handover).toEqual({
      assign: { kind: 'none' },
      firstMessage: { enabled: true, text: 'Hi' },
    });
  });

  it('★★ the whole team: the queue, said', async () => {
    show({ handover: { assign: { kind: 'user', userId: 'u1' } } });
    fireEvent.click(screen.getByTestId('inspector-handover-who-none'));
    expect(screen.getByTestId('inspector-handover-hint')).toHaveTextContent(
      'It goes into the queue, and everyone is notified.',
    );
    expect((await published()).handover).toEqual({ assign: { kind: 'none' } });
  });

  it('★★ a specific person: only active members are offered', async () => {
    show();
    fireEvent.click(screen.getByTestId('inspector-handover-who-user'));
    expect(options('inspector-handover-person')).toEqual(['Choose…', 'Dana']);
    fireEvent.change(screen.getByTestId('inspector-handover-person'), {
      target: { value: 'u1' },
    });
    expect((await published()).handover).toEqual({ assign: { kind: 'user', userId: 'u1' } });
  });

  it('★★ a department: only active departments are offered', async () => {
    show();
    fireEvent.click(screen.getByTestId('inspector-handover-who-department'));
    expect(options('inspector-handover-department')).toEqual(['Choose…', 'Sales']);
    expect(screen.getByTestId('inspector-handover-hint')).toHaveTextContent(
      'By the department’s own distribution.',
    );
    fireEvent.change(screen.getByTestId('inspector-handover-department'), {
      target: { value: 'd1' },
    });
    expect((await published()).handover).toEqual({
      assign: { kind: 'department', departmentId: 'd1' },
    });
  });

  it('★ a saved choice reads back', () => {
    show({ handover: { assign: { kind: 'user', userId: 'u1' } } });
    expect(screen.getByTestId('inspector-handover-who-user')).toBeChecked();
    expect(screen.getByTestId('inspector-handover-person')).toHaveValue('u1');
  });
});

describe('★★ the first message', () => {
  it('★★ ticked: the box, the name buttons and the preview, and it is published', async () => {
    show({ handover: { assign: { kind: 'user', userId: 'u1' } } });
    expect(screen.queryByTestId('inspector-handover-text')).toBeNull();
    fireEvent.click(screen.getByTestId('inspector-handover-message-on'));
    fireEvent.change(screen.getByTestId('inspector-handover-text'), {
      target: { value: 'Hi, I’m' },
    });
    fireEvent.click(screen.getByTestId('inspector-insert-agent'));
    expect(screen.getByTestId('inspector-handover-text')).toHaveValue('Hi, I’m {agent_name}');
    expect(screen.getByTestId('inspector-assignee-preview')).toHaveTextContent('Hi, I’m Dana');
    expect(screen.getByTestId('inspector-handover-only-person')).toHaveTextContent(
      'Sent only when the conversation lands on a specific person.',
    );
    // The send-message step's own line is not said here.
    expect(screen.queryByTestId('inspector-sent-as-hint')).toBeNull();
    expect(screen.getByTestId('inspector-handover-count')).toHaveTextContent('20/1,000');
    expect((await published()).handover).toEqual({
      assign: { kind: 'user', userId: 'u1' },
      firstMessage: { enabled: true, text: 'Hi, I’m {agent_name}' },
    });
  });

  it('★★ unticked after it was on: "send nothing here", the text kept (Omer, 29.11)', async () => {
    show({ handover: { firstMessage: { enabled: true, text: 'Hello' } } });
    fireEvent.click(screen.getByTestId('inspector-handover-message-on'));
    expect(screen.queryByTestId('inspector-handover-text')).toBeNull();
    expect((await published()).handover).toEqual({
      firstMessage: { enabled: false, text: 'Hello' },
    });
  });

  it('★ with the whole team, it says nobody is named to send it', () => {
    show({ handover: { assign: { kind: 'none' }, firstMessage: { enabled: true, text: 'Hi' } } });
    expect(screen.getByTestId('inspector-handover-only-person')).toHaveTextContent(
      'With “The whole team” there is no one to send it as, so it isn’t sent.',
    );
  });

  it('★ on and empty: says so', () => {
    show({ handover: { firstMessage: { enabled: true, text: '' } } });
    expect(screen.getByTestId('inspector-handover-problem')).toHaveTextContent(
      'Write the message, or turn the first message off.',
    );
  });

  it('★ the box stops at the limit', () => {
    show({ handover: { firstMessage: { enabled: true, text: 'x' } } });
    expect(screen.getByTestId('inspector-handover-text')).toHaveAttribute('maxLength', '1000');
  });
});

describe('★★ a save refused for the hand-over says why, at the step', () => {
  it.each([
    ['inactive_user', 'The person chosen is no longer active on the team. Choose someone else.'],
    [
      'inactive_department',
      'The department chosen is inactive or was deleted. Choose another one.',
    ],
    ['unreadable', 'We couldn’t read this setting. Choose again who gets the conversation.'],
  ])('%s', async (reason, sentence) => {
    actions.publishAutomation.mockResolvedValue({
      ok: false,
      reason: 'invalid',
      errors: [
        { severity: 'error', code: 'handover_invalid', nodeId: 'ai', message: 'English', reason },
      ],
    });
    show();
    fireEvent.click(screen.getByTestId('inspector-handover-who-user'));
    await published();
    expect(screen.getByTestId('builder-outcome')).toHaveTextContent(sentence);
    expect(screen.getByTestId('builder-outcome')).not.toHaveTextContent('English');
  });

  it('★ too long, with the limit', async () => {
    actions.publishAutomation.mockResolvedValue({
      ok: false,
      reason: 'invalid',
      errors: [{ severity: 'error', code: 'text_too_long', nodeId: 'ai', message: 'English' }],
    });
    show();
    fireEvent.click(screen.getByTestId('inspector-handover-who-user'));
    await published();
    expect(screen.getByTestId('builder-outcome')).toHaveTextContent(
      'The message is too long: up to 1,000 characters.',
    );
  });
});

describe('★ in Hebrew', () => {
  it('the section in Omer’s words, and the assign step’s department', () => {
    show({}, 'he');
    expect(screen.getByTestId('inspector-handover')).toHaveTextContent('כשהעובד מעביר לנציג אנושי');
    expect(screen.getByTestId('inspector-handover-who')).toHaveTextContent('מי מקבל את השיחה');
    expect(screen.getByTestId('inspector-handover-who')).toHaveTextContent('כל הצוות');
    expect(screen.getByTestId('inspector-handover-who')).toHaveTextContent('מחלקה');
    fireEvent.click(screen.getByTestId('inspector-handover-message-on'));
    fireEvent.click(screen.getByTestId('inspector-insert-agent'));
    expect(screen.getByTestId('inspector-handover-text')).toHaveValue('{שם הנציג}');
  });
});

describe('★★ outside business hours (Omer, 29.11)', () => {
  it('★★ "hand over" by default; "the bot keeps handling it" is written when picked', async () => {
    show();
    expect(screen.getByTestId('inspector-handover-outside-handover')).toBeChecked();
    fireEvent.click(screen.getByTestId('inspector-handover-outside-defer'));
    expect((await published()).handover).toEqual({ outsideHours: 'defer' });
  });

  it('★ the hint links to the workspace’s business hours', () => {
    show();
    expect(screen.getByTestId('inspector-handover-outside-hint')).toHaveTextContent(
      'Business hours are set in your workspace settings.',
    );
    expect(screen.getByTestId('inspector-handover-hours-link')).toHaveAttribute(
      'href',
      '/settings/workspace',
    );
    expect(screen.queryByTestId('inspector-handover-outside-note')).toBeNull();
  });

  it('★★ no hours set: says it has no effect until they are', () => {
    show({}, 'en', { configured: false, aiSilent: false });
    expect(screen.getByTestId('inspector-handover-outside-note')).toHaveTextContent(
      'No business hours are set yet, so this has no effect until they are.',
    );
  });

  it('★★ the AI silent when closed: says it has no effect (Backend)', () => {
    show({}, 'en', { configured: true, aiSilent: true });
    expect(screen.getByTestId('inspector-handover-outside-note')).toHaveTextContent(
      'GOTCHA doesn’t answer outside business hours, so this has no effect.',
    );
  });

  it('★ hours unread: the hint alone, no claim either way', () => {
    show({}, 'en', null);
    expect(screen.queryByTestId('inspector-handover-outside-note')).toBeNull();
    expect(screen.getByTestId('inspector-handover-outside-hint')).toBeInTheDocument();
  });

  it('★ in Hebrew, in Omer’s words', () => {
    show({}, 'he', { configured: false, aiSilent: false });
    const group = screen.getByTestId('inspector-handover-outside');
    expect(group).toHaveTextContent('מחוץ לשעות הפעילות');
    expect(group).toHaveTextContent('להעביר ולהגיד ללקוח מתי יחזרו אליו');
    expect(group).toHaveTextContent('הבוט ממשיך לטפל, וההתראה לצוות נשלחת בפתיחה');
    expect(screen.getByTestId('inspector-handover-outside-hint')).toHaveTextContent(
      'שעות הפעילות נקבעות בהגדרות של סביבת העבודה.',
    );
    expect(screen.getByTestId('inspector-handover-outside-note')).toHaveTextContent(
      'עדיין לא הוגדרו שעות פעילות, ולכן ההגדרה הזו לא משפיעה עד שיוגדרו.',
    );
  });
});

describe('★★ the hand-over message (Omer, 29.11)', () => {
  it('empty by default, saying the usual line is sent', () => {
    show();
    expect(screen.getByTestId('inspector-handover-line')).toHaveValue('');
    expect(screen.getByTestId('inspector-handover-line-hint')).toHaveTextContent(
      'Empty: GOTCHA writes its usual line',
    );
  });

  it('★★ typed: written to the step; outside hours, the fixed line follows it', async () => {
    show();
    fireEvent.change(screen.getByTestId('inspector-handover-line'), {
      target: { value: 'Dana from our team will take it from here.' },
    });
    expect((await published()).handover).toEqual({
      handoverMessage: 'Dana from our team will take it from here.',
    });
    expect(screen.getByTestId('inspector-handover-line-hint')).toHaveTextContent(
      'Outside business hours, the line saying when they’ll hear back follows it.',
    );
  });

  it('★ emptied: the key goes', async () => {
    show({ handover: { assign: { kind: 'none' }, handoverMessage: 'Hi' } });
    fireEvent.change(screen.getByTestId('inspector-handover-line'), { target: { value: '' } });
    expect((await published()).handover).toEqual({ assign: { kind: 'none' } });
  });
});

describe('★★ a handled account: who its hand-overs go to (Omer, 29.11; Backend item 7)', () => {
  const accounts = [
    {
      id: 'w1',
      channel: 'WEBCHAT',
      name: 'Site chat',
      handler: { kind: 'user', userId: 'u1', name: 'Dana' },
    },
    { id: 'w2', channel: 'WEBCHAT', name: 'Second site', handler: { kind: 'team' } },
    {
      id: 'wa1',
      channel: 'WHATSAPP',
      name: '+972 50-123-4567',
      handler: { kind: 'user', userId: 'u1', name: 'Dana' },
    },
  ];

  it('★ the trigger’s accounts one person handles, each said; the team’s and other channels’ are not', () => {
    show({}, 'en', { configured: true, aiSilent: false }, { accounts });
    expect(screen.getByTestId('inspector-handover-handled-w1')).toHaveTextContent(
      'Hand-overs from Site chat go to Dana.',
    );
    expect(screen.queryByTestId('inspector-handover-handled-w2')).toBeNull();
    expect(screen.queryByTestId('inspector-handover-handled-wa1')).toBeNull();
  });

  it('in Hebrew', () => {
    show({}, 'he', { configured: true, aiSilent: false }, { accounts });
    expect(screen.getByTestId('inspector-handover-handled-w1')).toHaveTextContent(
      'העברות מ\u2011Site chat מגיעות ל\u2011Dana.',
    );
  });

  it('accounts unread: nothing said', () => {
    show();
    expect(screen.queryByTestId(/inspector-handover-handled-/)).toBeNull();
  });
});
