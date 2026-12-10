import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { reachOptionSchema } from '@/api/contracts/outbound';
import inbox from '@/i18n/messages/en/inbox.json';

import { Composer } from './Composer';

/**
 * Replying from IMPORTED WhatsApp history (night item 2, Omer 2026-12-09): the same box; what may
 * be sent comes from `imported-reach`; a send goes through `imported-reply` and opens the LIVE
 * conversation. Every send is mocked - nothing reaches anyone.
 */
const imported = vi.hoisted(() => ({
  readImportedReach: vi.fn(),
  replyFromImported: vi.fn(),
}));
vi.mock('./imported-reply-actions', () => imported);
const sent = vi.hoisted(() => vi.fn());
vi.mock('./send-actions', () => ({ sendReply: sent }));
vi.mock('./send-media', () => ({ sendMedia: vi.fn(), MAX_MEDIA_BYTES: 16 * 1024 * 1024 }));
vi.mock('./compose-actions', () => ({ composeDraft: vi.fn() }));
vi.mock('./template-actions', () => ({
  loadReplyTemplates: () => {
    throw new Error('imported history reads its templates from its reach');
  },
  sendTemplate: () => {
    throw new Error('imported history never sends on the conversation itself');
  },
}));
vi.mock('./conversation-actions', () => ({ closeConversation: vi.fn() }));
const router = vi.hoisted(() => ({ refresh: vi.fn(), push: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => router }));
vi.mock('@/i18n/navigation', () => ({
  Link: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={String(href)} {...rest}>
      {children}
    </a>
  ),
}));

const option = (over: Record<string, unknown> = {}) =>
  reachOptionSchema.parse({
    contactId: null,
    channel: 'WHATSAPP',
    address: '972521234567',
    channelAccountId: 'acc-wa',
    accountName: 'Store line',
    mode: 'free',
    window: { closesAt: '2026-12-09T22:00:00Z' },
    refusal: null,
    templates: [
      {
        id: 't1',
        name: 'order_update',
        language: 'en',
        body: 'Hi {{1}}',
        placeholders: [{ key: '1', sample: 'Dana' }],
      },
    ],
    openConversationId: 'live1',
    ...over,
  });

const show = (variant?: 'phone') =>
  render(
    <NextIntlClientProvider locale="en" timeZone="Asia/Jerusalem" messages={{ inbox }}>
      <Composer
        conversationId="imp1"
        channelName="WhatsApp"
        channel="WHATSAPP"
        resolved
        imported
        customerName="Dana"
        {...(variant ? { variant } : {})}
      />
    </NextIntlClientProvider>,
  );

beforeEach(() => {
  imported.readImportedReach.mockReset();
  imported.replyFromImported.mockReset();
  sent.mockReset();
  router.push.mockReset();
  router.refresh.mockReset();
});

