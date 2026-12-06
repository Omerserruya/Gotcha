import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { channelSchema, type ChannelHandover } from '@/api/contracts/channels';
import channels from '@/i18n/messages/en/channels.json';
import heChannels from '@/i18n/messages/he/channels.json';
import { PermissionsProvider } from '@/permissions/permissions-context';

/**
 * ★★ What happens at a hand-over, per account (Omer, 30.11; Backend's final
 * contract). Optimistic, put back with the reason on a refusal. The server
 * action throws unless a test says.
 */
const setChannelHandover = vi.hoisted(() =>
  vi.fn(async (..._args: unknown[]): Promise<unknown> => {
    throw new Error('a test must never change a channel for real');
  }),
);
vi.mock('./handover-actions', () => ({ setChannelHandover }));

import { ChannelHandoverPicker } from './ChannelHandoverPicker';

const MANAGE = ['channels:manage:read', 'channels:manage:update'];
const ALL = ['inbox', 'message', 'none', 'whatsapp'] as const;
const INBOX: ChannelHandover = {
  mode: 'inbox',
  message: null,
  whatsappAvailable: true,
  availableModes: ALL,
};

function show({ handover = INBOX, permissions = MANAGE, locale = 'en' as 'en' | 'he' } = {}) {
  return render(
    <NextIntlClientProvider
      locale={locale}
      messages={{ channels: locale === 'en' ? channels : heChannels }}
    >
      <PermissionsProvider permissions={permissions as never} tenantId="t1">
        <ChannelHandoverPicker channelAccountId="ca1" handover={handover} />
      </PermissionsProvider>
    </NextIntlClientProvider>,
  );
}
const radio = (mode: string) =>
  screen.getByTestId(`channel-handover-${mode}-ca1`) as HTMLInputElement;
const checked = () =>
  ['inbox', 'message', 'none', 'whatsapp'].filter(
    (m) => screen.queryByTestId(`channel-handover-${m}-ca1`) && radio(m).checked,
  );

beforeEach(() => {
  setChannelHandover.mockReset();
  setChannelHandover.mockImplementation(async () => {
    throw new Error('a test must never change a channel for real');
  });
});

describe('★★ the contract', () => {
  const base = { id: 'ca1', channel: 'INSTAGRAM', connectionStatus: 'CONNECTED' };
  it('reads each mode; nothing for an older backend; an unknown mode is unreadable', () => {
    for (const mode of ['inbox', 'message', 'none', 'whatsapp']) {
      expect(
        channelSchema.parse({
          ...base,
          handover: { mode, message: 'Hi', whatsappAvailable: true, availableModes: ALL },
        }).handover,
      ).toEqual({ mode, message: 'Hi', whatsappAvailable: true, availableModes: ALL });
    }
    expect(channelSchema.parse(base).handover).toBeUndefined();
    expect(
      channelSchema.parse({ ...base, handover: { mode: 'later', whatsappAvailable: true } })
        .handover,
    ).toBeNull();
    // A missing message, availability or list never costs the value.
    expect(channelSchema.parse({ ...base, handover: { mode: 'none' } }).handover).toEqual({
      mode: 'none',
      message: undefined,
      whatsappAvailable: false,
      availableModes: ['inbox', 'message'],
    });
  });

  it.each([
    ['absent', undefined, ['inbox', 'message']],
    ['null', null, ['inbox', 'message']],
    ['not a list', 'inbox', ['inbox', 'message']],
    ['empty', [], []],
    [
      'an unknown name dropped, the order ours',
      ['whatsapp', 'later', 'inbox', 7],
      ['inbox', 'whatsapp'],
    ],
  ])('★★ availableModes %s', (_, availableModes, expected) => {
    expect(
      channelSchema.parse({ ...base, handover: { mode: 'inbox', availableModes } }).handover
        ?.availableModes,
    ).toEqual(expected);
  });
});

