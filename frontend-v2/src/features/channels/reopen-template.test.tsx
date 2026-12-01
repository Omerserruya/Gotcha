import { act, fireEvent, render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { channelSchema } from '@/api/contracts/channels';
import { templateSchema } from '@/api/contracts/templates';
import channels from '@/i18n/messages/en/channels.json';
import heChannels from '@/i18n/messages/he/channels.json';
import { PermissionsProvider } from '@/permissions/permissions-context';

/**
 * I4 (Omer, 01.12): the template that reopens a conversation, per WhatsApp
 * number. ⚠ The write is mocked: nothing is saved.
 */
const actions = vi.hoisted(() => ({ setReopenTemplate: vi.fn() }));
vi.mock('./reopen-template-actions', () => actions);

import { reopenOptions } from './reopen-template';
import { ReopenTemplatePicker } from './ReopenTemplatePicker';

const MANAGE = ['channels:manage:read', 'channels:manage:update'];

const tpl = (over: Record<string, unknown>) =>
  templateSchema.parse({
    id: 't',
    name: 'order_ready',
    body: 'Hi',
    channel: 'WHATSAPP',
    channelAccountId: 'wa1',
    status: 'APPROVED',
    category: 'UTILITY',
    ...over,
  });

const show = ({
  saved = null as string | null,
  options = [
    { id: 't1', name: 'welcome_back' },
    { id: 't2', name: 'order_ready' },
  ],
  savedName = null as string | null,
  permissions = MANAGE,
  locale = 'en' as 'en' | 'he',
} = {}) =>
  render(
    <NextIntlClientProvider
      locale={locale}
      messages={{ channels: locale === 'he' ? heChannels : channels }}
    >
      <PermissionsProvider permissions={permissions as never} tenantId="t1">
        <ReopenTemplatePicker
          channelAccountId="wa1"
          saved={saved}
          options={options}
          savedName={savedName}
        />
      </PermissionsProvider>
    </NextIntlClientProvider>,
  );

const select = () => screen.getByTestId('reopen-select-wa1') as HTMLSelectElement;
const shown = () => Array.from(select().options).map((o) => o.textContent);

beforeEach(() => {
  actions.setReopenTemplate.mockReset().mockResolvedValue({ ok: true });
});

describe('★★ the contract: absent, null and an id are three answers', () => {
  const row = { id: 'wa1', channel: 'WHATSAPP', connectionStatus: 'CONNECTED' };
  it('★★ absent (an older backend): undefined, so no picker is drawn', () => {
    expect(channelSchema.parse(row).reopenTemplateId).toBeUndefined();
  });
  it('★★ null: GOTCHA’s own', () => {
    expect(channelSchema.parse({ ...row, reopenTemplateId: null }).reopenTemplateId).toBeNull();
  });
  it('★ an id is the template; junk never fails the whole list', () => {
    expect(channelSchema.parse({ ...row, reopenTemplateId: 't1' }).reopenTemplateId).toBe('t1');
    expect(channelSchema.parse({ ...row, reopenTemplateId: 7 }).reopenTemplateId).toBeUndefined();
    expect(channelSchema.parse({ ...row, reopenTemplateId: '' }).reopenTemplateId).toBeUndefined();
  });
});

describe('★★ what may reopen (Backend’s rule)', () => {
  it('★★ this number’s, approved, on, UTILITY or MARKETING: nothing else', () => {
    const all = [
      tpl({ id: 'ok-utility' }),
      tpl({ id: 'ok-marketing', category: 'MARKETING' }),
      tpl({ id: 'other-number', channelAccountId: 'wa2' }),
      tpl({ id: 'no-number', channelAccountId: null }),
      tpl({ id: 'pending', status: 'PENDING_APPROVAL' }),
      tpl({ id: 'rejected', status: 'REJECTED' }),
      tpl({ id: 'off', isActive: false }),
      tpl({ id: 'auth', category: 'AUTHENTICATION' }),
    ];
    expect(reopenOptions(all, 'wa1').map((t) => t.id)).toEqual(['ok-utility', 'ok-marketing']);
  });
});

describe('★★ the picker', () => {
  it('★★ GOTCHA’s own first, then this number’s templates; null is GOTCHA’s own', () => {
    show();
    expect(shown()).toEqual([channels.whatsapp.reopen.default, 'welcome_back', 'order_ready']);
    expect(select().value).toBe('');
  });

  it('★★ a choice is saved as that template; back to GOTCHA’s own is null', async () => {
    show();
    await act(async () => {
      fireEvent.change(select(), { target: { value: 't2' } });
    });
    expect(actions.setReopenTemplate).toHaveBeenLastCalledWith('wa1', 't2');
    expect(screen.getByTestId('reopen-said-wa1')).toHaveTextContent(channels.whatsapp.reopen.saved);
    await act(async () => {
      fireEvent.change(select(), { target: { value: '' } });
    });
    expect(actions.setReopenTemplate).toHaveBeenLastCalledWith('wa1', null);
  });

  it('★★ refused: back to what was in force, and why', async () => {
    actions.setReopenTemplate.mockResolvedValue({ ok: false, reason: 'refused' });
    show({ saved: 't1' });
    await act(async () => {
      fireEvent.change(select(), { target: { value: 't2' } });
    });
    expect(select().value).toBe('t1');
    expect(screen.getByTestId('reopen-said-wa1')).toHaveTextContent(
      channels.whatsapp.reopen.problem.refused,
    );
  });

  it('★★ a saved template no longer offered is still drawn, and says so', () => {
    show({ saved: 'gone', savedName: 'old_reopen' });
    expect(select().value).toBe('gone');
    expect(shown()).toContain('old_reopen (no longer approved)');
  });

  it('★ none to offer: GOTCHA’s own only, said', () => {
    show({ options: [], locale: 'he' });
    expect(shown()).toEqual([heChannels.whatsapp.reopen.default]);
    expect(screen.getByTestId('reopen-none-wa1')).toHaveTextContent(
      heChannels.whatsapp.reopen.none,
    );
  });

  it('★ without the channels settings permission: drawn, disabled', () => {
    show({ permissions: ['channels:manage:read'] });
    expect(select()).toBeDisabled();
  });
});
