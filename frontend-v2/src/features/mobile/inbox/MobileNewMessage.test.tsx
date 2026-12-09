import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { personHitSchema, reachSchema } from '@/api/contracts/outbound';
import { setSelecting } from '@/features/inbox/queue-selection';
import channelsEn from '@/i18n/messages/en/channels.json';
import commonEn from '@/i18n/messages/en/common.json';
import inboxEn from '@/i18n/messages/en/inbox.json';

/**
 * New message on the phone (night item 1a): the website's sheet from the /m bar, and a send
 * opens the conversation in /m, not the desktop inbox. Every action is mocked: nothing sends.
 */
const { actions, router } = vi.hoisted(() => ({
  actions: {
    searchCustomers: vi.fn(),
    readReach: vi.fn(),
    reachForAddress: vi.fn(),
    startConversation: vi.fn(),
    readEmailTemplateOn: vi.fn(),
  },
  router: { push: vi.fn() },
}));
vi.mock('@/features/inbox/outbound-actions', () => actions);
vi.mock('@/i18n/navigation', () => ({ useRouter: () => router, Link: () => null }));

import { MobileNewMessage } from './MobileNewMessage';

const show = () =>
  render(
    <NextIntlClientProvider
      locale="en"
      timeZone="Asia/Jerusalem"
      messages={{ inbox: inboxEn, channels: channelsEn, common: commonEn }}
    >
      <MobileNewMessage />
    </NextIntlClientProvider>,
  );

beforeEach(() => {
  actions.searchCustomers.mockReset();
  actions.readReach.mockReset();
  actions.startConversation.mockReset();
  actions.readEmailTemplateOn.mockReset();
  actions.readEmailTemplateOn.mockResolvedValue(null);
  router.push.mockReset();
});
afterEach(() => {
  act(() => setSelecting(false));
});

describe('★★ New message from the /m bar', () => {
  it('★★ opens the sheet; a send opens the conversation in /m', async () => {
    actions.searchCustomers.mockResolvedValue({
      ok: true,
      more: false,
      people: [
        personHitSchema.parse({
          id: 'p1',
          displayName: 'Dana',
          phone: null,
          email: null,
          avatarUrl: null,
          channels: [{ contactId: 'c-wa', channel: 'WHATSAPP', address: '972521234567' }],
        }),
      ],
    });
    actions.readReach.mockResolvedValue({
      ok: true,
      options: reachSchema.parse([
        {
          contactId: 'c-wa',
          channel: 'WHATSAPP',
          address: '972521234567',
          channelAccountId: 'acc-a',
          accountName: 'Line A',
          mode: 'free',
          refusal: null,
        },
        {
          contactId: 'c-wa',
          channel: 'WHATSAPP',
          address: '972521234567',
          channelAccountId: 'acc-b',
          accountName: 'Line B',
          mode: 'free',
          refusal: null,
        },
      ]),
    });
    actions.startConversation.mockResolvedValue({ ok: true, conversationId: 'conv 9' });
    show();
    expect(screen.queryByTestId('new-message-sheet')).toBeNull();
    await userEvent.click(screen.getByTestId('mobile-new-message'));
    await userEvent.type(screen.getByTestId('new-message-search'), 'dana');
    await userEvent.click(await screen.findByTestId('new-message-person-p1'));
    // Two lines can send: the picker, with nothing chosen for them.
    await userEvent.click(await screen.findByTestId('new-message-option-c-wa-acc-b'));
    await userEvent.type(screen.getByTestId('new-message-body'), 'hi');
    await userEvent.click(screen.getByTestId('new-message-send'));
    expect(actions.startConversation).toHaveBeenCalledWith(
      expect.objectContaining({ channelAccountId: 'acc-b', kind: 'text', body: 'hi' }),
    );
    expect(router.push).toHaveBeenCalledWith('/m/inbox/conv%209');
  });

  it("★ the phone app's own sheet, with the description under its title (Supervisor 09.12)", async () => {
    show();
    await userEvent.click(screen.getByTestId('mobile-new-message'));
    const sheet = await screen.findByTestId('new-message-sheet');
    expect(sheet).toHaveAttribute('data-variant', 'phone');
    expect(sheet).toHaveTextContent(inboxEn.newMessage.description);
  });

  it('★★ a visible way out at the first step, before anyone is chosen (Mobile, dev 10.12)', async () => {
    show();
    await userEvent.click(screen.getByTestId('mobile-new-message'));
    await screen.findByTestId('new-message-search');
    const close = screen.getByTestId('new-message-close');
    expect(close).toHaveAccessibleName('Close');
    await userEvent.click(close);
    expect(screen.queryByTestId('new-message-sheet')).toBeNull();
  });

  it("★ hidden while choosing chats: the bar is the selection's", () => {
    show();
    act(() => setSelecting(true));
    expect(screen.queryByTestId('mobile-new-message')).toBeNull();
    act(() => setSelecting(false));
    expect(screen.getByTestId('mobile-new-message')).toBeInTheDocument();
  });
});