describe('★★ only the modes whose routing is live (Supervisor, 30.11)', () => {
  const PHASE_ONE: ChannelHandover = {
    mode: 'inbox',
    message: null,
    whatsappAvailable: true,
    availableModes: ['inbox', 'message'],
  };

  it('★★ phase one offers inbox and message only, even where WhatsApp could work', () => {
    show({ handover: PHASE_ONE });
    expect(screen.getByTestId('channel-handover-modes-ca1').textContent).toBe(
      'Hand over to a person in the inbox' + 'Hand over with your own message',
    );
  });

  it('★★ a mode is offered once the server lists it', () => {
    show({ handover: { ...PHASE_ONE, availableModes: ['inbox', 'message', 'none'] } });
    expect(radio('none')).toBeInTheDocument();
    expect(screen.queryByTestId('channel-handover-whatsapp-ca1')).toBeNull();
  });

  it('★★ a listed "whatsapp" still needs a number that can send', () => {
    show({ handover: { ...PHASE_ONE, whatsappAvailable: false, availableModes: ALL } });
    expect(screen.queryByTestId('channel-handover-whatsapp-ca1')).toBeNull();
  });

  it('★★ a saved mode not yet routed (a webchat with hand-over off reads "none") is drawn, chosen, with no promise', () => {
    show({ handover: { ...PHASE_ONE, mode: 'none' } });
    expect(screen.getByTestId('channel-handover-modes-ca1').textContent).toBe(
      'Hand over to a person in the inbox' + 'Hand over with your own message' + 'Don’t hand over',
    );
    expect(checked()).toEqual(['none']);
    expect(screen.queryByTestId('channel-handover-hint-ca1')).toBeNull();
  });

  it('★ moving off it leaves it offered no more', async () => {
    setChannelHandover.mockResolvedValueOnce({ ok: true, handover: null });
    show({ handover: { ...PHASE_ONE, mode: 'none' } });
    await userEvent.click(radio('inbox'));
    expect(setChannelHandover).toHaveBeenCalledWith('ca1', 'inbox', undefined);
    expect(screen.queryByTestId('channel-handover-none-ca1')).toBeNull();
  });

  it('★ while a first message is written, the saved unrouted mode stays there to go back to', async () => {
    show({ handover: { ...PHASE_ONE, mode: 'none' } });
    await userEvent.click(radio('message'));
    expect(checked()).toEqual(['message']);
    await userEvent.click(radio('none'));
    expect(setChannelHandover).not.toHaveBeenCalled();
    expect(checked()).toEqual(['none']);
  });
});

