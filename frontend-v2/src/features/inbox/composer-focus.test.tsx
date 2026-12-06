import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import inbox from '@/i18n/messages/en/inbox.json';

import { Composer } from './Composer';
import type { ComposeResult } from './compose-actions';
import type { SendResult } from './send-actions';
import type { MediaResult } from './send-media';

/**
 * I1 (Omer, 01.12): after a send the reply box keeps the caret, so an agent
 * can send several messages in a row. The mocks are Composer.test.tsx's.
 *
 * ════════════════════════════════════════════════════════════════════════════
 * ⚠⚠ NOTHING HERE SENDS ANYTHING, AND THAT NEEDED MORE THAN THE USUAL CARE
 * ════════════════════════════════════════════════════════════════════════════
 * Every other write in this project is mocked to throw because a test must never
 * press it. This one is different in kind: a composer's whole purpose is to be
 * pressed, so the tests DO press it - and the mock returns a decided outcome
 * instead of reaching the action.
 *
 * The real `sendReply` is never imported by this file's runtime. `sent` records
 * what the component asked for, which is the only way to assert the arguments
 * without a request existing anywhere.
 */

const sent = vi.hoisted(() => vi.fn<(id: string, body: string) => Promise<SendResult>>());
vi.mock('./send-actions', () => ({ sendReply: sent }));

/*
 * ★ THE OTHER TWO WAYS OUT, MOCKED THE SAME WAY. `sendMedia` is a send - the
 *   upload IS the send - and `composeDraft` is a billed model call. Neither
 *   real one is reachable from this file.
 */
const media = vi.hoisted(() =>
  vi.fn<(id: string, file: File, caption: string) => Promise<MediaResult>>(),
);
vi.mock('./send-media', () => ({ sendMedia: media, MAX_MEDIA_BYTES: 16 * 1024 * 1024 }));
const compose = vi.hoisted(() =>
  vi.fn<(id: string, kind: string, draft: string) => Promise<ComposeResult>>(),
);
vi.mock('./compose-actions', () => ({ composeDraft: compose }));
/* The window's two actions (B7) - a template send and a close - are never reached here. */
vi.mock('./template-actions', () => ({
  loadReplyTemplates: () => {
    throw new Error('a test must never call loadReplyTemplates here');
  },
  sendTemplate: () => {
    throw new Error('a test must never call sendTemplate');
  },
}));
vi.mock('./conversation-actions', () => ({
  closeConversation: () => {
    throw new Error('a test must never call closeConversation here');
  },
}));
const refresh = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));
vi.mock('@/i18n/navigation', () => ({
  Link: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const show = (channelName: string | null = 'WhatsApp') =>
  render(
    <NextIntlClientProvider locale="en" messages={{ inbox }}>
      <Composer conversationId="c1" channelName={channelName} />
    </NextIntlClientProvider>,
  );

beforeEach(() => {
  sent.mockReset().mockResolvedValue({ ok: true });
  media.mockReset().mockResolvedValue({ ok: true });
  compose.mockReset();
  refresh.mockReset();
});

/** A send that waits until the test lets it go. */
const held = () => {
  let release: (r: SendResult) => void = () => {};
  sent.mockImplementationOnce(() => new Promise<SendResult>((r) => (release = r)));
  return (r: SendResult) => release(r);
};

/** After the frame the composer refocuses in. */
const frame = () => act(() => new Promise<void>((r) => requestAnimationFrame(() => r())));

describe('★★ I1: the reply box keeps the caret across sends', () => {
  it('★★ Enter: the box stays focused while sending (read-only, never disabled) and after', async () => {
    const user = userEvent.setup();
    show();
    const box = screen.getByTestId('composer-body') as HTMLTextAreaElement;
    const release = held();
    await user.type(box, 'First{Enter}');
    expect(box).toHaveFocus();
    expect(box).not.toBeDisabled();
    expect(box.readOnly).toBe(true);
    await act(async () => release({ ok: true }));
    await frame();
    expect(box).toHaveFocus();
    expect(box.readOnly).toBe(false);
    expect(box).toHaveValue('');
  });

  it('★★ three in a row, typing straight on: three sends, no click back in', async () => {
    const user = userEvent.setup();
    show();
    const box = screen.getByTestId('composer-body');
    await user.click(box);
    for (const words of ['One', 'Two', 'Three']) {
      await user.keyboard(`${words}{Enter}`);
      await waitFor(() => expect(box).toHaveValue(''));
      await frame();
    }
    expect(sent.mock.calls.map((c) => c[1])).toEqual(['One', 'Two', 'Three']);
    expect(box).toHaveFocus();
  });

  it('★★ the Send button: the caret goes back to the box', async () => {
    const user = userEvent.setup();
    show();
    const box = screen.getByTestId('composer-body');
    await user.type(box, 'By the button');
    await user.click(screen.getByTestId('composer-send'));
    await waitFor(() => expect(sent).toHaveBeenCalledTimes(1));
    await frame();
    expect(box).toHaveFocus();
  });

  it('★ a failed send: the words stay, and so does the caret', async () => {
    sent.mockReset().mockResolvedValue({ ok: false, reason: 'failed' });
    const user = userEvent.setup();
    show();
    const box = screen.getByTestId('composer-body');
    await user.type(box, 'Try again{Enter}');
    await frame();
    expect(box).toHaveFocus();
    expect(box).toHaveValue('Try again');
  });

  it('★ sent while the focus is elsewhere: the box does not take it', async () => {
    render(
      <>
        <input data-testid="elsewhere" />
        <NextIntlClientProvider locale="en" messages={{ inbox }}>
          <Composer conversationId="c1" channelName="WhatsApp" />
        </NextIntlClientProvider>
      </>,
    );
    fireEvent.change(screen.getByTestId('composer-body'), { target: { value: 'From afar' } });
    screen.getByTestId('elsewhere').focus();
    await act(async () => {
      fireEvent.submit(screen.getByTestId('composer'));
    });
    await frame();
    expect(sent).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('elsewhere')).toHaveFocus();
  });
});
