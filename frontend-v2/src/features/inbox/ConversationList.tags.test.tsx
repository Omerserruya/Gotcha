import type { ReactNode } from 'react';

import { render as rtlRender, screen } from '@testing-library/react';
import { createFormatter, createTranslator, NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

import { conversationRowSchema, type ConversationRow } from '@/api/contracts/inbox';
import channels from '@/i18n/messages/en/channels.json';
import common from '@/i18n/messages/en/common.json';
import navigation from '@/i18n/messages/en/navigation.json';
import messages from '@/i18n/messages/en/inbox.json';

import { ConversationList } from './ConversationList';
import { inboxQuery } from './inbox-views';

vi.mock('@/i18n/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  Link: ({
    href,
    children,
    prefetch: _prefetch,
    ...rest
  }: {
    href: { pathname: string; query?: Record<string, string> };
    children: ReactNode;
    prefetch?: boolean | null;
  }) => (
    <a href={`${href.pathname}?${new URLSearchParams(href.query ?? {}).toString()}`} {...rest}>
      {children}
    </a>
  ),
}));
vi.mock('next-intl/server', () => ({
  getTranslations: async (namespace: 'inbox' | 'channels' | 'navigation') =>
    createTranslator({
      locale: 'en',
      messages: { inbox: messages, channels, navigation },
      namespace,
    }),
  getFormatter: async () => createFormatter({ locale: 'en', timeZone: 'Asia/Jerusalem' }),
}));

const NOW = new Date('2026-12-06T12:00:00.000Z');
const VIP = { id: 'g1', name: 'VIP', color: '#1a7f5a', count: 3, archived: false };
const SHIP = { id: 'g2', name: 'Shipping', color: '#c2410c', count: 1, archived: false };
const OLD = { id: 'g3', name: 'Old', color: '#555555', count: 0, archived: true };
const row = (over: Record<string, unknown> = {}): ConversationRow =>
  conversationRowSchema.parse({
    id: 'c1',
    status: 'OPEN',
    customerName: 'Dana',
    channel: 'WHATSAPP',
    lastMessageAt: '2026-12-06T11:46:00.000Z',
    ...over,
  });
const show = async (props: Record<string, unknown>) =>
  rtlRender(
    await ConversationList({
      rows: [row(props.row as Record<string, unknown> | undefined)],
      cap: 50,
      now: NOW,
      hasMore: false,
      ...props,
    }),
    {
      wrapper: ({ children }) => (
        <NextIntlClientProvider locale="en" messages={{ inbox: messages, common }}>
          {children}
        </NextIntlClientProvider>
      ),
    },
  );

describe('★★ tags in the web inbox (Backend feat/tags)', () => {
  it('inboxQuery carries one tag as tagIds, and none when there is none', () => {
    expect(inboxQuery({ view: 'all', channel: null, tag: 'g1' })).toMatchObject({ tagIds: 'g1' });
    expect(inboxQuery({ view: 'all', channel: null, tag: null })).not.toHaveProperty('tagIds');
  });

  it('no tags route (null): no chip row and no "+"', async () => {
    await show({ tags: null });
    expect(screen.queryByTestId('queue-tag-filters')).toBeNull();
    expect(screen.queryByTestId('queue-tag-add-open')).toBeNull();
  });

  it('no tags yet: the row is only the "+", which makes the first', async () => {
    await show({ tags: [] });
    const row = screen.getByTestId('queue-tag-filters');
    expect(row.querySelectorAll('a')).toHaveLength(0);
    expect(screen.getByTestId('queue-tag-add-open')).toBeInTheDocument();
  });

  it('★★ selection is the header\'s dots, never a "Select" button in the filters (Omer, 12-09)', async () => {
    await show({ tags: [VIP] });
    expect(screen.getByTestId('queue-more')).toBeInTheDocument();
    expect(screen.queryByTestId('queue-select')).toBeNull();
    expect(screen.getByTestId('queue-tag-filters').textContent).toBe(VIP.name);
  });

  it('the chip row offers live tags only; a chip filters, the one in force takes it off', async () => {
    await show({ tags: [VIP, SHIP, OLD], tag: 'g1', view: 'all' });
    expect(screen.queryByTestId('queue-tag-g3')).toBeNull();
    const on = screen.getByTestId('queue-tag-g1');
    expect(on).toHaveAttribute('aria-current', 'true');
    expect(on.getAttribute('href')).not.toContain('tagIds');
    expect(screen.getByTestId('queue-tag-g2').getAttribute('href')).toContain('tagIds=g2');
  });

  it('every row link keeps the tag in force', async () => {
    await show({ tags: [VIP], tag: 'g1', view: 'all' });
    const link = screen.getByTestId('filter-unread');
    expect(link.getAttribute('href')).toContain('tagIds=g1');
  });

  it('a row shows its first live tag and how many more; archived ones are not counted', async () => {
    await show({ tags: [VIP, SHIP], row: { tags: [OLD, VIP, SHIP] } });
    expect(screen.getByTestId('row-tag-c1')).toHaveTextContent('VIP');
    expect(screen.getByTestId('row-tag-more-c1')).toHaveTextContent('1 more');
  });

  it('a row with no live tag shows none', async () => {
    await show({ tags: [VIP], row: { tags: [OLD] } });
    expect(screen.queryByTestId('row-tag-c1')).toBeNull();
  });
});
