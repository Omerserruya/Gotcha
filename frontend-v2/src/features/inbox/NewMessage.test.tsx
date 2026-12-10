import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { personHitSchema, reachSchema } from '@/api/contracts/outbound';
import channelsEn from '@/i18n/messages/en/channels.json';
import inboxEn from '@/i18n/messages/en/inbox.json';

/**
 * "New message" in the inbox. ⚠⚠ Mocked: nothing is searched, read or SENT on any workspace.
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
vi.mock('./outbound-actions', () => actions);
vi.mock('@/i18n/navigation', () => ({
  useRouter: () => router,
  Link: ({ href, children, ...rest }: { href: unknown; children: ReactNode }) => (
    <a href={JSON.stringify(href)} {...rest}>
      {children}
    </a>
  ),
}));

import { defaultOption, NewMessage } from './NewMessage';

const dana = personHitSchema.parse({
  id: 'p1',
  displayName: 'Dana Levi',
  phone: '+972521234567',
  email: 'dana@example.test',
  avatarUrl: null,
  channels: [
    { contactId: 'c-wa', channel: 'WHATSAPP', address: '972521234567' },
    { contactId: 'c-ig', channel: 'INSTAGRAM', address: 'dana.levi' },
  ],
});

const template = (over: Record<string, unknown> = {}) => ({
  id: 't1',
  name: 'order_update',
  language: 'en',
  category: 'UTILITY',
  body: 'Hi {{1}}, your order {{2}} is ready.',
  placeholders: [
    { key: '1', sample: 'Dana' },
    { key: '2', sample: 'A-17' },
  ],
  ...over,
});

const option = (over: Record<string, unknown> = {}) => ({
  contactId: 'c-wa',
  channel: 'WHATSAPP',
  address: '972521234567',
  channelAccountId: 'acc-wa',
  accountName: 'Store line',
  mode: 'free',
  window: { channel: 'WHATSAPP', open: true, closesAt: '2026-12-06T18:30:00Z', mode: 'free' },
  refusal: null,
  templates: [template()],
  ...over,
});

const reach = (...options: Record<string, unknown>[]) => ({
  ok: true,
  options: reachSchema.parse(options),
});

const show = () =>
  render(
    <NextIntlClientProvider
      locale="en"
      timeZone="Asia/Jerusalem"
      messages={{ inbox: inboxEn, channels: channelsEn }}
    >
      <NewMessage />
    </NextIntlClientProvider>,
  );

beforeEach(() => {
  actions.searchCustomers.mockReset();
  actions.readReach.mockReset();
  actions.reachForAddress.mockReset();
  actions.startConversation.mockReset();
  router.push.mockReset();
  actions.readEmailTemplateOn.mockReset();
  actions.readEmailTemplateOn.mockResolvedValue(null);
});

/** Open the sheet, find Dana, choose her. */
const toDana = async () => {
  actions.searchCustomers.mockResolvedValue({ ok: true, people: [dana], more: false });
  show();
  await userEvent.click(screen.getByTestId('new-message'));
  await userEvent.type(screen.getByTestId('new-message-search'), 'dana');
  await userEvent.click(await screen.findByTestId('new-message-person-p1'));
};

