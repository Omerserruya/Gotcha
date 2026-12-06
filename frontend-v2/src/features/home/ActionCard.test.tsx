import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  actionBlockSchema,
  threadMessageSchema,
  type ActionBlock,
} from '@/api/contracts/assistant-threads';
import en from '@/i18n/messages/en/home.json';
import he from '@/i18n/messages/he/home.json';

const { decideAction, readAction } = vi.hoisted(() => ({
  decideAction: vi.fn(async (..._args: unknown[]): Promise<unknown> => {
    throw new Error('a test must say what the decision answers');
  }),
  readAction: vi.fn(async (..._args: unknown[]): Promise<unknown> => null),
}));
vi.mock('./action-decision', () => ({ decideAction, readAction, MAX_REPLY_TEXT: 4000 }));
vi.mock('@/i18n/navigation', () => ({
  Link: ({
    href,
    children,
    ...rest
  }: {
    href: string | { pathname: string; query?: Record<string, string> };
    children: ReactNode;
  }) => (
    <a
      href={
        typeof href === 'string'
          ? href
          : `${href.pathname}${href.query ? `?${new URLSearchParams(href.query)}` : ''}`
      }
      {...rest}
    >
      {children}
    </a>
  ),
}));

import { ActionCard, changeRows, resultHref, RUNNING_POLL_MS } from './ActionCard';

beforeEach(() => {
  decideAction.mockClear();
  readAction.mockReset();
  readAction.mockImplementation(async () => null);
});
afterEach(() => {
  vi.useRealTimers();
});

const block = (over: Record<string, unknown> = {}): ActionBlock =>
  actionBlockSchema.parse({
    type: 'action',
    actionId: 'a1',
    kind: 'add_rule',
    presentation: 'write',
    summary: 'Add a rule for Sari',
    details: {
      target: { type: 'rule', id: null, label: 'Sari' },
      before: null,
      after: [
        {
          key: 'rule',
          label: 'Rule',
          value: 'Never promise a delivery date before checking stock',
        },
      ],
    },
    state: 'proposed',
    ...over,
  });

const card = (action: ActionBlock, locale: 'en' | 'he' = 'en', where = true) =>
  render(
    <NextIntlClientProvider locale={locale} messages={{ home: locale === 'en' ? en : he }}>
      <ActionCard action={action} threadId={where ? 't1' : null} messageId={where ? 'm1' : null} />
    </NextIntlClientProvider>,
  );

describe('★★ the contract: an action block, read forgivingly', () => {
  it('reads Backend’s write block, a new item', () => {
    const b = block();
    expect(b.presentation).toBe('write');
    expect(b.details.before).toBeNull();
    expect(b.details.after).toHaveLength(1);
    expect(b.state).toBe('proposed');
  });

  it('★ a state it has no words for is "unknown"; a presentation it has no face for is "write"', () => {
    expect(block({ state: 'paused' }).state).toBe('unknown');
    expect(block({ state: undefined }).state).toBe('unknown');
    expect(block({ presentation: 'hologram' }).presentation).toBe('write');
  });

  it('★★ a path to elsewhere is dropped, never linked; an app path is kept', () => {
    const connect = block({
      presentation: 'connect',
      details: {
        target: { type: 'channel', slug: 'whatsapp', label: 'WhatsApp' },
        connectPath: '//evil.com',
      },
    });
    expect(connect.details.connectPath).toBeUndefined();
    expect(
      block({ presentation: 'connect', details: { connectPath: '/channels?connect=whatsapp' } })
        .details.connectPath,
    ).toBe('/channels?connect=whatsapp');
    // Absent paths: the block still reads.
    expect(
      block({ presentation: 'reply', details: { text: 'Hi' } }).details.conversationPath,
    ).toBeUndefined();
  });

  it('★ unreadable details: the card has fewer words, the block is kept', () => {
    const b = block({ details: 'nonsense' });
    expect(b.details.after).toEqual([]);
    expect(b.details.before).toBeNull();
  });

  it('★★ a message’s blocks are read three times: an action beside a chart is kept, neither rejects the other', () => {
    const message = threadMessageSchema.parse({
      id: 'm1',
      role: 'assistant',
      text: 'Here',
      status: 'done',
      blocks: [
        {
          type: 'action',
          actionId: 'a1',
          kind: 'add_rule',
          presentation: 'write',
          summary: 'x',
          state: 'proposed',
        },
        { type: 'mystery' },
        {
          type: 'read_result',
          kind: 'top_questions',
          title: 'Top questions',
          columns: [
            { key: 'q', label: 'Question', type: 'text' },
            { key: 'n', label: 'Times', type: 'number' },
          ],
          rows: [{ cells: { q: 'Where is my order?', n: 12 }, linkPath: '/inbox?conversation=c1' }],
          moreLinkPath: '/analytics',
        },
      ],
    });
    expect(message.actions.map((a) => a.actionId)).toEqual(['a1']);
    expect(message.blocks.map((b) => b.type)).toEqual(['read_result']);
    const read = message.blocks[0]!;
    expect(read.id).toBe('read:top_questions:Top questions');
    expect(read.deepLink).toBe('/analytics');
  });
});

