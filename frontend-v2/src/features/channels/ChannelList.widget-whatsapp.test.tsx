import { render, screen, within } from '@testing-library/react';
import { createTranslator, NextIntlClientProvider } from 'next-intl';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { channelSchema } from '@/api/contracts/channels';
import channels from '@/i18n/messages/en/channels.json';
import common from '@/i18n/messages/en/common.json';
import { PermissionsProvider } from '@/permissions/permissions-context';

/**
 * ★ The website widget's "Continue on WhatsApp" on Channels' Website row
 * (Omer, 09.12): read-only, from the widget's own ux.whatsapp (Backend
 * cffcb22d3), a link to the widget screen where it is set. Nothing saves here.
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
  Link: ({ children, href, ...rest }: { children: ReactNode; href: string }) => (
    <a {...rest} href={href}>
      {children}
    </a>
  ),
  useRouter: () => ({ refresh: vi.fn() }),
}));
vi.mock('./ConnectableRow', () => ({ ConnectableRow: () => null }));

import { ChannelList } from './ChannelList';

const web = (webchatWhatsapp?: unknown) =>
  channelSchema.parse({
    id: 'wc1',
    channel: 'WEBCHAT',
    connectionStatus: 'CONNECTED',
    displayName: 'Site chat',
    ...(webchatWhatsapp === undefined ? {} : { webchatWhatsapp }),
  });
const wa = channelSchema.parse({
  id: 'wa1',
  channel: 'WHATSAPP',
  connectionStatus: 'CONNECTED',
  displayName: 'Lumière',
});

async function list(rows: ReturnType<typeof channelSchema.parse>[]) {
  const ui = await ChannelList({ channels: rows, voice: [], voiceOffered: false, windowDays: 30 });
  return render(
    <NextIntlClientProvider locale="en" messages={{ channels, common }}>
      <PermissionsProvider permissions={['channels:manage:read'] as never} tenantId="t1">
        {ui}
      </PermissionsProvider>
    </NextIntlClientProvider>,
  );
}
const line = () =>
  within(screen.getByTestId('channel-widget')).getByTestId('channel-widget-whatsapp');

describe('★ "Continue on WhatsApp" on the Website row', () => {
  it("on, with a number of this workspace: named, a link to the widget screen's Behaviour tab", async () => {
    await list([web({ enabled: true, channelAccountId: 'wa1' }), wa]);
    expect(line()).toHaveTextContent('Continue on WhatsApp: Lumière');
    expect(line()).toHaveAttribute('href', '/settings/channels/website?tab=behaviour');
  });

  it('on, with no number (or one not listed): "on", never an id', async () => {
    await list([web({ enabled: true, channelAccountId: null }), wa]);
    expect(line()).toHaveTextContent(/^Continue on WhatsApp: on$/);
  });

  it('a number id that is not a WhatsApp account here is not named', async () => {
    await list([web({ enabled: true, channelAccountId: 'wc1' }), wa]);
    expect(line()).toHaveTextContent(/^Continue on WhatsApp: on$/);
  });

  it('off: "off", even with a number kept', async () => {
    await list([web({ enabled: false, channelAccountId: 'wa1' }), wa]);
    expect(line()).toHaveTextContent(/^Continue on WhatsApp: off$/);
  });

  it.each([
    ['absent (an older backend)', undefined],
    ['unreadable', { enabled: 'yes' }],
  ])('%s: nothing drawn', async (_name, value) => {
    await list([web(value), wa]);
    expect(
      within(screen.getByTestId('channel-widget')).queryByTestId('channel-widget-whatsapp'),
    ).toBeNull();
  });
});
