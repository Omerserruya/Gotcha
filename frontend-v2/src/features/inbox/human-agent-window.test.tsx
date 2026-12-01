import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import inbox from '@/i18n/messages/en/inbox.json';

import { Composer } from './Composer';
import type { ComposeResult } from './compose-actions';
import type { SendResult } from './send-actions';
import type { MediaResult } from './send-media';

/**
 * Instagram and Messenger's Human Agent window (Backend 0e5dec6a, behind
 * HUMAN_AGENT_TAG): past the 24 hours a person may still answer for 7 days;
 * after those, nothing goes, said as its own reason. The mocks are
 * Composer.test.tsx's.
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

import { ApiError } from '@/api/client/api-error';
import { replyWindowOf } from '@/api/contracts/inbox';
import he from '@/i18n/messages/he/inbox.json';

import { windowRefusalOf } from './reply-window';

const CLOSES = '2026-12-06T14:30:00.000Z';

const show = (replyWindow: Record<string, unknown> | null, locale: 'en' | 'he' = 'en') =>
  render(
    <NextIntlClientProvider
      locale={locale}
      timeZone="Asia/Jerusalem"
      messages={{ inbox: locale === 'he' ? he : inbox }}
    >
      <Composer conversationId="c1" channelName="Instagram" replyWindow={replyWindow as never} />
    </NextIntlClientProvider>,
  );

beforeEach(() => {
  sent.mockReset().mockResolvedValue({ ok: true });
  media.mockReset().mockResolvedValue({ ok: true });
  compose.mockReset();
  refresh.mockReset();
});

describe('★★ the contract: why the window is as it is', () => {
  it('★★ free as a person until the 7 days end; closed because they ended; neither otherwise', () => {
    expect(
      replyWindowOf({
        replyWindow: { open: true, mode: 'free', closesAt: CLOSES, humanAgent: true },
      }),
    ).toEqual({ mode: 'free', closesAt: CLOSES, reason: 'humanAgent' });
    expect(
      replyWindowOf({ replyWindow: { open: false, mode: 'closed', humanAgentExpired: true } }),
    ).toEqual({ mode: 'closed', closesAt: null, reason: 'humanAgentExpired' });
    expect(replyWindowOf({ replyWindow: { open: false, mode: 'closed' } })).toEqual({
      mode: 'closed',
      closesAt: null,
    });
    // A flag on the wrong mode means nothing.
    expect(
      replyWindowOf({ replyWindow: { mode: 'closed', humanAgent: true } }).reason,
    ).toBeUndefined();
  });

  it('★★ a send refused for it: HUMAN_AGENT_WINDOW_CLOSED is its own refusal', () => {
    expect(
      windowRefusalOf(
        new ApiError({ kind: 'conflict', status: 409, code: 'HUMAN_AGENT_WINDOW_CLOSED' }),
      ),
    ).toBe('human_agent_closed');
    expect(
      windowRefusalOf(new ApiError({ kind: 'conflict', status: 409, code: 'REPLY_WINDOW_CLOSED' })),
    ).toBe('window_closed');
  });
});

describe('★★ the composer', () => {
  it('★★ past 24 hours, as a person: it sends, and says until when', async () => {
    show({ open: true, mode: 'free', closesAt: CLOSES, humanAgent: true });
    expect(screen.getByTestId('composer-body')).not.toBeDisabled();
    await waitFor(() =>
      expect(screen.getByTestId('composer-human-agent')).toHaveTextContent(
        'you can still reply as a human agent until December 6 at 16:30',
      ),
    );
  });

  it('★ Hebrew: as a human agent (נציג אנושי)', async () => {
    show({ open: true, mode: 'free', closesAt: CLOSES, humanAgent: true }, 'he');
    await waitFor(() =>
      expect(screen.getByTestId('composer-human-agent')).toHaveTextContent('כנציג אנושי'),
    );
  });

  it('★ the 24 hours of WhatsApp say nothing about a person', () => {
    show({ open: true, mode: 'free', closesAt: CLOSES });
    expect(screen.queryByTestId('composer-human-agent')).toBeNull();
  });

  it('★★ the 7 days over: locked, and said as 7 days - never "24 hours"', () => {
    show({ open: false, mode: 'closed', humanAgentExpired: true });
    expect(screen.getByTestId('composer-body')).toBeDisabled();
    const said = screen.getByTestId('composer-window-closed');
    expect(said).toHaveTextContent(inbox.composer.window.closedHumanAgent);
    expect(said).not.toHaveTextContent('24');
  });

  it('★★ refused while open (409 HUMAN_AGENT_WINDOW_CLOSED): locked, with the 7 days’ words, the draft kept', async () => {
    sent.mockResolvedValue({ ok: false, reason: 'human_agent_closed' } as never);
    show({ open: true, mode: 'free', closesAt: CLOSES, humanAgent: true });
    const box = screen.getByTestId('composer-body');
    fireEvent.change(box, { target: { value: 'Still there?' } });
    await act(async () => {
      fireEvent.submit(screen.getByTestId('composer'));
    });
    expect(screen.getByTestId('composer-window-closed')).toHaveTextContent(
      inbox.composer.window.closedHumanAgent,
    );
    expect(box).toBeDisabled();
    expect(box).toHaveValue('Still there?');
  });

  it('★ a 24-hour refusal keeps its own words', async () => {
    sent.mockResolvedValue({ ok: false, reason: 'window_closed' } as never);
    show(null);
    fireEvent.change(screen.getByTestId('composer-body'), { target: { value: 'Hi' } });
    await act(async () => {
      fireEvent.submit(screen.getByTestId('composer'));
    });
    expect(screen.getByTestId('composer-window-closed')).toHaveTextContent(
      inbox.composer.window.closed,
    );
  });
});