describe('★★ write: what will change', () => {
  it('a new item: its fields, then לאשר / לא עכשיו', () => {
    card(block());
    expect(screen.getByTestId('action-title')).toHaveTextContent('Add a rule for Sari');
    expect(screen.getByTestId('action-new')).toHaveTextContent('Never promise a delivery date');
    expect(screen.getByTestId('action-confirm')).toHaveTextContent('Confirm');
    expect(screen.getByTestId('action-decline')).toHaveTextContent('Not now');
    expect(screen.queryByTestId('action-changes')).toBeNull();
  });

  it('★ an edit: before and after, one row per field, a removed one last', () => {
    expect(
      changeRows(
        [
          { key: 'sun', label: 'Sunday', value: '09:00-17:00' },
          { key: 'fri', label: 'Friday', value: '09:00-13:00' },
        ],
        [{ key: 'sun', label: 'Sunday', value: '09:00-18:00' }],
      ),
    ).toEqual([
      { key: 'sun', label: 'Sunday', before: '09:00-17:00', after: '09:00-18:00' },
      { key: 'fri', label: 'Friday', before: '09:00-13:00', after: null },
    ]);
    card(
      block({
        kind: 'set_business_hours',
        summary: 'Open until 18:00 on Sundays',
        details: {
          target: { type: 'business_hours', id: null, label: 'Business hours' },
          before: [{ key: 'sun', label: 'Sunday', value: '09:00-17:00' }],
          after: [{ key: 'sun', label: 'Sunday', value: '09:00-18:00' }],
        },
      }),
    );
    const table = screen.getByTestId('action-changes');
    expect(table).toHaveTextContent('Before');
    expect(table).toHaveTextContent('09:00-17:00');
    expect(table).toHaveTextContent('09:00-18:00');
  });

  it('★★ confirm posts the decision once and shows the result in the same card', async () => {
    decideAction.mockResolvedValueOnce({
      ok: true,
      block: block({
        state: 'done',
        result: { targetType: 'rule', targetId: 'r1', label: 'Stock rule' },
      }),
    });
    card(block());
    await userEvent.click(screen.getByTestId('action-confirm'));
    expect(decideAction).toHaveBeenCalledTimes(1);
    expect(decideAction).toHaveBeenCalledWith('t1', 'm1', 'a1', { decision: 'confirm' });
    expect(screen.getByTestId('action-status')).toHaveTextContent('Added.');
    expect(screen.getByTestId('action-result')).toHaveAttribute('href', '/studio/employees');
    expect(screen.getByTestId('action-result')).toHaveTextContent('Open: Stock rule');
    expect(screen.queryByTestId('action-confirm')).toBeNull();
  });

  it('★★ declined: the card stays, greyed, "Cancelled." (Omer)', async () => {
    decideAction.mockResolvedValueOnce({ ok: true, block: block({ state: 'declined' }) });
    card(block());
    await userEvent.click(screen.getByTestId('action-decline'));
    expect(decideAction).toHaveBeenCalledWith('t1', 'm1', 'a1', { decision: 'decline' });
    expect(screen.getByTestId('action-a1')).toHaveAttribute('data-state', 'declined');
    expect(screen.getByTestId('action-status')).toHaveTextContent('Cancelled.');
    expect(screen.queryByTestId('action-confirm')).toBeNull();
  });

  it('★ in Hebrew, in the approved words', () => {
    card(block({ state: 'declined' }), 'he');
    expect(screen.getByTestId('action-status')).toHaveTextContent('בוטל.');
  });

  it('★ in Hebrew, the buttons', () => {
    card(block(), 'he');
    expect(screen.getByTestId('action-confirm')).toHaveTextContent('לאשר');
    expect(screen.getByTestId('action-decline')).toHaveTextContent('לא עכשיו');
  });
});

