import { render, screen, within } from '@testing-library/react';
import { createTranslator, NextIntlClientProvider } from 'next-intl';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { channelSchema } from '@/api/contracts/channels';
import channels from '@/i18n/messages/en/channels.json';
import common from '@/i18n/messages/en/common.json';
import { PermissionsProvider } from '@/permissions/permissions-context';

/**
 * ★★ The hand-over picker is on the page, not only in its own test (Omer,
 * 30.11): on a connected account's row, and on the Website widget's one row,
 * for the widget's web chat account, which the widget's settings send owners
 * here for. Nothing here saves: the action is mocked and throws.
 */

vi.mock('./actions', () => ({ startChannelConnect: vi.fn() }));
vi.mock('./disconnect-actions', () => ({ disconnectChannel: vi.fn() }));
vi.mock('./handover-actions', () => ({
  setChannelHandover: vi.fn(async () => {
    throw new Error('a test must never change a channel for real');
  }),
}));
vi.mock('next-intl/server', () => ({
  getTranslations: async (namespace: 'channels') =>
    createTranslator({ locale: 'en', messages: { channels, common }, namespace }),
  getLocale: async () => 'en',
}));
vi.mock('@/i18n/navigation', () => ({
  Link: ({ children, ...rest }: { children: ReactNode; href: unknown }) => (
    <a {...rest} href="#">
      {children}
    </a>
  ),
  useRouter: () => ({ refresh: vi.fn() }),
}));
vi.mock('./ConnectableRow', () => ({ ConnectableRow: () => null }));

import { ChannelList } from './ChannelList';

const HANDOVER = {
  mode: 'inbox',
  message: null,
  whatsappAvailable: true,
  availableModes: ['inbox', 'message'],
};
const account = (id: string, channel: string, handover: unknown = HANDOVER) =>
  channelSchema.parse({ id, channel, connectionStatus: 'CONNECTED', displayName: id, handover });

async function list(rows: ReturnType<typeof account>[]) {
  const ui = await ChannelList({ channels: rows, voice: [], voiceOffered: false, windowDays: 30 });
  return render(
    <NextIntlClientProvider locale="en" messages={{ channels, common }}>
      <PermissionsProvider
        permissions={['channels:manage:read', 'channels:manage:update'] as never}
        tenantId="t1"
      >
        {ui}
      </PermissionsProvider>
    </NextIntlClientProvider>,
  );
}

describe('★★ the hand-over picker on the Channels page', () => {
  it('★ on a connected account’s row', async () => {
    await list([account('ig1', 'INSTAGRAM')]);
    expect(
      within(screen.getByTestId('channel-ig1')).getByTestId('channel-handover-ig1'),
    ).toBeInTheDocument();
  });

  it('★★ on the Website widget’s row, for its web chat account', async () => {
    await list([account('wc1', 'WEBCHAT')]);
    const row = screen.getByTestId('channel-widget');
    expect(within(row).getByTestId('channel-handover-wc1')).toBeInTheDocument();
    expect(within(row).getByTestId('channel-handover-inbox-wc1')).toBeChecked();
  });

  it('★ a Shopify live chat part is not the widget’s setting: no picker for it', async () => {
    await list([account('slc1', 'SHOPIFY_LIVE_CHAT'), account('wc1', 'WEBCHAT')]);
    const row = screen.getByTestId('channel-widget');
    expect(within(row).queryByTestId('channel-handover-slc1')).toBeNull();
    expect(within(row).getAllByRole('radiogroup')).toHaveLength(1);
  });

  it('★ nothing said by the server: no picker, on either row', async () => {
    await list([account('ig1', 'INSTAGRAM', null), account('wc1', 'WEBCHAT', null)]);
    expect(screen.queryByTestId('channel-handover-ig1')).toBeNull();
    expect(screen.queryByTestId('channel-handover-wc1')).toBeNull();
  });
});