describe('★★ finding the customer', () => {
  it('★ the website opens the centred dialog, never the phone sheet', async () => {
    show();
    await userEvent.click(screen.getByTestId('new-message'));
    expect(await screen.findByTestId('new-message-sheet')).not.toHaveAttribute('data-variant');
  });

  it('★ nothing is asked under two characters; then only the words that rested', async () => {
    actions.searchCustomers.mockResolvedValue({ ok: true, people: [dana], more: true });
    show();
    await userEvent.click(screen.getByTestId('new-message'));
    expect(screen.getByRole('dialog')).toHaveAccessibleName('New message');
    await userEvent.type(screen.getByTestId('new-message-search'), 'd');
    await act(() => new Promise((r) => setTimeout(r, 400)));
    expect(actions.searchCustomers).not.toHaveBeenCalled();
    await userEvent.type(screen.getByTestId('new-message-search'), 'ana');
    expect(await screen.findByTestId('new-message-person-p1')).toHaveTextContent('Dana Levi');
    expect(actions.searchCustomers).toHaveBeenCalledTimes(1);
    expect(actions.searchCustomers).toHaveBeenCalledWith('dana');
    expect(screen.getByTestId('new-message-more')).toBeInTheDocument();
  });

  it('★ an answer to older words is never shown as the answer to these', async () => {
    actions.searchCustomers
      .mockResolvedValueOnce({ ok: true, people: [dana], more: false })
      .mockImplementationOnce(() => new Promise(() => {}));
    show();
    await userEvent.click(screen.getByTestId('new-message'));
    await userEvent.type(screen.getByTestId('new-message-search'), 'da');
    expect(await screen.findByTestId('new-message-person-p1')).toBeInTheDocument();
    // Typed on: until these words have their own answer, Dana is not it.
    await userEvent.type(screen.getByTestId('new-message-search'), 'x');
    expect(screen.queryByTestId('new-message-person-p1')).toBeNull();
    expect(screen.getByTestId('new-message-searching')).toBeInTheDocument();
  });

  it('a failed search is said', async () => {
    actions.searchCustomers.mockResolvedValue({ ok: false });
    show();
    await userEvent.click(screen.getByTestId('new-message'));
    await userEvent.type(screen.getByTestId('new-message-search'), 'dana');
    expect(await screen.findByTestId('new-message-search-failed')).toHaveTextContent(
      'The search failed',
    );
  });
});

describe('★★ where they can be written to, as the server says', () => {
  it('★★ reads the person’s first contact; refused and closed options cannot be chosen', async () => {
    actions.readReach.mockResolvedValue(
      reach(
        option(),
        option({
          contactId: 'c-ig',
          channel: 'INSTAGRAM',
          address: 'dana.levi',
          channelAccountId: 'acc-ig',
          accountName: 'shop',
          mode: 'closed',
          window: { channel: 'INSTAGRAM', open: false, closesAt: null, mode: 'closed' },
          templates: [],
        }),
        option({
          contactId: 'c-em',
          channel: 'GMAIL',
          address: 'dana@example.test',
          channelAccountId: null,
          accountName: null,
          mode: null,
          window: null,
          refusal: 'NO_CONNECTED_ACCOUNT',
          templates: [],
        }),
      ),
    );
    await toDana();
    expect(actions.readReach).toHaveBeenCalledWith('c-wa');
    const wa = await screen.findByTestId('new-message-option-c-wa-acc-wa');
    expect(wa).toHaveTextContent('WhatsApp · Store line');
    expect(wa).toHaveTextContent('Free text until');
    expect(wa).toHaveAttribute('aria-pressed', 'true');
    const ig = screen.getByTestId('new-message-option-c-ig-acc-ig');
    expect(ig).toBeDisabled();
    expect(ig).toHaveTextContent('Instagram allows messages only within a day');
    const em = screen.getByTestId('new-message-option-c-em-none');
    expect(em).toBeDisabled();
    expect(em).toHaveTextContent('No connected Gmail account');
    expect(screen.getByTestId('new-message-owned')).toHaveTextContent('assigned to you');
  });

  it('★ forbidden is said, with nothing to send', async () => {
    actions.readReach.mockResolvedValue({ ok: false, reason: 'forbidden' });
    await toDana();
    expect(await screen.findByTestId('new-message-reach-failed')).toHaveTextContent(
      "You don't have permission",
    );
    expect(screen.getByTestId('new-message-send')).toBeDisabled();
  });
});