describe('★★ refusals: the card shows what is true now', () => {
  it('★ 403: the buttons go, and it says why; nothing ran', async () => {
    decideAction.mockResolvedValueOnce({ ok: false, reason: 'forbidden', block: null });
    card(block());
    await userEvent.click(screen.getByTestId('action-confirm'));
    expect(screen.getByTestId('action-said')).toHaveTextContent(
      'You don’t have permission for this action.',
    );
    expect(screen.queryByTestId('action-confirm')).toBeNull();
  });

  it('★ 409 decided in another tab: the current block, from the re-read', async () => {
    decideAction.mockResolvedValueOnce({
      ok: false,
      reason: 'decided',
      block: block({ state: 'declined' }),
    });
    card(block());
    await userEvent.click(screen.getByTestId('action-confirm'));
    expect(screen.getByTestId('action-status')).toHaveTextContent('Cancelled.');
    expect(screen.getByTestId('action-said')).toHaveAttribute('data-said', 'decided');
  });

  it('★ a failed request keeps the buttons, to try again', async () => {
    decideAction.mockResolvedValueOnce({ ok: false, reason: 'failed', block: null });
    card(block());
    await userEvent.click(screen.getByTestId('action-confirm'));
    expect(screen.getByTestId('action-said')).toHaveTextContent(
      'We couldn’t save your decision. Try again.',
    );
    expect(screen.getByTestId('action-confirm')).toBeEnabled();
  });

  it('★ failed: the server’s reason, in our words where we have them', () => {
    card(
      block({
        presentation: 'reply',
        kind: 'reply_to_customer',
        state: 'failed',
        result: { reason: 'window_closed' },
      }),
    );
    expect(screen.getByTestId('action-status')).toHaveTextContent('We couldn’t finish this.');
    expect(screen.getByTestId('action-reason')).toHaveTextContent('more than 24 hours');
  });

  it('expired, and a state with no words: no buttons', () => {
    card(block({ state: 'expired' }));
    expect(screen.getByTestId('action-status')).toHaveTextContent('This suggestion has expired.');
    expect(screen.queryByTestId('action-confirm')).toBeNull();
  });

  it('★ unknown state: drawn, nothing offered', () => {
    card(block({ state: 'paused' }));
    expect(screen.getByTestId('action-title')).toBeInTheDocument();
    expect(screen.queryByTestId('action-confirm')).toBeNull();
    expect(screen.queryByTestId('action-status')).toBeNull();
  });

  it('with no thread to decide in, nothing is offered', () => {
    card(block(), 'en', false);
    expect(screen.queryByTestId('action-confirm')).toBeNull();
  });
});

describe('★★ reply: the exact message, to whom, the conversation', () => {
  const reply = (over: Record<string, unknown> = {}) =>
    block({
      kind: 'reply_to_customer',
      presentation: 'reply',
      summary: 'Reply to Dana',
      details: {
        conversationId: 'c1',
        customerName: 'Dana Levi',
        channel: 'WhatsApp',
        text: 'Your order left today.',
        conversationPath: '/inbox?c=c1',
      },
      ...over,
    });

  it('shows the words and the conversation', () => {
    card(reply());
    expect(screen.getByTestId('action-reply')).toHaveTextContent(
      'The message Dana Levi will get on WhatsApp:',
    );
    expect(screen.getByTestId('action-reply-text')).toHaveTextContent('Your order left today.');
    expect(screen.getByTestId('action-reply-open')).toHaveAttribute('href', '/inbox?c=c1');
  });

  it('★ confirmed unedited: no text is sent, the server’s own words go', async () => {
    decideAction.mockResolvedValueOnce({ ok: true, block: reply({ state: 'done' }) });
    card(reply());
    await userEvent.click(screen.getByTestId('action-confirm'));
    expect(decideAction).toHaveBeenCalledWith('t1', 'm1', 'a1', { decision: 'confirm' });
    expect(screen.getByTestId('action-status')).toHaveTextContent('Sent.');
  });

  it('★★ edited: the edited words are sent with the confirm', async () => {
    decideAction.mockResolvedValueOnce({ ok: true, block: reply({ state: 'done' }) });
    card(reply());
    await userEvent.click(screen.getByTestId('action-edit'));
    const draft = screen.getByTestId('action-reply-draft');
    await userEvent.clear(draft);
    await userEvent.type(draft, 'It left this morning.');
    await userEvent.click(screen.getByTestId('action-confirm'));
    expect(decideAction).toHaveBeenCalledWith('t1', 'm1', 'a1', {
      decision: 'confirm',
      text: 'It left this morning.',
    });
  });

  it('★ an emptied draft cannot be sent', async () => {
    card(reply());
    await userEvent.click(screen.getByTestId('action-edit'));
    await userEvent.clear(screen.getByTestId('action-reply-draft'));
    expect(screen.getByTestId('action-confirm')).toBeDisabled();
  });
});