describe('★★ replying from imported history', () => {
  it('★★ inside the window: the words go through the live conversation, which then opens', async () => {
    imported.readImportedReach.mockResolvedValue({ ok: true, option: option() });
    imported.replyFromImported.mockResolvedValue({ ok: true, conversationId: 'live 1' });
    show();
    expect(imported.readImportedReach).toHaveBeenCalledWith('imp1');
    const send = screen.getByTestId('composer-send');
    await waitFor(() => expect(screen.getByTestId('composer-body')).not.toBeDisabled());
    await userEvent.type(screen.getByTestId('composer-body'), 'Hello again');
    await waitFor(() => expect(send).not.toBeDisabled());
    await userEvent.click(send);
    expect(imported.replyFromImported).toHaveBeenCalledWith('imp1', {
      kind: 'text',
      body: 'Hello again',
      requestId: expect.any(String),
    });
    expect(sent).not.toHaveBeenCalled();
    expect(router.push).toHaveBeenCalledWith('/en/inbox?c=live%201');
  });

  it('★ says where the reply goes once it can reply; not while reading, not when it cannot', async () => {
    imported.readImportedReach.mockResolvedValueOnce({ ok: true, option: option() });
    const { unmount } = show();
    expect(screen.queryByTestId('composer-imported-note')).toBeNull();
    expect(await screen.findByTestId('composer-imported-note')).toHaveTextContent(
      inbox.composer.imported.note,
    );
    unmount();
    imported.readImportedReach.mockResolvedValueOnce({ ok: false, reason: 'number_gone' });
    show();
    await screen.findByTestId('composer-imported-why');
    expect(screen.queryByTestId('composer-imported-note')).toBeNull();
  });

  it('★ on the phone it opens the live conversation in /m', async () => {
    imported.readImportedReach.mockResolvedValue({ ok: true, option: option() });
    imported.replyFromImported.mockResolvedValue({ ok: true, conversationId: 'live1' });
    show('phone');
    await waitFor(() => expect(screen.getByTestId('composer-body')).not.toBeDisabled());
    await userEvent.type(screen.getByTestId('composer-body'), 'Hi');
    await waitFor(() => expect(screen.getByTestId('composer-send')).not.toBeDisabled());
    await userEvent.click(screen.getByTestId('composer-send'));
    expect(router.push).toHaveBeenCalledWith('/en/m/inbox/live1');
  });

  it('★★ nothing goes before the number is read', async () => {
    imported.readImportedReach.mockReturnValue(new Promise(() => {}));
    show();
    await userEvent.type(screen.getByTestId('composer-body'), 'Too soon');
    expect(screen.getByTestId('composer-send')).toBeDisabled();
  });

  it('★ a refused send keeps the words and the request id: a second press is the same send', async () => {
    imported.readImportedReach.mockResolvedValue({ ok: true, option: option() });
    imported.replyFromImported.mockResolvedValue({ ok: false, reason: 'failed' });
    show();
    await waitFor(() => expect(screen.getByTestId('composer-body')).not.toBeDisabled());
    await userEvent.type(screen.getByTestId('composer-body'), 'Hi');
    await waitFor(() => expect(screen.getByTestId('composer-send')).not.toBeDisabled());
    await userEvent.click(screen.getByTestId('composer-send'));
    await userEvent.click(await screen.findByTestId('composer-send'));
    await waitFor(() => expect(imported.replyFromImported).toHaveBeenCalledTimes(2));
    const ids = imported.replyFromImported.mock.calls.map((c) => c[1].requestId);
    expect(ids[0]).toBe(ids[1]);
    expect(screen.getByTestId('composer-body')).toHaveValue('Hi');
    expect(router.push).not.toHaveBeenCalled();
  });

  it('★ no files: the route takes none', async () => {
    imported.readImportedReach.mockResolvedValue({ ok: true, option: option() });
    show();
    await act(async () => {});
    expect(screen.queryByTestId('composer-attach-image')).toBeNull();
    expect(screen.queryByTestId('composer-attach-file')).toBeNull();
  });

  it('★★ past the window: a template from the reach, sent through the live conversation', async () => {
    imported.readImportedReach.mockResolvedValue({
      ok: true,
      option: option({ mode: 'template_only', window: null }),
    });
    imported.replyFromImported.mockResolvedValue({ ok: true, conversationId: 'live1' });
    show();
    await userEvent.click(await screen.findByTestId('composer-template-open'));
    await userEvent.click(screen.getByTestId('template-option-t1'));
    await userEvent.click(screen.getByTestId('template-send'));
    expect(imported.replyFromImported).toHaveBeenCalledWith('imp1', {
      kind: 'template',
      templateId: 't1',
      variables: { '1': 'Dana' },
      requestId: expect.any(String),
    });
    expect(router.push).toHaveBeenCalledWith('/en/inbox?c=live1');
  });

  it('★ no mode from the reach is closed, never free', async () => {
    imported.readImportedReach.mockResolvedValue({ ok: true, option: option({ mode: null }) });
    show();
    expect(await screen.findByTestId('composer-window-closed')).toBeInTheDocument();
  });

  it('★★ the number it came from was removed: said before anyone types, nothing can go', async () => {
    imported.readImportedReach.mockResolvedValue({ ok: false, reason: 'number_gone' });
    show();
    expect(await screen.findByTestId('composer-imported-why')).toHaveTextContent(
      inbox.composer.error.channelGone,
    );
    await userEvent.type(screen.getByTestId('composer-body'), 'Hi');
    expect(screen.getByTestId('composer-send')).toBeDisabled();
    expect(screen.queryByTestId('composer-imported-retry')).toBeNull();
  });

  it('★ a disconnected number (a refusal in the option) is said the same way', async () => {
    imported.readImportedReach.mockResolvedValue({
      ok: true,
      option: option({ refusal: 'NO_CONNECTED_ACCOUNT' }),
    });
    show();
    expect(await screen.findByTestId('composer-imported-why')).toHaveTextContent(
      inbox.composer.error.channelGone,
    );
  });

  it('★ a failed read says so, with Try again; the retry reads again', async () => {
    imported.readImportedReach
      .mockResolvedValueOnce({ ok: false, reason: 'failed' })
      .mockResolvedValueOnce({ ok: true, option: option() });
    show();
    expect(await screen.findByTestId('composer-imported-why')).toHaveTextContent(
      inbox.composer.imported.failed,
    );
    await userEvent.click(screen.getByTestId('composer-imported-retry'));
    await waitFor(() => expect(screen.queryByTestId('composer-imported-blocked')).toBeNull());
    expect(imported.readImportedReach).toHaveBeenCalledTimes(2);
  });

  it('no permission: said, with no retry', async () => {
    imported.readImportedReach.mockResolvedValue({ ok: false, reason: 'forbidden' });
    show();
    expect(await screen.findByTestId('composer-imported-why')).toHaveTextContent(
      inbox.composer.imported.forbidden,
    );
    expect(screen.queryByTestId('composer-imported-retry')).toBeNull();
  });
});