describe('★★ writing and sending', () => {
  it('★★ text: Send waits for words; sent, the conversation opens', async () => {
    actions.readReach.mockResolvedValue(reach(option()));
    actions.startConversation.mockResolvedValue({ ok: true, conversationId: 'conv9' });
    await toDana();
    await screen.findByTestId('new-message-body');
    expect(screen.getByTestId('new-message-send')).toBeDisabled();
    await userEvent.type(screen.getByTestId('new-message-body'), 'Your order is ready');
    await userEvent.click(screen.getByTestId('new-message-send'));
    expect(actions.startConversation).toHaveBeenCalledWith({
      contactId: 'c-wa',
      channelAccountId: 'acc-wa',
      kind: 'text',
      body: 'Your order is ready',
      subject: null,
      requestId: expect.any(String),
    });
    await waitFor(() =>
      expect(router.push).toHaveBeenCalledWith({ pathname: '/inbox', query: { c: 'conv9' } }),
    );
    expect(screen.queryByTestId('new-message-sheet')).toBeNull();
  });

  it('★★ a second press of the same draft keeps its request id; an edit gets a new one', async () => {
    actions.readReach.mockResolvedValue(reach(option()));
    actions.startConversation.mockResolvedValue({ ok: false, reason: 'failed' });
    await toDana();
    await userEvent.type(await screen.findByTestId('new-message-body'), 'Hi');
    await userEvent.click(screen.getByTestId('new-message-send'));
    await screen.findByTestId('new-message-refused');
    await userEvent.click(screen.getByTestId('new-message-send'));
    await waitFor(() => expect(actions.startConversation).toHaveBeenCalledTimes(2));
    await userEvent.type(screen.getByTestId('new-message-body'), '!');
    await userEvent.click(screen.getByTestId('new-message-send'));
    await waitFor(() => expect(actions.startConversation).toHaveBeenCalledTimes(3));
    const ids = actions.startConversation.mock.calls.map(
      (c) => (c[0] as { requestId: string }).requestId,
    );
    expect(ids[0]).toBe(ids[1]);
    expect(ids[2]).not.toBe(ids[0]);
    expect(router.push).not.toHaveBeenCalled();
  });

  it('★★ the window moved: said, nothing sent, and where they can be reached is read again', async () => {
    actions.readReach.mockResolvedValue(reach(option()));
    actions.startConversation.mockResolvedValue({ ok: false, reason: 'template_required' });
    await toDana();
    await userEvent.type(await screen.findByTestId('new-message-body'), 'Hi');
    await userEvent.click(screen.getByTestId('new-message-send'));
    expect(await screen.findByTestId('new-message-refused')).toHaveTextContent(
      'The window changed while you were writing',
    );
    await waitFor(() => expect(actions.readReach).toHaveBeenCalledTimes(2));
  });

  it('★★ template only: the template as the customer reads it, the name filled, then sent', async () => {
    actions.readReach.mockResolvedValue(
      reach(
        option({
          mode: 'template_only',
          window: { channel: 'WHATSAPP', open: false, closesAt: null, mode: 'template_only' },
        }),
      ),
    );
    actions.startConversation.mockResolvedValue({ ok: true, conversationId: 'conv9' });
    await toDana();
    expect(await screen.findByTestId('new-message-option-c-wa-acc-wa')).toHaveTextContent(
      'An approved template only',
    );
    expect(screen.queryByTestId('new-message-body')).toBeNull();
    await userEvent.click(screen.getByTestId('new-message-template-t1'));
    expect(screen.getByTestId('new-message-var-1')).toHaveValue('Dana Levi');
    await userEvent.clear(screen.getByTestId('new-message-var-2'));
    expect(screen.getByTestId('new-message-send')).toBeDisabled();
    await userEvent.type(screen.getByTestId('new-message-var-2'), 'A-17');
    expect(screen.getByTestId('new-message-template-preview')).toHaveTextContent(
      'Hi Dana Levi, your order A-17 is ready.',
    );
    await userEvent.click(screen.getByTestId('new-message-send'));
    expect(actions.startConversation).toHaveBeenCalledWith({
      contactId: 'c-wa',
      channelAccountId: 'acc-wa',
      kind: 'template',
      templateId: 't1',
      variables: { '1': 'Dana Levi', '2': 'A-17' },
      requestId: expect.any(String),
    });
  });

  it('★ templates the route sent without their text are not offered: never a send unseen', async () => {
    actions.readReach.mockResolvedValue(
      reach(
        option({
          mode: 'template_only',
          templates: [{ id: 't1', name: 'order_update', language: 'en', category: null }],
        }),
      ),
    );
    await toDana();
    expect(await screen.findByTestId('new-message-templates-unshown')).toHaveTextContent(
      "can't be shown here yet",
    );
    expect(screen.queryByTestId('new-message-template-t1')).toBeNull();
    expect(screen.getByTestId('new-message-send')).toBeDisabled();
  });

  it('★ email: a subject for a new conversation; none, and "continues", for an open one', async () => {
    const email = {
      contactId: 'c-em',
      channel: 'GMAIL',
      address: 'dana@example.test',
      channelAccountId: 'acc-em',
      accountName: 'hello@shop',
      mode: 'free',
      window: null,
      templates: [],
      needsSubject: true,
    };
    actions.readReach.mockResolvedValue(reach(option({ ...email, openConversationId: null })));
    await toDana();
    expect(await screen.findByTestId('new-message-subject')).toBeInTheDocument();
    await userEvent.type(screen.getByTestId('new-message-body'), 'Hi');
    expect(screen.getByTestId('new-message-send')).toBeDisabled();
    await userEvent.type(screen.getByTestId('new-message-subject'), 'Your order');
    expect(screen.getByTestId('new-message-send')).toBeEnabled();
    cleanup();
    actions.readReach.mockResolvedValue(reach(option({ ...email, openConversationId: 'conv3' })));
    await toDana();
    await screen.findByTestId('new-message-body');
    expect(screen.queryByTestId('new-message-subject')).toBeNull();
    expect(screen.getByTestId('new-message-option-c-em-acc-em')).toHaveTextContent(
      'Continues your open conversation',
    );
    expect(screen.queryByTestId('new-message-owned')).toBeNull();
  });

  describe('★★ an open email conversation: continue it, or a new thread (Backend 06.12)', () => {
    const openEmail = {
      contactId: 'c-em',
      channel: 'GMAIL',
      address: 'dana@example.test',
      channelAccountId: 'acc-em',
      accountName: 'hello@shop',
      mode: 'free',
      window: null,
      templates: [],
      needsSubject: false,
      openConversationId: 'conv3',
    };

    it('★ unticked: a reply in the open conversation - no subject, no newThread', async () => {
      actions.readReach.mockResolvedValue(reach(option(openEmail)));
      actions.startConversation.mockResolvedValue({ ok: true, conversationId: 'conv3' });
      await toDana();
      const choice = await screen.findByTestId('new-message-new-thread');
      expect(choice).not.toBeChecked();
      expect(choice).toHaveAccessibleName('Start a new email thread');
      expect(choice).toHaveAccessibleDescription(
        'A new email with its own subject, instead of a reply in the open conversation.',
      );
      expect(screen.queryByTestId('new-message-subject')).toBeNull();
      await userEvent.type(screen.getByTestId('new-message-body'), 'Hi');
      await userEvent.click(screen.getByTestId('new-message-send'));
      expect(actions.startConversation.mock.calls[0]![0]).toMatchObject({ subject: null });
      expect(actions.startConversation.mock.calls[0]![0]).not.toHaveProperty('newThread');
    });

    it('★★ ticked: a subject is asked, Send waits for it, and the send says newThread', async () => {
      actions.readReach.mockResolvedValue(reach(option(openEmail)));
      actions.startConversation.mockResolvedValue({ ok: true, conversationId: 'conv8' });
      await toDana();
      await userEvent.click(await screen.findByTestId('new-message-new-thread'));
      await userEvent.type(screen.getByTestId('new-message-body'), 'Hi');
      expect(screen.getByTestId('new-message-send')).toBeDisabled();
      await userEvent.type(screen.getByTestId('new-message-subject'), 'A new order');
      await userEvent.click(screen.getByTestId('new-message-send'));
      expect(actions.startConversation).toHaveBeenCalledWith({
        contactId: 'c-em',
        channelAccountId: 'acc-em',
        kind: 'text',
        body: 'Hi',
        subject: 'A new order',
        newThread: true,
        requestId: expect.any(String),
      });
    });

    it('★ only for email with an open conversation: not WhatsApp, not a new email', async () => {
      actions.readReach.mockResolvedValue(reach(option({ openConversationId: 'conv1' })));
      await toDana();
      await screen.findByTestId('new-message-body');
      expect(screen.queryByTestId('new-message-new-thread')).toBeNull();
      cleanup();
      actions.readReach.mockResolvedValue(
        reach(option({ ...openEmail, openConversationId: null, needsSubject: true })),
      );
      await toDana();
      await screen.findByTestId('new-message-subject');
      expect(screen.queryByTestId('new-message-new-thread')).toBeNull();
    });
  });
});

