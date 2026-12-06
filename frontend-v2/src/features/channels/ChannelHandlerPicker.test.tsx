import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { channelSchema, type ChannelHandler } from '@/api/contracts/channels';
import channels from '@/i18n/messages/en/channels.json';
import heChannels from '@/i18n/messages/he/channels.json';
import { PermissionsProvider } from '@/permissions/permissions-context';

/**
 * ★★ "Who handles this channel" (Omer, 29.11; Backend's item 7): a dropdown of
 * active members, the whole team first and the default; optimistic, put back
 * with the reason on a refusal. The server action throws unless a test says.
 */
const setChannelHandler = vi.hoisted(() =>
  vi.fn(async (..._args: unknown[]): Promise<unknown> => {
    throw new Error('a test must never change a channel for real');
  }),
);
vi.mock('./handler-actions', () => ({ setChannelHandler }));

import { ChannelHandlerPicker } from './ChannelHandlerPicker';

const MANAGE = ['channels:manage:read', 'channels:manage:update'];
const MEMBERS = [
  { id: 'u1', name: 'Dana Levi' },
  { id: 'u2', name: 'Avi Cohen' },
];

function show({
  handler = { kind: 'team' } as ChannelHandler,
  members = MEMBERS as typeof MEMBERS | null,
  permissions = MANAGE,
  locale = 'en' as 'en' | 'he',
} = {}) {
  return render(
    <NextIntlClientProvider
      locale={locale}
      messages={{ channels: locale === 'en' ? channels : heChannels }}
    >
      <PermissionsProvider permissions={permissions as never} tenantId="t1">
        <ChannelHandlerPicker channelAccountId="ca1" handler={handler} members={members} />
      </PermissionsProvider>
    </NextIntlClientProvider>,
  );
}
const select = () => screen.getByTestId('channel-handler-select-ca1') as HTMLSelectElement;

beforeEach(() => {
  setChannelHandler.mockReset();
  setChannelHandler.mockImplementation(async () => {
    throw new Error('a test must never change a channel for real');
  });
});

describe('★★ the contract', () => {
  const base = { id: 'ca1', channel: 'WHATSAPP', connectionStatus: 'CONNECTED' };
  it('reads the team, a person, and nothing for an older backend or an unreadable value', () => {
    expect(channelSchema.parse({ ...base, handler: { kind: 'team' } }).handler).toEqual({
      kind: 'team',
    });
    expect(
      channelSchema.parse({ ...base, handler: { kind: 'user', userId: 'u1', name: 'Dana' } })
        .handler,
    ).toEqual({ kind: 'user', userId: 'u1', name: 'Dana' });
    expect(channelSchema.parse(base).handler).toBeUndefined();
    expect(channelSchema.parse({ ...base, handler: { kind: 'robot' } }).handler).toBeNull();
  });
});

describe('★★ ChannelHandlerPicker', () => {
  it('★ the whole team first, the default, then the active members', () => {
    show();
    expect(screen.getByLabelText('Who handles this channel')).toBe(select());
    expect([...select().options].map((o) => o.textContent)).toEqual([
      'The whole team',
      'Dana Levi',
      'Avi Cohen',
    ]);
    expect(select().value).toBe('');
    expect(screen.queryByTestId('channel-handler-help-ca1')).toBeNull();
  });

  it('★★ a person: saved as theirs, and it says what that means', async () => {
    setChannelHandler.mockResolvedValueOnce({ ok: true });
    show();
    await userEvent.selectOptions(select(), 'u1');
    expect(setChannelHandler).toHaveBeenCalledWith('ca1', { kind: 'user', userId: 'u1' });
    expect(screen.getByTestId('channel-handler-help-ca1')).toHaveTextContent(
      'show only in the chosen person’s queue',
    );
    expect(screen.getByTestId('channel-handler-said-ca1')).toHaveTextContent('Saved');
  });

  it('back to the whole team: saved as the team', async () => {
    setChannelHandler.mockResolvedValueOnce({ ok: true });
    show({ handler: { kind: 'user', userId: 'u2', name: 'Avi Cohen' } });
    expect(select().value).toBe('u2');
    await userEvent.selectOptions(select(), '');
    expect(setChannelHandler).toHaveBeenCalledWith('ca1', { kind: 'team' });
  });

  it('★★ a refusal puts it back and says why: the person is no longer active', async () => {
    setChannelHandler.mockResolvedValueOnce({ ok: false, reason: 'inactive_user' });
    show();
    await userEvent.selectOptions(select(), 'u2');
    expect(select().value).toBe('');
    expect(screen.getByTestId('channel-handler-said-ca1')).toHaveTextContent(
      'The person you chose is no longer active on the team. Choose someone else.',
    );
  });

  it('★ the saved person, no longer active, is still what the dropdown shows', () => {
    show({ handler: { kind: 'user', userId: 'gone', name: 'Old Hand' } });
    expect(select().value).toBe('gone');
    expect(select()).toHaveTextContent('Old Hand');
  });

  it('members unread: the saved choice and the team only', () => {
    show({ members: null, handler: { kind: 'user', userId: 'u1', name: 'Dana Levi' } });
    expect([...select().options].map((o) => o.value)).toEqual(['', 'u1']);
  });

  it('without the permission: drawn, disabled', () => {
    show({ permissions: ['channels:manage:read'] });
    expect(select()).toBeDisabled();
  });

  it('★ in Hebrew, in the approved words', () => {
    show({ locale: 'he', handler: { kind: 'user', userId: 'u1', name: 'Dana Levi' } });
    expect(screen.getByLabelText('מי מטפל בערוץ הזה')).toBe(select());
    expect(select().options[0]).toHaveTextContent('כל הצוות');
    expect(screen.getByTestId('channel-handler-help-ca1')).toHaveTextContent(
      'GOTCHA עדיין עונה ראשונה.',
    );
  });
});