describe('★★ connect: the app’s own connect screen, no decision posted', () => {
  const connect = block({
    kind: 'connect_channel',
    presentation: 'connect',
    summary: 'Connect WhatsApp',
    details: {
      target: { type: 'channel', slug: 'whatsapp', label: 'WhatsApp' },
      connectPath: '/channels?connect=whatsapp',
    },
  });

  it('"Connect now" goes there; there is no confirm', () => {
    card(connect);
    expect(screen.getByTestId('action-connect')).toHaveAttribute(
      'href',
      '/channels?connect=whatsapp',
    );
    expect(screen.getByTestId('action-connect')).toHaveTextContent('Connect now');
    expect(screen.queryByTestId('action-confirm')).toBeNull();
  });

  it('★ back in the tab: read again, and a connected block shows done', async () => {
    readAction.mockResolvedValueOnce(
      block({ ...connect, presentation: 'connect', state: 'done', details: connect.details }),
    );
    card(connect);
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(readAction).toHaveBeenCalledWith('t1', 'm1', 'a1');
    expect(screen.getByTestId('action-status')).toHaveTextContent('Connected.');
  });
});

describe('★★ destructive: the word typed exactly first', () => {
  const destructive = block({
    kind: 'delete_rule',
    presentation: 'destructive',
    summary: 'Delete the stock rule',
    confirmWord: 'מחיקה',
    details: { before: [{ key: 'rule', label: 'Rule', value: 'Stock first' }], after: [] },
  });

  it('★★ disabled until the word matches exactly (case and all); then sent with it', async () => {
    decideAction.mockResolvedValueOnce({ ok: true, block: { ...destructive, state: 'done' } });
    card(destructive);
    expect(screen.getByTestId('action-destructive-note')).toHaveTextContent(
      'This can’t be undone.',
    );
    expect(screen.getByTestId('action-confirm')).toBeDisabled();
    await userEvent.type(screen.getByTestId('action-typed'), 'מחיק');
    expect(screen.getByTestId('action-confirm')).toBeDisabled();
    await userEvent.type(screen.getByTestId('action-typed'), 'ה');
    expect(screen.getByTestId('action-confirm')).toBeEnabled();
    await userEvent.click(screen.getByTestId('action-confirm'));
    expect(decideAction).toHaveBeenCalledWith('t1', 'm1', 'a1', {
      decision: 'confirm',
      confirmText: 'מחיקה',
    });
  });

  it('★ no word from the server: it cannot be confirmed here', () => {
    card(block({ ...destructive, confirmWord: undefined, details: destructive.details }));
    expect(screen.getByTestId('action-confirm')).toBeDisabled();
    expect(screen.queryByTestId('action-typed')).toBeNull();
  });
});

describe('★★ a long action reads itself again until it is done', () => {
  it('learning: working words, then done, with no refresh', async () => {
    vi.useFakeTimers();
    const running = block({
      kind: 'learn_from_replies',
      summary: 'Learn from the team’s replies',
      details: { dateFrom: '2026-11-01', dateTo: '2026-11-28' },
      state: 'running',
    });
    readAction.mockResolvedValueOnce(running);
    readAction.mockResolvedValueOnce({
      ...running,
      state: 'done',
      result: { targetType: 'learning_run', targetId: 'lr1', label: '' },
    });
    card(running);
    expect(screen.getByTestId('action-status')).toHaveTextContent('Learning from the replies');
    expect(screen.getByTestId('action-range')).toHaveTextContent('Nov 1, 2026');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RUNNING_POLL_MS);
    });
    expect(screen.getByTestId('action-status')).toHaveTextContent('Learning from the replies');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RUNNING_POLL_MS);
    });
    expect(screen.getByTestId('action-status')).toHaveTextContent('Learning finished.');
    expect(screen.getByTestId('action-result')).toHaveAttribute('href', '/studio/learning');
  });
});

describe('resultHref', () => {
  it('by what was made; nothing for a reason or an unknown target', () => {
    expect(
      resultHref(block({ result: { targetType: 'knowledge_document', targetId: 'k', label: '' } })),
    ).toBe('/studio/knowledge');
    expect(
      resultHref(block({ result: { targetType: 'business_hours', targetId: 'h', label: '' } })),
    ).toBe('/settings/workspace');
    expect(resultHref(block({ result: { reason: 'x' } }))).toBeNull();
    // The server's own path first (Backend, 29.11); one to elsewhere is never a link.
    expect(
      resultHref(
        block({
          result: {
            targetType: 'channel',
            targetId: 'c',
            label: 'WhatsApp',
            linkPath: '/settings/channels',
          },
        }),
      ),
    ).toBe('/settings/channels');
    expect(
      resultHref(
        block({
          result: {
            targetType: 'knowledge_document',
            targetId: 'k',
            label: '',
            linkPath: '//evil.com',
          },
        }),
      ),
    ).toBe('/studio/knowledge');
    expect(
      resultHref(block({ result: { targetType: 'alien', targetId: 'z', label: '' } })),
    ).toBeNull();
  });
});
