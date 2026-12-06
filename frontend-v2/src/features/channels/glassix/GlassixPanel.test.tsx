import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { glassixViewSchema } from '@/api/contracts/glassix-import';
import messages from '@/i18n/messages/en/channels.json';

/* The server actions are mocked: nothing reaches Glassix or any workspace. */
const actions = vi.hoisted(() => ({
  checkGlassix: vi.fn(),
  startGlassix: vi.fn(),
  readGlassix: vi.fn(),
  resumeGlassix: vi.fn(),
}));
vi.mock('./glassix-actions', () => actions);
vi.mock('@/i18n/navigation', () => ({
  Link: ({
    href,
    children,
    prefetch: _prefetch,
    ...rest
  }: {
    href: { pathname: string; query?: Record<string, string> };
    children: ReactNode;
    prefetch?: boolean;
  }) => (
    <a href={`${href.pathname}?${new URLSearchParams(href.query)}`} {...rest}>
      {children}
    </a>
  ),
}));

import { GLASSIX_POLL_MS, GlassixPanel } from './GlassixPanel';
import type { GlassixPanelData } from './load-glassix';

const OPTIONS = { defaultMonths: 6, maxMonths: 24, running: null };
const view = (over: Record<string, unknown> = {}) =>
  glassixViewSchema.parse({
    id: 'gx1',
    phase: 'copying',
    percent: 40,
    windows: { total: 6, done: 2 },
    counts: { conversations: 80, messages: 2400 },
    ...over,
  });
const read = (
  over: Partial<Extract<GlassixPanelData, { kind: 'read' }>> = {},
): GlassixPanelData => ({
  kind: 'read',
  options: OPTIONS,
  owner: true,
  view: null,
  ...over,
});

function show(data: GlassixPanelData) {
  return render(
    <NextIntlClientProvider locale="en" timeZone="Asia/Jerusalem" messages={{ channels: messages }}>
      <GlassixPanel data={data} />
    </NextIntlClientProvider>,
  );
}

const type = (testId: string, value: string) =>
  fireEvent.change(
    screen.getByTestId(testId).querySelector('input') ?? screen.getByTestId(testId),
    {
      target: { value },
    },
  );
const fill = () => {
  type('glassix-workspace', 'acme');
  type('glassix-user', 'owner@acme.test');
  type('glassix-key', 'key-SECRET-1');
  type('glassix-secret', 'sec-SECRET-2');
};
const field = (testId: string) =>
  (screen.getByTestId(testId).querySelector('input') ??
    screen.getByTestId(testId)) as HTMLInputElement;

beforeEach(() => {
  Object.values(actions).forEach((fn) => fn.mockReset());
});
afterEach(() => {
  vi.useRealTimers();
});

describe('★★ who may start', () => {
  it('★ the owner: the four fields, the secret masked, where to find them, how far back, Check and Start', () => {
    show(read());
    expect(field('glassix-secret').type).toBe('password');
    expect(screen.getByText(/Settings, then Developers, then API keys/)).toBeTruthy();
    const months = screen.getByTestId('glassix-months') as HTMLSelectElement;
    expect(months.value).toBe('6');
    expect(months.options).toHaveLength(24);
    expect(screen.getByTestId('glassix-start')).toBeTruthy();
    expect(screen.getByTestId('glassix-check')).toBeTruthy();
  });

  it('★★ anyone else: no form, no Start - a line that it is the owner’s', () => {
    show(read({ owner: false }));
    expect(screen.queryByTestId('glassix-start')).toBeNull();
    expect(screen.queryByTestId('glassix-form-start')).toBeNull();
    expect(screen.getByTestId('glassix-owner-only')).toBeTruthy();
  });

  it('a 403 on the read says the same, never "couldn’t read"', () => {
    show({ kind: 'forbidden' });
    expect(screen.getByTestId('glassix-owner-only')).toBeTruthy();
    expect(screen.queryByTestId('glassix-unread')).toBeNull();
  });
});

