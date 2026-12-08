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
 * The trigger's channels as the business's connected accounts (Omer, 29.11),
 * in the trigger's side panel, behind the service's flag (Backend f501fb6b).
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

const ACCOUNTS = [
  { id: 'w1', channel: 'WHATSAPP', name: 'Sales line' },
  { id: 'w2', channel: 'WHATSAPP', name: 'Support line' },
  { id: 'i1', channel: 'INSTAGRAM', name: '@teva.shop' },
  { id: 'g1', channel: 'GMAIL', name: 'orders@teva.example' },
];

const automation = (
  type: string,
  config: Record<string, unknown> = {},
  over: Record<string, unknown> = {},
): Automation =>
  automationSchema.parse({
    id: 'a1',
    name: 'Mine',
    description: null,
    status: 'live',
    trigger: { type, config },
    nodes: [
      { id: 't', type: 'automation_trigger', data: {} },
      { id: 'x', type: 'add_tag', data: { tags: ['vip'] } },
    ],
    edges: [{ id: 'e', source: 't', target: 'x', sourceHandle: null }],
    stats: { runsThisWeek: 0, lastRunAt: null, lastRunStatus: null },
    updatedAt: '2026-11-29T09:00:00Z',
    ...over,
  });

const catalog = (channelAccounts?: boolean) =>
  catalogSchema.parse({
    data: {
      context: {
        channel: null,
        firstStep: false,
        hasCustomer: true,
        afterNodeType: null,
        ...(channelAccounts === undefined ? {} : { channelAccounts }),
      },
      groups: [],
      variables: [],
    },
  }).data;

const show = (
  a: Automation,
  opts: { flag?: boolean; accounts?: typeof ACCOUNTS | null; locale?: 'en' | 'he' } = {},
) => {
  const { flag = true, accounts = ACCOUNTS, locale = 'en' } = opts;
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
        automation={a}
        catalog={catalog(flag)}
        stats={{}}
        webhook={null}
        choices={{
          employees: [],
          teams: [],
          members: [],
          skills: [],
          numbers: accounts?.map(({ id, name }) => ({ id, name })) ?? null,
          accounts,
        }}
      />
    </NextIntlClientProvider>,
  );
  fireEvent.click(screen.getByTestId('node-t'));
};

const rows = () =>
  Array.from(screen.getByTestId('trigger-channels').querySelectorAll('button')).map((b) => ({
    text: b.textContent!.trim(),
    on: b.getAttribute('aria-pressed') === 'true',
  }));

const published = async () => {
  await act(async () => {
    fireEvent.click(screen.getByTestId('builder-publish'));
  });
  const body = actions.publishAutomation.mock.calls.at(-1)![1] as {
    trigger: { config: Record<string, unknown> };
  };
  return body.trigger.config;
};

beforeEach(() => {
  actions.publishAutomation.mockReset().mockResolvedValue({ ok: false, reason: 'failed' });
});

describe('★★ the list, when the service scopes by account', () => {
  it('★★ "any channel" first and pressed; each connected account by its own name and kind', () => {
    show(automation('conversation_started'));
    expect(rows()).toEqual([
      { text: 'Any channelIncluding channels connected later', on: true },
      { text: 'Sales lineWhatsApp', on: false },
      { text: 'Support lineWhatsApp', on: false },
      { text: '@teva.shopInstagram', on: false },
      { text: 'orders@teva.exampleGmail', on: false },
    ]);
    expect(screen.queryByTestId('inspector-channel-WHATSAPP')).toBeNull();
  });

  it('★★ picking accounts saves channelAccountIds and drops the type list', async () => {
    show(automation('conversation_started', { channels: ['EMAIL'] }));
    fireEvent.click(screen.getByTestId('trigger-channel-w1'));
    fireEvent.click(screen.getByTestId('trigger-channel-i1'));
    const config = await published();
    expect(config.channelAccountIds).toEqual(['w1', 'i1']);
    expect(config).not.toHaveProperty('channels');
  });

  it('★★ "any channel" clears: neither key is saved', async () => {
    show(automation('conversation_started', { channelAccountIds: ['w1'] }));
    expect(rows()[0]!.on).toBe(false);
    fireEvent.click(screen.getByTestId('trigger-channel-any'));
    const config = await published();
    expect(config).not.toHaveProperty('channelAccountIds');
    expect(config).not.toHaveProperty('channels');
  });

  it('★★ only accounts of the kinds the trigger takes (an ad: no Gmail)', () => {
    show(automation('message_from_ad'));
    expect(rows().map((r) => r.text)).not.toContain('orders@teva.exampleGmail');
    expect(rows().map((r) => r.text)).toContain('@teva.shopInstagram');
  });

  it('★★ an automation saved by type: those accounts chosen, the note says what changes', async () => {
    show(automation('conversation_started', { channels: ['WHATSAPP'] }));
    expect(
      rows()
        .filter((r) => r.on)
        .map((r) => r.text),
    ).toEqual(['Sales lineWhatsApp', 'Support lineWhatsApp']);
    expect(screen.getByTestId('trigger-channels')).toHaveTextContent(
      'Chosen by channel type (WhatsApp). After a change, a new WhatsApp account won’t be included automatically.',
    );
    fireEvent.click(screen.getByTestId('trigger-channel-w2'));
    const config = await published();
    expect(config.channelAccountIds).toEqual(['w1']);
    expect(config).not.toHaveProperty('channels');
  });

  it('★ a hand-over’s one number reads as chosen; its separate number picker is gone', async () => {
    show(automation('ai_handover', { channelAccountId: 'w2' }));
    expect(
      rows()
        .filter((r) => r.on)
        .map((r) => r.text),
    ).toEqual(['Support lineWhatsApp']);
    expect(screen.queryByTestId('inspector-handover-number')).toBeNull();
    fireEvent.click(screen.getByTestId('trigger-channel-w1'));
    const config = await published();
    expect(config.channelAccountIds).toEqual(['w2', 'w1']);
    expect(config).not.toHaveProperty('channelAccountId');
  });

  it('★ nothing connected: says so', () => {
    show(automation('conversation_started'), { accounts: [] });
    expect(screen.getByTestId('trigger-channels-none')).toHaveTextContent(
      'You haven’t connected any channels yet.',
    );
  });

  it('★ in Hebrew, in Omer’s words', () => {
    show(automation('conversation_started', { channels: ['WHATSAPP'] }), { locale: 'he' });
    const list = screen.getByTestId('trigger-channels');
    expect(list).toHaveTextContent('כל ערוץ');
    expect(list).toHaveTextContent('גם ערוץ שיחובר בהמשך');
    expect(list).toHaveTextContent(
      'נבחר לפי סוג הערוץ (וואטסאפ). אחרי שינוי, מספר וואטסאפ חדש לא ייכלל אוטומטית.',
    );
  });
});