describe('★★ a new number or address, typed (Backend 007850e27)', () => {
  const typed = async (line: string) => {
    actions.searchCustomers.mockResolvedValue({ ok: true, people: [], more: false });
    show();
    await userEvent.click(screen.getByTestId('new-message'));
    await userEvent.type(screen.getByTestId('new-message-search'), line);
    expect(await screen.findByTestId('new-message-none')).toBeInTheDocument();
  };

  it('★★ offered beside the search; a new WhatsApp number takes a template, sent by address', async () => {
    actions.reachForAddress.mockResolvedValue(
      reach(
        option({
          contactId: null,
          address: '972501234567',
          mode: 'template_only',
          window: null,
        }),
      ),
    );
    actions.startConversation.mockResolvedValue({ ok: true, conversationId: 'conv7' });
    await typed('+972 50 123 4567');
    await userEvent.click(screen.getByTestId('new-message-address'));
    expect(actions.reachForAddress).toHaveBeenCalledWith('+972 50 123 4567');
    expect(actions.readReach).not.toHaveBeenCalled();
    expect(screen.getByTestId('new-message-chosen')).toHaveTextContent('New customer');
    await userEvent.click(await screen.findByTestId('new-message-template-t1'));
    // No name to fill a name with: the template's own sample stands until the person edits it.
    expect(screen.getByTestId('new-message-var-1')).toHaveValue('Dana');
    await userEvent.click(screen.getByTestId('new-message-send'));
    expect(actions.startConversation).toHaveBeenCalledWith({
      address: '+972 50 123 4567',
      channelAccountId: 'acc-wa',
      kind: 'template',
      templateId: 't1',
      variables: { '1': 'Dana', '2': 'A-17' },
      requestId: expect.any(String),
    });
    await waitFor(() =>
      expect(router.push).toHaveBeenCalledWith({ pathname: '/inbox', query: { c: 'conv7' } }),
    );
  });

  it('★ an address the server knows as a customer is sent by that customer', async () => {
    actions.reachForAddress.mockResolvedValue(reach(option({ contactId: 'c-wa', mode: 'free' })));
    actions.startConversation.mockResolvedValue({ ok: true, conversationId: 'conv9' });
    await typed('+972521234567');
    await userEvent.click(screen.getByTestId('new-message-address'));
    await userEvent.type(await screen.findByTestId('new-message-body'), 'Hi');
    await userEvent.click(screen.getByTestId('new-message-send'));
    expect(actions.startConversation).toHaveBeenCalledWith(
      expect.objectContaining({ contactId: 'c-wa' }),
    );
    expect(actions.startConversation.mock.calls[0]![0]).not.toHaveProperty('address');
  });

  it('★ a local number: the route refuses it, and the sheet asks for the country code', async () => {
    actions.reachForAddress.mockResolvedValue({ ok: false, reason: 'invalid' });
    await typed('050 123 4567');
    await userEvent.click(screen.getByTestId('new-message-address'));
    expect(await screen.findByTestId('new-message-reach-failed')).toHaveTextContent(
      'Write it with its country code',
    );
    expect(screen.getByTestId('new-message-send')).toBeDisabled();
  });

  it('a name is never offered as an address', async () => {
    await typed('dana');
    expect(screen.queryByTestId('new-message-address')).toBeNull();
  });
});

