import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import inbox from '@/i18n/messages/en/inbox.json';
import type { CannedListResult } from '@/features/canned-replies/actions';

import { Composer } from './Composer';
import { FILL_COMPOSER_EVENT } from './reply-event';
import type { SendResult } from './send-actions';

/**
 * Night item 4: "/" in the composer opens the prepared replies; typing
 * filters; Enter or a press puts the reply where the "/query" was. Choosing
 * never sends: `sent` must stay empty unless the test presses Send itself.
 */

const sent = vi.hoisted(() => vi.fn<(id: string, body: string) => Promise<SendResult>>());
vi.mock('./send-actions', () => ({ sendReply: sent }));
vi.mock('./send-media', () => ({
  sendMedia: () => {
    throw new Error('a test must never call sendMedia here');
  },
  MAX_MEDIA_BYTES: 16 * 1024 * 1024,
}));
vi.mock('./compose-actions', () => ({
  composeDraft: () => {
    throw new Error('a test must never call composeDraft here');
  },
}));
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
const list = vi.hoisted(() => vi.fn<() => Promise<CannedListResult>>());
vi.mock('@/features/canned-replies/actions', () => ({ listCannedReplies: list }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('@/i18n/navigation', () => ({
  Link: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const show = (variant?: 'phone') =>
  render(
    <NextIntlClientProvider locale="en" messages={{ inbox }}>
      <Composer conversationId="c1" channelName="WhatsApp" variant={variant} />
    </NextIntlClientProvider>,
  );

const ITEMS = [
  { id: 'r1', title: 'Returns', body: 'Returns are free within 14 days.' },
  { id: 'r2', title: 'Shipping', body: 'We ship in 3 working days.' },
  { id: 'r3', title: 'Ship abroad', body: 'Yes, we ship worldwide.' },
];

beforeEach(() => {
  sent.mockReset().mockResolvedValue({ ok: true });
  list.mockReset().mockResolvedValue({ ok: true, list: { items: ITEMS, canManage: true } });
  window.sessionStorage.clear();
});

const box = () => screen.getByTestId('composer-body') as HTMLTextAreaElement;
const frame = () => act(() => new Promise<void>((r) => requestAnimationFrame(() => r())));

describe('★★ "/" opens the prepared replies', () => {
  it('★ nothing is read before the first "/", and once after it', async () => {
    const user = userEvent.setup();
    show();
    await user.type(box(), 'Hello');
    expect(list).not.toHaveBeenCalled();
    expect(screen.queryByTestId('canned-menu')).toBeNull();
    await user.type(box(), ' /');
    await screen.findByTestId('canned-option-r1');
    await user.type(box(), 's');
    await user.keyboard('{Escape}');
    await user.type(box(), ' /');
    await screen.findByTestId('canned-option-r1');
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('★★ typing filters, Enter inserts in place of "/query" and sends nothing', async () => {
    const user = userEvent.setup();
    show();
    await user.type(box(), 'Hi /ship');
    await screen.findByTestId('canned-option-r2');
    expect(screen.queryByTestId('canned-option-r1')).toBeNull();
    expect(screen.getByTestId('canned-option-r2')).toHaveAttribute('aria-selected', 'true');
    await user.keyboard('{Enter}');
    await frame();
    expect(box()).toHaveValue('Hi We ship in 3 working days.');
    expect(sent).not.toHaveBeenCalled();
    expect(screen.queryByTestId('canned-menu')).toBeNull();
    expect(box()).toHaveFocus();
    expect(box().selectionStart).toBe('Hi We ship in 3 working days.'.length);
  });

  it('★ the arrows move the highlight, wrapping; the field names it', async () => {
    const user = userEvent.setup();
    show();
    await user.type(box(), '/ship');
    await screen.findByTestId('canned-option-r3');
    await user.keyboard('{ArrowDown}');
    expect(screen.getByTestId('canned-option-r3')).toHaveAttribute('aria-selected', 'true');
    expect(box().getAttribute('aria-activedescendant')).toBe(
      screen.getByTestId('canned-option-r3').id,
    );
    await user.keyboard('{ArrowDown}');
    expect(screen.getByTestId('canned-option-r2')).toHaveAttribute('aria-selected', 'true');
    await user.keyboard('{ArrowUp}');
    await user.keyboard('{Enter}');
    expect(box()).toHaveValue('Yes, we ship worldwide.');
    expect(sent).not.toHaveBeenCalled();
  });

  it('★ a press on an option inserts it', async () => {
    const user = userEvent.setup();
    show();
    await user.type(box(), '/');
    await user.click(await screen.findByTestId('canned-option-r1'));
    expect(box()).toHaveValue('Returns are free within 14 days.');
    expect(sent).not.toHaveBeenCalled();
  });

  it('★★ Esc closes the list for that "/" only, keeps the draft, and is not the inbox Esc', async () => {
    const user = userEvent.setup();
    const inboxEsc = vi.fn();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) inboxEsc();
    };
    window.addEventListener('keydown', onKey);
    show();
    await user.type(box(), 'Hi /ret');
    await screen.findByTestId('canned-menu');
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('canned-menu')).toBeNull();
    expect(box()).toHaveValue('Hi /ret');
    expect(inboxEsc).not.toHaveBeenCalled();
    await user.type(box(), 'urns');
    expect(screen.queryByTestId('canned-menu')).toBeNull();
    // Enter with the list closed is the ordinary send again.
    await user.keyboard('{Enter}');
    await waitFor(() => expect(sent).toHaveBeenCalledWith('c1', 'Hi /returns', undefined));
    window.removeEventListener('keydown', onKey);
  });

  it('★ no match: said, and Enter is the ordinary send', async () => {
    const user = userEvent.setup();
    show();
    await user.type(box(), '/zzz');
    expect(await screen.findByTestId('canned-none')).toHaveTextContent(
      'No prepared reply matches.',
    );
    await user.keyboard('{Enter}');
    await waitFor(() => expect(sent).toHaveBeenCalledWith('c1', '/zzz', undefined));
  });

  it('★ none yet', async () => {
    list.mockResolvedValue({ ok: true, list: { items: [], canManage: false } });
    const user = userEvent.setup();
    show();
    await user.type(box(), '/');
    expect(await screen.findByTestId('canned-none')).toHaveTextContent('No prepared replies yet.');
  });

  it('★ a failed read says so and retries on a press', async () => {
    list.mockResolvedValueOnce({ ok: false });
    const user = userEvent.setup();
    show();
    await user.type(box(), '/');
    await screen.findByTestId('canned-failed');
    await user.click(screen.getByTestId('canned-retry'));
    await screen.findByTestId('canned-option-r1');
    expect(list).toHaveBeenCalledTimes(2);
  });

  it('★★ on the phone Enter takes the reply too, and is a new line again once it closes', async () => {
    const user = userEvent.setup();
    show('phone');
    await user.type(box(), '/ret');
    await screen.findByTestId('canned-option-r1');
    await user.keyboard('{Enter}');
    expect(box()).toHaveValue('Returns are free within 14 days.');
    await user.keyboard('{Enter}');
    expect(box()).toHaveValue('Returns are free within 14 days.\n');
    expect(sent).not.toHaveBeenCalled();
  });

  it('the manage link goes to Knowledge’s section', async () => {
    const user = userEvent.setup();
    show();
    await user.type(box(), '/');
    expect(await screen.findByTestId('canned-manage')).toHaveAttribute(
      'href',
      '/studio/knowledge?section=canned',
    );
  });

  it('★★ no manage link without the write permission: an agent would land on "not permitted"', async () => {
    list.mockResolvedValue({ ok: true, list: { items: ITEMS, canManage: false } });
    const user = userEvent.setup();
    show();
    await user.type(box(), '/');
    await screen.findByTestId('canned-option-r1');
    expect(screen.queryByTestId('canned-manage')).toBeNull();
  });

  it('★ not offered before the route has said, nor after a failed read', async () => {
    let answer: (value: { ok: false }) => void = () => {};
    list.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const user = userEvent.setup();
    show();
    await user.type(box(), '/');
    await screen.findByTestId('canned-loading');
    expect(screen.queryByTestId('canned-manage')).toBeNull();
    answer({ ok: false });
    await screen.findByTestId('canned-failed');
    expect(screen.queryByTestId('canned-manage')).toBeNull();
  });

  it('★ a fill that replaces the text closes the list', async () => {
    const user = userEvent.setup();
    show();
    await user.type(box(), '/ret');
    await screen.findByTestId('canned-menu');
    act(() => {
      window.dispatchEvent(
        new CustomEvent(FILL_COMPOSER_EVENT, { detail: { text: 'Something else', select: false } }),
      );
    });
    expect(box()).toHaveValue('Something else');
    expect(screen.queryByTestId('canned-menu')).toBeNull();
  });
});