describe('★★ today’s checkboxes, wherever the list could do harm', () => {
  it('★★ no flag (an older service): the channel-type checkboxes, unchanged', () => {
    show(automation('conversation_started'), { flag: false });
    expect(screen.queryByTestId('trigger-channels')).toBeNull();
    expect(screen.getByTestId('inspector-channel-WHATSAPP')).toBeInTheDocument();
  });

  it('★ the flag absent from the catalogue reads as off', () => {
    render(
      <NextIntlClientProvider
        locale="en"
        timeZone="Asia/Jerusalem"
        messages={{ automations: automationsMessages, common: commonMessages }}
      >
        <Builder
          automation={automation('conversation_started')}
          catalog={catalog(undefined)}
          stats={{}}
          webhook={null}
          choices={{ employees: [], teams: [], members: [], skills: [], accounts: ACCOUNTS }}
        />
      </NextIntlClientProvider>,
    );
    fireEvent.click(screen.getByTestId('node-t'));
    expect(screen.queryByTestId('trigger-channels')).toBeNull();
  });

  it('★ the accounts could not be read: the checkboxes', () => {
    show(automation('conversation_started'), { accounts: null });
    expect(screen.queryByTestId('trigger-channels')).toBeNull();
    expect(screen.getByTestId('inspector-channel-WHATSAPP')).toBeInTheDocument();
  });

  it('★ a comment trigger keeps its own page picker (Backend)', () => {
    show(automation('comment_received'));
    expect(screen.queryByTestId('trigger-channels')).toBeNull();
  });

  it('★★ the system’s website-chat route keeps its one type', () => {
    show(
      automation(
        'conversation_started',
        { channels: ['WEBCHAT'] },
        { name: 'Who answers the website chat' },
      ),
    );
    expect(screen.queryByTestId('trigger-channels')).toBeNull();
    expect(screen.getByTestId('inspector-channel-WEBCHAT')).toBeChecked();
  });

  it('★ the setup route too', () => {
    show(automation('conversation_started', {}, { origin: 'setup' }));
    expect(screen.queryByTestId('trigger-channels')).toBeNull();
  });
});

describe('★★ the channel types as tiles (Omer, 08.12)', () => {
  const tile = (ch: string) => screen.getByTestId(`inspector-channel-${ch}`);

  it('★★ each kind a tile with its plate and Hebrew name, a checkbox to a screen reader; none chosen says "any"', () => {
    show(automation('conversation_started'), { flag: false, locale: 'he' });
    const wa = tile('WHATSAPP');
    expect(wa.tagName).toBe('BUTTON');
    expect(wa).toHaveAttribute('role', 'checkbox');
    expect(wa).not.toBeChecked();
    expect(wa.textContent).toBe('וואטסאפ');
    expect(wa.querySelector('[data-channel-plate="lg"]')).not.toBeNull();
    expect(screen.getByRole('group', { name: 'ערוצים' })).toBeInTheDocument();
    expect(screen.getByText('לא נבחר: כל ערוץ')).toBeInTheDocument();
  });

  it('★★ pressing two saves `channels` as before, and "any" goes; pressing again un-chooses', async () => {
    show(automation('conversation_started'), { flag: false, locale: 'he' });
    fireEvent.click(tile('WHATSAPP'));
    fireEvent.click(tile('INSTAGRAM'));
    expect(tile('WHATSAPP')).toBeChecked();
    expect(tile('INSTAGRAM')).toBeChecked();
    expect(tile('EMAIL')).not.toBeChecked();
    expect(screen.queryByText('לא נבחר: כל ערוץ')).toBeNull();
    expect((await published()).channels).toEqual(['WHATSAPP', 'INSTAGRAM']);

    fireEvent.click(tile('WHATSAPP'));
    fireEvent.click(tile('INSTAGRAM'));
    expect(screen.getByText('לא נבחר: כל ערוץ')).toBeInTheDocument();
    expect((await published()).channels).toEqual([]);
  });

  it('★ a saved choice reads as chosen', () => {
    show(automation('conversation_started', { channels: ['EMAIL', 'SLACK'] }), { flag: false });
    expect(tile('EMAIL')).toBeChecked();
    expect(tile('SLACK')).toBeChecked();
    expect(tile('WHATSAPP')).not.toBeChecked();
  });
});
