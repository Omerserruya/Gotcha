import { render as renderBare, screen } from '@testing-library/react';
import { createTranslator, NextIntlClientProvider } from 'next-intl';
import type { ReactElement, ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

import channels from '@/i18n/messages/he/channels.json';
import inbox from '@/i18n/messages/he/inbox.json';
import mobile from '@/i18n/messages/he/mobile.json';

vi.mock('next-intl/server', () => ({
  getTranslations: async (namespace: string) =>
    createTranslator({
      locale: 'he',
      messages: { mobile, inbox, channels },
      namespace: namespace as 'mobile',
    }),
  getFormatter: async () => ({ dateTime: () => '10:00', relativeTime: () => '', number: String }),
}));
vi.mock('@/i18n/navigation', () => ({
  Link: ({ href: _h, children, ...rest }: { href: unknown; children: ReactNode }) => (
    <a {...rest}>{children}</a>
  ),
}));

import { MobileConversationList } from './MobileConversationList';

/* Every row now mounts the swipe (a client component): it reads its words from the provider. */
const render = (ui: ReactElement) =>
  renderBare(ui, {
    wrapper: ({ children }) => (
      <NextIntlClientProvider locale="he" messages={{ inbox }}>
        {children}
      </NextIntlClientProvider>
    ),
  });

/** The tag under an unheld handoff, as the phone draws it (2026-11-15). */
const handoff = {
  id: 'c1',
  status: 'WAITING' as const,
  channel: 'WHATSAPP',
  handledBy: 'human' as const,
  assignedAgentId: null,
  assignedAiAgentId: null,
  isHandedOver: true,
  lastMessageAt: '2026-11-15T09:00:00Z',
  customerName: 'Dana',
  customerExternalId: '+972541234567',
  contactId: null,
  lastMessageBody: 'Hi',
  lastMessageType: 'text',
  lastMessageDirection: 'INBOUND' as const,
  departmentId: null,
  createdAt: '2026-11-15T08:00:00Z',
};

const show = async (soleHuman?: boolean) =>
  render(
    await MobileConversationList({
      // The row's other fields are the schema's defaults; only the tag is under test.
      rows: [handoff as never],
      now: new Date('2026-11-15T10:00:00Z'),
      meId: 'u1',
      colleagues: [],
      filtered: false,
      soleHuman,
    }),
  );

describe('★ one person: the tag says "waiting for you", not "in queue"', () => {
  it('★★ one person', async () => {
    await show(true);
    expect(screen.getByText(mobile.inbox.owner.waitingYou)).toBeInTheDocument();
    expect(screen.queryByText(mobile.inbox.owner.waiting)).toBeNull();
  });

  it('★ a team', async () => {
    await show();
    expect(screen.getByText(mobile.inbox.owner.waiting)).toBeInTheDocument();
    expect(screen.queryByText(mobile.inbox.owner.waitingYou)).toBeNull();
  });
});

describe('★★ which number on the phone row (Omer, 2026-11-16)', () => {
  const list = async (channelAccount: unknown) =>
    render(
      await MobileConversationList({
        rows: [{ ...handoff, channelAccount } as never],
        now: new Date('2026-11-15T10:00:00Z'),
        meId: 'u1',
        colleagues: [],
        filtered: false,
      }),
    );

  it('★★ two numbers: "וואטסאפ · מכירות", beside the owner tag', async () => {
    await list({ id: 'ch1', channel: 'WHATSAPP', displayName: 'מכירות', multipleOfChannel: true });
    expect(screen.getByTestId('mobile-account-c1')).toHaveTextContent(
      `${channels.name.WHATSAPP} · מכירות`,
    );
    expect(screen.getByText(mobile.inbox.owner.waiting)).toBeInTheDocument();
  });

  it('★ one number: no tag', async () => {
    await list({ id: 'ch9', channel: 'WHATSAPP', displayName: 'Only', multipleOfChannel: false });
    expect(screen.queryByTestId('mobile-account-c1')).toBeNull();
  });
});

describe('★★ night item 2: imported WhatsApp history is tagged on the phone too', () => {
  const list = async (origin: unknown) =>
    render(
      await MobileConversationList({
        rows: [{ ...handoff, status: 'CLOSED', origin } as never],
        now: new Date('2026-11-15T10:00:00Z'),
        meId: 'u1',
        colleagues: [],
        filtered: false,
      }),
    );

  it('★ "מיובאת" on an imported row', async () => {
    await list('HISTORICAL_IMPORT');
    expect(screen.getByTestId('mobile-imported-c1')).toHaveTextContent('מיובאת');
  });

  it('a live row: none', async () => {
    await list(null);
    expect(screen.queryByTestId('mobile-imported-c1')).toBeNull();
  });
});

describe('★★ no name: the number, never "Someone" (prod 2026-11-17)', () => {
  const list = async (over: Record<string, unknown>) =>
    render(
      await MobileConversationList({
        rows: [{ ...handoff, ...over } as never],
        now: new Date('2026-11-15T10:00:00Z'),
        meId: 'u1',
        colleagues: [],
        filtered: false,
      }),
    );

  it('★★ the handle, as a person reads it', async () => {
    await list({ customerName: null });
    expect(screen.getByTestId('customer-handle')).toHaveTextContent('054-123-4567');
    expect(screen.queryByText(inbox.queue.unnamed)).toBeNull();
  });

  it('★ neither: "Someone"', async () => {
    await list({ customerName: null, customerExternalId: null });
    expect(screen.getByText(inbox.queue.unnamed)).toBeInTheDocument();
  });
});

describe('★★ the phone row says what the last message was, in words (08.12)', () => {
  const preview = async (over: Record<string, unknown>) => {
    render(
      await MobileConversationList({
        rows: [{ ...handoff, ...over } as never],
        now: new Date('2026-11-15T10:00:00Z'),
        meId: 'u1',
        colleagues: [],
        filtered: false,
      }),
    );
    return document.querySelector('[data-kind]');
  };

  it('★★ deleted since (Backend f51556d75): "הודעה נמחקה", from the flag', async () => {
    const line = await preview({ lastMessageBody: null, lastMessageDeleted: true });
    expect(line?.textContent).toBe('הודעה נמחקה');
    expect(line).toHaveAttribute('data-kind', 'deleted');
  });

  it('★ a reaction row as the newest: "תגובה להודעה", never the bracket', async () => {
    const line = await preview({ lastMessageBody: '[reaction message]' });
    expect(line?.textContent).toBe('תגובה להודעה');
  });
});

describe('★★ not relevant on the phone row (INBOX_RELEVANCE, Omer 2026-11-17)', () => {
  const list = async (category: string, relevance: boolean) =>
    render(
      await MobileConversationList({
        rows: [{ ...handoff, relevance: { category } } as never],
        now: new Date('2026-11-15T10:00:00Z'),
        meId: 'u1',
        colleagues: [],
        filtered: false,
        relevance,
      }),
    );

  it('★★ the type, in Hebrew', async () => {
    await list('notice', true);
    expect(screen.getByTestId('mobile-relevance-c1')).toHaveTextContent('חשבונית או התראה');
  });

  it('★ our own team wears "צוות"', async () => {
    await list('internal', true);
    expect(screen.getByTestId('mobile-relevance-c1')).toHaveTextContent('צוות');
  });

  it('★ a reply to our own message wears nothing', async () => {
    await list('reply_to_outbound', true);
    expect(screen.queryByTestId('mobile-relevance-c1')).toBeNull();
  });

  it('★★ the flag off: no tag', async () => {
    await list('personal', false);
    expect(screen.queryByTestId('mobile-relevance-c1')).toBeNull();
  });
});