describe('★★ ChannelHandoverPicker', () => {
  it('★ the four choices, the saved one chosen, in the words for Omer', () => {
    show();
    expect(
      screen.getByRole('radiogroup', { name: 'When the employee hands over to a person' }),
    ).toBeInTheDocument();
    expect(screen.getByTestId('channel-handover-modes-ca1').textContent).toBe(
      'Hand over to a person in the inbox' +
        'Hand over with your own message' +
        'Don’t hand over' +
        'Continue on WhatsApp',
    );
    expect(checked()).toEqual(['inbox']);
    expect(screen.queryByTestId('channel-handover-text-ca1')).toBeNull();
  });

  it('★★ "Continue on WhatsApp" only where the server says it can work', () => {
    show({ handover: { ...INBOX, whatsappAvailable: false, availableModes: ALL } });
    expect(screen.queryByTestId('channel-handover-whatsapp-ca1')).toBeNull();
  });

  it('★ saved as WhatsApp but no longer possible: still shown as saved, and it says where hand-overs go', () => {
    show({
      handover: { mode: 'whatsapp', message: null, whatsappAvailable: false, availableModes: ALL },
    });
    expect(checked()).toEqual(['whatsapp']);
    expect(screen.getByTestId('channel-handover-hint-ca1')).toHaveTextContent(
      'No connected WhatsApp number can send right now',
    );
  });

  it.each([
    ['none', 'none'],
    ['whatsapp', 'whatsapp'],
  ] as const)('★★ choosing %s saves it at once', async (mode, sent) => {
    setChannelHandover.mockResolvedValueOnce({ ok: true, handover: null });
    show();
    await userEvent.click(radio(mode));
    expect(setChannelHandover).toHaveBeenCalledWith('ca1', sent, undefined);
    expect(checked()).toEqual([mode]);
    expect(screen.getByTestId('channel-handover-said-ca1')).toHaveTextContent('Saved');
  });

  it('★★ "Don’t hand over" says what happens when a customer asks for a person (Omer’s B + C)', async () => {
    setChannelHandover.mockResolvedValue({ ok: true, handover: null });
    show();
    await userEvent.click(radio('none'));
    expect(screen.getByTestId('channel-handover-hint-ca1')).toHaveTextContent(
      'the team is notified and the AI employee offers to continue on WhatsApp',
    );
  });

  it('★ …and without WhatsApp, only the notification', () => {
    show({
      handover: { mode: 'none', message: null, whatsappAvailable: false, availableModes: ALL },
    });
    const hint = screen.getByTestId('channel-handover-hint-ca1');
    expect(hint).toHaveTextContent('When a customer asks for a person, the team is notified.');
    expect(hint).not.toHaveTextContent('WhatsApp');
  });

  it('★★ "your own message" with none saved opens the field and saves nothing until Save', async () => {
    setChannelHandover.mockResolvedValueOnce({ ok: true, handover: null });
    show();
    await userEvent.click(radio('message'));
    expect(setChannelHandover).not.toHaveBeenCalled();
    expect(checked()).toEqual(['message']);
    const save = screen.getByTestId('channel-handover-save-ca1');
    expect(save).toBeDisabled();
    await userEvent.type(
      screen.getByTestId('channel-handover-text-ca1'),
      '  Dana will be with you  ',
    );
    expect(screen.getByTestId('channel-handover-count-ca1')).toHaveTextContent('21/500');
    await userEvent.click(save);
    expect(setChannelHandover).toHaveBeenCalledWith('ca1', 'message', '  Dana will be with you  ');
    expect(screen.getByTestId('channel-handover-said-ca1')).toHaveTextContent('Saved');
  });

  it('★ leaving "your own message" before saving it changes nothing on the server', async () => {
    setChannelHandover.mockResolvedValueOnce({ ok: true, handover: null });
    show({
      handover: { mode: 'none', message: null, whatsappAvailable: true, availableModes: ALL },
    });
    await userEvent.click(radio('message'));
    await userEvent.click(radio('none'));
    // "none" is still what is saved: nothing sent, and the field is closed.
    expect(setChannelHandover).not.toHaveBeenCalled();
    expect(checked()).toEqual(['none']);
    expect(screen.queryByTestId('channel-handover-text-ca1')).toBeNull();
  });

  it('★★ a saved message comes back when "your own message" is chosen again', async () => {
    setChannelHandover.mockResolvedValueOnce({ ok: true, handover: null });
    show({
      handover: {
        mode: 'inbox',
        message: 'Dana will be with you',
        whatsappAvailable: true,
        availableModes: ALL,
      },
    });
    await userEvent.click(radio('message'));
    // The server keeps the text: the mode alone is sent.
    expect(setChannelHandover).toHaveBeenCalledWith('ca1', 'message', undefined);
    expect(screen.getByTestId('channel-handover-text-ca1')).toHaveValue('Dana will be with you');
  });

  it('★★ over 500 characters: said, and Save stays off', async () => {
    show({
      handover: {
        mode: 'message',
        message: 'x'.repeat(500),
        whatsappAvailable: true,
        availableModes: ALL,
      },
    });
    await userEvent.type(screen.getByTestId('channel-handover-text-ca1'), 'y');
    expect(screen.getByTestId('channel-handover-count-ca1')).toHaveTextContent(
      'The message is too long: up to 500 characters.',
    );
    expect(screen.getByTestId('channel-handover-save-ca1')).toBeDisabled();
    expect(screen.getByTestId('channel-handover-text-ca1')).toHaveAttribute('aria-invalid', 'true');
  });

  it('★ the saved message unchanged: nothing to save', () => {
    show({
      handover: { mode: 'message', message: 'Hi', whatsappAvailable: true, availableModes: ALL },
    });
    expect(screen.getByTestId('channel-handover-save-ca1')).toBeDisabled();
  });

  it.each([
    ['whatsapp_unavailable', 'No connected WhatsApp number can send right now.'],
    ['mode_unavailable', 'This option isn’t available for this channel yet.'],
    ['forbidden', 'Only admins can change this.'],
    ['failed', 'We couldn’t save this. Try again.'],
  ])('★★ a refusal puts it back and says why: %s', async (reason, words) => {
    setChannelHandover.mockResolvedValueOnce({ ok: false, reason });
    show();
    await userEvent.click(radio('whatsapp'));
    expect(checked()).toEqual(['inbox']);
    expect(screen.getByTestId('channel-handover-said-ca1')).toHaveTextContent(words);
  });

  it('★ a refused message keeps the field open with what was written', async () => {
    setChannelHandover.mockResolvedValueOnce({ ok: false, reason: 'message_empty' });
    show();
    await userEvent.click(radio('message'));
    await userEvent.type(screen.getByTestId('channel-handover-text-ca1'), 'Hi');
    await userEvent.click(screen.getByTestId('channel-handover-save-ca1'));
    expect(checked()).toEqual(['message']);
    expect(screen.getByTestId('channel-handover-text-ca1')).toHaveValue('Hi');
    expect(screen.getByTestId('channel-handover-said-ca1')).toHaveTextContent(
      'Write the message the customer will get.',
    );
  });

  it('without the permission: drawn, disabled', () => {
    show({ permissions: ['channels:manage:read'] });
    expect(radio('none')).toBeDisabled();
  });

  it('★ in Hebrew', () => {
    show({
      locale: 'he',
      handover: { mode: 'none', message: null, whatsappAvailable: true, availableModes: ALL },
    });
    expect(
      screen.getByRole('radiogroup', { name: 'כשהעובד מעביר לנציג אנושי' }),
    ).toBeInTheDocument();
    expect(screen.getByTestId('channel-handover-modes-ca1')).toHaveTextContent('המשך בוואטסאפ');
    expect(screen.getByTestId('channel-handover-hint-ca1')).toHaveTextContent(
      'הצוות מקבל התראה ועובד ה‑AI מציע להמשיך בוואטסאפ.',
    );
  });
});