describe('defaultOption', () => {
  it('chooses only when exactly one option can take a message', () => {
    const [free, closed] = reachSchema.parse([
      option(),
      option({ contactId: 'c-ig', channelAccountId: 'acc-ig', mode: 'closed' }),
    ]);
    expect(defaultOption([free!, closed!])).toBe(free);
    expect(defaultOption([free!, free!])).toBeNull();
    expect(defaultOption([closed!])).toBeNull();
  });
});

describe('★★ number health, unread accounts, the email template (night item 1)', () => {
  const health = (over: Record<string, unknown>) => ({
    state: 'available',
    noCredit: false,
    metaWarning: false,
    metaBlocked: false,
    ...over,
  });

  it('★★ a number Meta blocked: listed, cannot be chosen, says why, and points at the number', async () => {
    actions.readReach.mockResolvedValue(
      reach(
        option({ channelAccountId: 'acc-blocked', health: health({ metaBlocked: true }) }),
        option({ channelAccountId: 'acc-ok', accountName: 'Second line' }),
      ),
    );
    await toDana();
    const rows = await screen.findAllByTestId(/^new-message-option-/);
    const blocked = rows.find((row) => row.textContent?.includes('Store line'))!;
    expect(blocked).toBeDisabled();
    expect(blocked).toHaveTextContent(inboxEn.newMessage.health.blocked);
  });

  it('★ no credit: a template-only option cannot be chosen; inside the window it warns and sends', async () => {
    actions.readReach.mockResolvedValue(
      reach(
        option({
          channelAccountId: 'acc-a',
          mode: 'template_only',
          window: null,
          health: health({ noCredit: true }),
        }),
        option({
          channelAccountId: 'acc-b',
          accountName: 'Free line',
          health: health({ noCredit: true }),
        }),
      ),
    );
    await toDana();
    const rows = await screen.findAllByTestId(/^new-message-option-/);
    const a = rows.find((row) => row.textContent?.includes('Store line'))!;
    const b = rows.find((row) => row.textContent?.includes('Free line'))!;
    expect(a).toBeDisabled();
    expect(a).toHaveTextContent(inboxEn.newMessage.health.noCredit);
    expect(b).not.toBeDisabled();
    expect(b).toHaveTextContent(inboxEn.newMessage.health.paymentWarning);
    await userEvent.click(b);
    expect(screen.getByTestId('new-message-check-number')).toBeInTheDocument();
  });

  it('★ a Meta warning still sends, and says so', async () => {
    actions.readReach.mockResolvedValue(reach(option({ health: health({ metaWarning: true }) })));
    await toDana();
    expect(await screen.findByTestId('new-message-option-health')).toHaveTextContent(
      inboxEn.newMessage.health.metaWarning,
    );
    expect(screen.getByTestId('new-message-body')).not.toBeDisabled();
  });

  it('no health, nothing said', async () => {
    actions.readReach.mockResolvedValue(reach(option()));
    await toDana();
    await screen.findByTestId('new-message-body');
    expect(screen.queryByTestId('new-message-option-health')).toBeNull();
    expect(screen.queryByTestId('new-message-chosen-notes')).toBeNull();
  });

  it('★★ the send refused as blocked: said as itself, and the options read again', async () => {
    actions.readReach.mockResolvedValue(reach(option()));
    actions.startConversation.mockResolvedValue({ ok: false, reason: 'number_blocked' });
    await toDana();
    await userEvent.type(await screen.findByTestId('new-message-body'), 'hi');
    await userEvent.click(screen.getByTestId('new-message-send'));
    expect(await screen.findByTestId('new-message-refused')).toHaveTextContent(
      inboxEn.newMessage.error.number_blocked,
    );
    await waitFor(() => expect(actions.readReach).toHaveBeenCalledTimes(2));
  });

  it('★★ a typed address: an account that could not be checked is a disabled row with why', async () => {
    actions.searchCustomers.mockResolvedValue({ ok: true, people: [], more: false });
    actions.reachForAddress.mockResolvedValue({
      ...reach(option({ contactId: null, mode: 'template_only', window: null })),
      unread: [
        { channelAccountId: 'acc-x', channel: 'WHATSAPP', accountName: 'Branch', reason: 'failed' },
        { channelAccountId: 'acc-y', channel: 'WHATSAPP', accountName: null, reason: 'forbidden' },
      ],
    });
    show();
    await userEvent.click(screen.getByTestId('new-message'));
    await userEvent.type(screen.getByTestId('new-message-search'), '+972501234567');
    await userEvent.click(await screen.findByTestId('new-message-address'));
    const x = await screen.findByTestId('new-message-unread-acc-x');
    expect(x).toBeDisabled();
    expect(x).toHaveTextContent('Branch');
    expect(x).toHaveTextContent(inboxEn.newMessage.unread.failed);
    expect(screen.getByTestId('new-message-unread-acc-y')).toHaveTextContent(
      inboxEn.newMessage.unread.forbidden,
    );
    await userEvent.click(screen.getByTestId('new-message-unread-retry'));
    await waitFor(() => expect(actions.reachForAddress).toHaveBeenCalledTimes(2));
  });

  it('★ only unread accounts: no "nowhere to reach", the rows instead', async () => {
    actions.searchCustomers.mockResolvedValue({ ok: true, people: [], more: false });
    actions.reachForAddress.mockResolvedValue({
      ok: true,
      options: [],
      unread: [
        { channelAccountId: 'acc-x', channel: 'WHATSAPP', accountName: null, reason: 'forbidden' },
      ],
    });
    show();
    await userEvent.click(screen.getByTestId('new-message'));
    await userEvent.type(screen.getByTestId('new-message-search'), '+972501234567');
    await userEvent.click(await screen.findByTestId('new-message-address'));
    expect(await screen.findByTestId('new-message-unread-acc-x')).toBeInTheDocument();
    expect(screen.queryByTestId('new-message-reach-none')).toBeNull();
    expect(screen.queryByTestId('new-message-unread-retry')).toBeNull();
  });

  it('★★ email: which template it goes out with, and where to edit it', async () => {
    actions.readEmailTemplateOn.mockResolvedValue(true);
    actions.readReach.mockResolvedValue(
      reach(
        option({
          contactId: 'c-mail',
          channel: 'EMAIL',
          address: 'dana@example.test',
          channelAccountId: 'acc-mail',
          accountName: 'Shop mail',
          window: null,
          templates: [],
        }),
      ),
    );
    await toDana();
    const line = await screen.findByTestId('new-message-email-template');
    expect(line).toHaveTextContent("Goes out with Shop mail's email template.");
    expect(actions.readEmailTemplateOn).toHaveBeenCalledWith('acc-mail');
    expect(screen.getByTestId('new-message-edit-template').getAttribute('href')).toContain(
      'acc-mail',
    );
  });

  it('★ email without a template says so; an unreadable one says nothing', async () => {
    actions.readEmailTemplateOn.mockResolvedValueOnce(false);
    const mail = option({
      contactId: 'c-mail',
      channel: 'EMAIL',
      address: 'dana@example.test',
      channelAccountId: 'acc-mail',
      window: null,
      templates: [],
    });
    actions.readReach.mockResolvedValue(reach(mail));
    await toDana();
    expect(await screen.findByTestId('new-message-email-template')).toHaveTextContent(
      inboxEn.newMessage.email.noTemplate,
    );
    cleanup();
    actions.readEmailTemplateOn.mockResolvedValueOnce(null);
    await toDana();
    await screen.findByTestId('new-message-body');
    await act(async () => {});
    expect(screen.queryByTestId('new-message-email-template')).toBeNull();
  });
});
