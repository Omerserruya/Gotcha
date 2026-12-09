import { act, render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import en from '@/i18n/messages/en/inbox.json';
import he from '@/i18n/messages/he/inbox.json';
import type { ConnectionState } from '@/realtime/transport';

import { ListLive } from './ListLive';
import { RECONNECTING_NOTE_MS } from './ReconnectingNote';

/**
 * ★★ THE INBOX SAYS WHEN IT IS NOT LIVE (prod, 08.12): a dropped socket left
 * the list still, and nothing on the screen said so. ListLive draws
 * "Reconnecting…" while the connection is coming back, after a moment.
 */
const router = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => router }));
const connection = vi.hoisted(() => ({ state: 'connected' as ConnectionState }));
vi.mock('@/realtime/realtime-provider', () => ({
  useRealtimeEvent: () => undefined,
  useRealtimeConnectionState: () => connection.state,
}));

const show = (locale: 'en' | 'he' = 'en') =>
  render(
    <NextIntlClientProvider
      locale={locale}
      messages={{ inbox: locale === 'en' ? en : he }}
      timeZone="UTC"
    >
      <ListLive openId={null} />
    </NextIntlClientProvider>,
  );
const as = (view: ReturnType<typeof show>, state: ConnectionState, locale: 'en' | 'he' = 'en') => {
  connection.state = state;
  view.rerender(
    <NextIntlClientProvider
      locale={locale}
      messages={{ inbox: locale === 'en' ? en : he }}
      timeZone="UTC"
    >
      <ListLive openId={null} />
    </NextIntlClientProvider>,
  );
};

beforeEach(() => {
  vi.useFakeTimers();
  connection.state = 'connected';
});
afterEach(() => {
  vi.useRealTimers();
});

describe('★★ "Reconnecting…" while the live connection is down', () => {
  it('connected: nothing drawn', () => {
    show();
    expect(screen.queryByTestId('inbox-reconnecting')).toBeNull();
  });

  it('★ a drop: nothing for a blip, then said; gone when it is back', () => {
    const view = show('he');
    as(view, 'reconnecting', 'he');
    act(() => vi.advanceTimersByTime(RECONNECTING_NOTE_MS - 100));
    expect(screen.queryByTestId('inbox-reconnecting')).toBeNull();
    act(() => vi.advanceTimersByTime(200));
    expect(screen.getByTestId('inbox-reconnecting').textContent).toBe('מתחברים מחדש…');
    expect(screen.getByRole('status')).toBe(screen.getByTestId('inbox-reconnecting'));
    as(view, 'connected', 'he');
    expect(screen.queryByTestId('inbox-reconnecting')).toBeNull();
  });

  it('a blip shorter than the wait draws nothing, and the next drop waits again', () => {
    const view = show();
    as(view, 'reconnecting');
    act(() => vi.advanceTimersByTime(500));
    as(view, 'connected');
    as(view, 'reconnecting');
    act(() => vi.advanceTimersByTime(RECONNECTING_NOTE_MS - 100));
    expect(screen.queryByTestId('inbox-reconnecting')).toBeNull();
  });

  it.each(['connecting', 'failed', 'idle'] as const)(
    '%s: not "reconnecting", nothing drawn',
    (state) => {
      const view = show();
      as(view, state);
      act(() => vi.advanceTimersByTime(RECONNECTING_NOTE_MS * 2));
      expect(screen.queryByTestId('inbox-reconnecting')).toBeNull();
    },
  );
});

/**
 * ★★ STOPPED (prod, 09.12): the tickets were refused even after the page renewed the session; nothing
 * more is tried. Said at once, with a reload.
 */
describe('★★ stopped: said at once, with a reload', () => {
  it('no wait, the words in both languages, and the button reloads the page', () => {
    const view = show();
    as(view, 'stopped');
    expect(screen.getByTestId('inbox-live-stopped')).toHaveTextContent(
      `${en.live.stopped} ${en.live.reload}`,
    );
    expect(screen.queryByTestId('inbox-reconnecting')).toBeNull();
    const reload = vi.fn();
    vi.stubGlobal('location', { ...window.location, reload });
    try {
      act(() => screen.getByRole('button', { name: en.live.reload }).click());
      expect(reload).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
    as(view, 'stopped', 'he');
    expect(screen.getByTestId('inbox-live-stopped')).toHaveTextContent(
      `${he.live.stopped} ${he.live.reload}`,
    );
  });
});