describe('★★ the key never stays', () => {
  it('★★ Start clears the key and the secret, whatever the answer; the refusal is our words', async () => {
    actions.startGlassix.mockResolvedValueOnce({
      ok: false,
      reason: 'auth_failed',
      retryAfterSeconds: null,
    });
    show(read());
    fill();
    fireEvent.change(screen.getByTestId('glassix-months'), { target: { value: '12' } });
    fireEvent.click(screen.getByTestId('glassix-start'));
    await waitFor(() => expect(screen.getByTestId('glassix-refused')).toBeTruthy());
    expect(actions.startGlassix).toHaveBeenCalledWith(
      {
        workspace: 'acme',
        userName: 'owner@acme.test',
        apiKey: 'key-SECRET-1',
        apiSecret: 'sec-SECRET-2',
      },
      12,
    );
    expect(field('glassix-secret').value).toBe('');
    expect(field('glassix-key').value).toBe('');
    expect(field('glassix-workspace').value).toBe('acme');
    expect(screen.getByTestId('glassix-refused').textContent).toBe(
      messages.glassix.error.auth_failed,
    );
    expect(document.body.innerHTML).not.toContain('SECRET');
  });

  it('Check says how many users, and a wait in minutes when Glassix asks', async () => {
    actions.checkGlassix.mockResolvedValueOnce({ ok: true, users: 4 });
    show(read());
    fill();
    fireEvent.click(screen.getByTestId('glassix-check'));
    await waitFor(() =>
      expect(screen.getByTestId('glassix-checked').textContent).toBe(
        'The key works. 4 users in Glassix.',
      ),
    );
    actions.checkGlassix.mockResolvedValueOnce({
      ok: false,
      reason: 'rate_limited',
      retryAfterSeconds: 150,
    });
    fireEvent.click(screen.getByTestId('glassix-check'));
    await waitFor(() =>
      expect(screen.getByTestId('glassix-refused').textContent).toBe(
        'Glassix asked us to wait. Try again in 3 minutes.',
      ),
    );
  });

  it('Start and Check wait for all four fields', () => {
    show(read());
    type('glassix-workspace', 'acme');
    expect((screen.getByTestId('glassix-start') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId('glassix-check') as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('★★ a running import is its progress, not the form', () => {
  it('★★ copying: percent, months, so far, the pause, and that it can take hours to days', () => {
    show(
      read({
        view: view({ waitingUntil: '2026-12-06T12:30:00Z' }),
      }),
    );
    expect(screen.queryByTestId('glassix-form-start')).toBeNull();
    expect(screen.getByTestId('glassix-percent').textContent).toBe('40%');
    expect(screen.getByTestId('glassix-windows').textContent).toBe(
      '2 of 6 months copied, newest first',
    );
    expect(screen.getByTestId('glassix-so-far').textContent).toBe(
      '80 conversations and 2,400 messages so far',
    );
    expect(screen.getByTestId('glassix-waiting').textContent).toContain('14:30');
    expect(screen.getByTestId('glassix-slow').textContent).toContain(
      'from a few hours to several days',
    );
  });

  it('analyzing: no percent, no pause', () => {
    show(
      read({
        view: view({ phase: 'analyzing', percent: null, waitingUntil: '2026-12-06T12:30:00Z' }),
      }),
    );
    expect(screen.queryByTestId('glassix-percent')).toBeNull();
    expect(screen.queryByTestId('glassix-waiting')).toBeNull();
    expect(screen.getByTestId('glassix-progress').textContent).toContain(
      'Learning from the history',
    );
  });

  it('★ reads again every few seconds while it moves, and stops when it is ready', async () => {
    vi.useFakeTimers();
    actions.readGlassix.mockResolvedValueOnce({
      ok: true,
      view: view({ phase: 'ready', percent: 100, summary: { users: [] } }),
    });
    show(read({ view: view() }));
    expect(actions.readGlassix).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(GLASSIX_POLL_MS);
    });
    expect(actions.readGlassix).toHaveBeenCalledWith('gx1');
    expect(screen.getByTestId('glassix-summary')).toBeTruthy();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(GLASSIX_POLL_MS * 3);
    });
    expect(actions.readGlassix).toHaveBeenCalledTimes(1);
  });

  it('a stopped import is not read again', async () => {
    vi.useFakeTimers();
    show(
      read({ view: view({ phase: 'failed', failure: { code: 'copy_failed', resumable: true } }) }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(GLASSIX_POLL_MS * 3);
    });
    expect(actions.readGlassix).not.toHaveBeenCalled();
  });
});

describe('★★ a stopped import', () => {
  const failed = (code: string, resumable: boolean) =>
    view({
      phase: 'failed',
      failure: { code, resumable, reason: 'DRAFT-REASON from the backend' },
    });

  it('★★ says why from the code; the reason sentence is never shown', () => {
    show(read({ view: failed('auth_failed', true) }));
    expect(screen.getByTestId('glassix-failure-why').textContent).toBe(
      messages.glassix.failure.code.auth_failed,
    );
    expect(document.body.textContent).not.toContain('DRAFT-REASON');
  });

  it('★★ Continue only when it can be continued', () => {
    const { unmount } = show(read({ view: failed('copy_failed', true) }));
    expect(screen.getByTestId('glassix-resume')).toBeTruthy();
    expect(screen.getByTestId('glassix-replace-key')).toBeTruthy();
    unmount();
    show(read({ view: failed('copy_failed', false) }));
    expect(screen.queryByTestId('glassix-resume')).toBeNull();
    expect(screen.queryByTestId('glassix-replace-key')).toBeNull();
    expect(screen.getByTestId('glassix-start-over')).toBeTruthy();
  });

  it('★ not for someone who is not the owner', () => {
    show(read({ owner: false, view: failed('copy_failed', true) }));
    expect(screen.queryByTestId('glassix-resume')).toBeNull();
    expect(screen.queryByTestId('glassix-start-over')).toBeNull();
  });

  it('★ continue as is: no key sent; with a new key: the four fields, then cleared', async () => {
    actions.resumeGlassix.mockResolvedValue({
      ok: false,
      reason: 'auth_failed',
      retryAfterSeconds: null,
    });
    show(read({ view: failed('auth_failed', true) }));
    fireEvent.click(screen.getByTestId('glassix-resume'));
    await waitFor(() => expect(actions.resumeGlassix).toHaveBeenCalledWith('gx1', null));
    fireEvent.click(screen.getByTestId('glassix-replace-key'));
    fill();
    fireEvent.click(screen.getByTestId('glassix-resume-key'));
    await waitFor(() =>
      expect(actions.resumeGlassix).toHaveBeenLastCalledWith('gx1', {
        workspace: 'acme',
        userName: 'owner@acme.test',
        apiKey: 'key-SECRET-1',
        apiSecret: 'sec-SECRET-2',
      }),
    );
    await waitFor(() => expect(field('glassix-secret').value).toBe(''));
  });

  it('an unknown code reads as "stopped", never a guess', () => {
    show(read({ view: failed('disk_full', false) }));
    expect(screen.getByTestId('glassix-failure-why').textContent).toBe(
      messages.glassix.failure.code.unknown,
    );
  });
});

describe('★★ the summary', () => {
  it('★ counts, the team with an invite for anyone not here, quick replies, and what to set up by hand', () => {
    show(
      read({
        view: view({
          phase: 'ready',
          percent: 100,
          summary: {
            conversations: 80,
            messages: 2400,
            notes: 12,
            attachmentsFailed: 2,
            users: [
              { name: 'Noa', email: 'noa@acme.test', gotchaUserId: null },
              { name: 'Dan', email: 'dan@acme.test', gotchaUserId: 'u1' },
            ],
            cannedReplies: { count: 31, imported: false },
            manual: ['business_hours', 'whatsapp_number'],
          },
        }),
      }),
    );
    expect(screen.getByTestId('glassix-count-conversations').textContent).toBe('Conversations80');
    expect(screen.queryByTestId('glassix-count-tags')).toBeNull();
    expect(screen.getByTestId('glassix-attachments-failed').textContent).toBe(
      "2 attachments couldn't be copied.",
    );
    const invites = screen.getAllByTestId('glassix-invite');
    expect(invites).toHaveLength(1);
    expect(invites[0]!.getAttribute('href')).toBe('/settings/people?invite=1');
    expect(screen.getByTestId('glassix-canned').textContent).toContain('31 quick replies');
    expect(
      Array.from(screen.getByTestId('glassix-manual').querySelectorAll('li')).map(
        (li) => li.textContent,
      ),
    ).toEqual(['Connect your WhatsApp number', 'Set your business hours']);
    expect(screen.getByTestId('glassix-review').getAttribute('href')).toBe(
      '/settings/channels?panel=whatsapp&import=gx1&view=report',
    );
  });

  it('an unknown phase is said, not guessed', () => {
    show(read({ view: view({ phase: 'paused' }) }));
    expect(screen.getByTestId('glassix-unknown')).toBeTruthy();
    expect(screen.queryByTestId('glassix-form-start')).toBeNull();
  });
});
