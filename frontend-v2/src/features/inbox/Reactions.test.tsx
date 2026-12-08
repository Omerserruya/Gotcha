import { render, screen, within } from '@testing-library/react';
import { createFormatter, createTranslator } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

import { messageSchema, unsupportedType } from '@/api/contracts/inbox';
import en from '@/i18n/messages/en/inbox.json';
import he from '@/i18n/messages/he/inbox.json';
import { translate } from '@/realtime/events';

import { foldMessageEvents } from './message-events';
import { MessageStream } from './MessageStream';

/**
 * ★★ DELETES AND REACTIONS ON THE MESSAGES THEY NAME (Omer, 08.12).
 *
 * A message deleted in WhatsApp (by the customer, or in the Business App) is
 * drawn as "deleted" in its place, never as an outbound "[revoke message]". A
 * reaction is an emoji on the message it reacts to, never an inbound
 * "[reaction message]" bubble.
 *
 * Since Backend 26c241e74 the message carries it (`deletedAt`, `reactions`)
 * and the event is no row. Rows from before, and events whose message is not
 * stored, still arrive as rows: folded onto their message when it is on the
 * page, a thin line saying what happened when it is not.
 */
vi.mock('next-intl/server', () => ({
  getTranslations: async (namespace: 'inbox') =>
    createTranslator({ locale: 'en', messages: { inbox: en }, namespace }),
  getFormatter: async () => createFormatter({ locale: 'en', timeZone: 'Asia/Jerusalem' }),
}));

const message = (over: Record<string, unknown>) =>
  messageSchema.parse({
    id: 'm1',
    direction: 'INBOUND',
    body: '',
    messageType: 'text',
    createdAt: '2026-12-08T09:00:00.000Z',
    ...over,
  });

const target = (over: Record<string, unknown> = {}) =>
  message({
    id: 'm5',
    direction: 'OUTBOUND',
    body: 'Your order ships tomorrow',
    externalMessageId: 'wamid.5',
    ...over,
  });

/** A customer's reaction row as it landed before 26c241e74. */
const reactionRow = (emoji: string, to?: string, id = 'r1', at = '2026-12-08T09:05:00.000Z') =>
  message({
    id,
    createdAt: at,
    body: '[reaction message]',
    metadata: {
      unsupported: {
        providerType: 'reaction',
        raw: { reaction: { emoji, ...(to ? { message_id: to } : {}) } },
      },
    },
  });

/** A customer's delete row as it landed before 26c241e74. */
const revokeRow = (to?: string, id = 'v1') =>
  message({
    id,
    createdAt: '2026-12-08T09:06:00.000Z',
    body: '[revoke message]',
    metadata: {
      unsupported: {
        providerType: 'revoke',
        raw: { revoke: to ? { original_message_id: to } : {} },
      },
    },
  });

const stream = async (messages: unknown[]) =>
  render(await MessageStream({ messages: messages as never, channel: 'WHATSAPP' }));

const BRACKETS = /\[(reaction|revoke) message\]/;

describe('★★ deleted in WhatsApp: "deleted" in its place', () => {
  it('★★ the server says so (deletedAt): the note on its side with its time, nothing of what it was', async () => {
    await stream([
      target({
        deletedAt: '2026-12-08T09:10:00.000Z',
        body: '',
        mediaUrl: null,
      }),
    ]);
    const row = screen.getByTestId('message-m5');
    expect(row).toHaveAttribute('data-deleted');
    expect(row).toHaveAttribute('data-direction', 'OUTBOUND');
    expect(screen.getByTestId('deleted-m5')).toHaveTextContent('This message was deleted');
    expect(row.querySelector('time')).not.toBeNull();
    // No reply on a deleted message, and no delivery line.
    expect(within(row).queryByRole('button')).toBeNull();
  });

  it('★★ even if a body came with it, it is not shown', async () => {
    await stream([target({ deletedAt: '2026-12-08T09:10:00.000Z' })]);
    expect(screen.queryByText('Your order ships tomorrow')).toBeNull();
  });

  it('★★ an old delete row whose message is here: the message reads deleted, and the row is gone', async () => {
    await stream([target({ direction: 'INBOUND' }), revokeRow('wamid.5')]);
    expect(screen.getByTestId('deleted-m5')).toBeInTheDocument();
    expect(screen.queryByText('Your order ships tomorrow')).toBeNull();
    expect(screen.queryByTestId('revoke-v1')).toBeNull();
    expect(screen.queryByTestId('message-v1')).toBeNull();
    expect(document.body.textContent).not.toMatch(BRACKETS);
  });

  it('★ its message is not here: a line saying they deleted an earlier one', async () => {
    await stream([revokeRow('wamid.elsewhere')]);
    expect(screen.getByTestId('revoke-v1')).toHaveTextContent('They deleted an earlier message');
    expect(document.body.textContent).not.toMatch(BRACKETS);
  });

  it('★★ a Business App delete (echo) with no payload: "You deleted", never an outbound bubble', async () => {
    // Backend's fallback (metadata.messageEvent), and a row older than it (only the body).
    await stream([
      message({
        id: 'e1',
        direction: 'OUTBOUND',
        body: '[revoke message]',
        metadata: { messageEvent: { kind: 'revoke', targetExternalId: 'wamid.gone' } },
      }),
      message({ id: 'e2', direction: 'OUTBOUND', body: '[revoke message]' }),
    ]);
    expect(screen.getByTestId('revoke-e1')).toHaveTextContent('You deleted an earlier message');
    expect(screen.getByTestId('revoke-e2')).toHaveTextContent('You deleted an earlier message');
    expect(screen.queryByTestId('message-e1')).toBeNull();
    expect(document.body.textContent).not.toMatch(BRACKETS);
  });
});

describe('★★ a reaction: an emoji on the message it reacts to', () => {
  it('★★ the server says so (reactions): one pill per side, each said in words', async () => {
    await stream([
      target({
        reactions: [
          { emoji: '👍', direction: 'INBOUND', at: '2026-12-08T09:01:00.000Z' },
          { emoji: '❤️', direction: 'OUTBOUND', at: '2026-12-08T09:02:00.000Z' },
        ],
      }),
    ]);
    const pill = screen.getByTestId('reactions-m5');
    expect(pill).toHaveTextContent('👍❤️');
    expect(screen.getByRole('img', { name: 'They reacted 👍' })).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'You reacted ❤️' })).toBeInTheDocument();
    // On the message, and the message is still there.
    expect(screen.getByTestId('message-m5')).toContainElement(pill);
    expect(screen.getByText('Your order ships tomorrow')).toBeInTheDocument();
  });

  it('★★ an old reaction row whose message is here: on the message, and the row is gone', async () => {
    await stream([target(), reactionRow('👍', 'wamid.5')]);
    expect(screen.getByTestId('reactions-m5')).toHaveTextContent('👍');
    expect(screen.queryByTestId('reaction-r1')).toBeNull();
    expect(screen.queryByTestId('message-r1')).toBeNull();
    expect(document.body.textContent).not.toMatch(BRACKETS);
  });

  it('★ a later reaction replaces the earlier; a removed one clears it', async () => {
    await stream([
      target(),
      reactionRow('👍', 'wamid.5', 'r1', '2026-12-08T09:05:00.000Z'),
      reactionRow('😂', 'wamid.5', 'r2', '2026-12-08T09:06:00.000Z'),
    ]);
    expect(screen.getByTestId('reactions-m5')).toHaveTextContent(/^😂$/);
  });

  it('★ removed: no pill, and no line', async () => {
    await stream([
      target(),
      reactionRow('👍', 'wamid.5', 'r1', '2026-12-08T09:05:00.000Z'),
      reactionRow('', 'wamid.5', 'r2', '2026-12-08T09:06:00.000Z'),
    ]);
    expect(screen.queryByTestId('reactions-m5')).toBeNull();
    expect(screen.queryByTestId('reaction-r2')).toBeNull();
  });

  it('★ the server’s own reaction for a side wins over an old row for it', () => {
    const [m] = foldMessageEvents([
      target({
        reactions: [{ emoji: '🙏', direction: 'INBOUND', at: '2026-12-08T09:20:00.000Z' }],
      }),
      reactionRow('👍', 'wamid.5'),
    ]);
    expect(m!.reactions).toEqual([
      { emoji: '🙏', direction: 'INBOUND', at: '2026-12-08T09:20:00.000Z' },
    ]);
  });

  it('★ its message is not here: "reacted 👍 to an earlier message"; taken back is its own line', async () => {
    await stream([reactionRow('👍', 'wamid.elsewhere'), reactionRow('', 'wamid.elsewhere', 'r2')]);
    expect(screen.getByTestId('reaction-r1')).toHaveTextContent(
      'They reacted 👍 to an earlier message',
    );
    expect(screen.getByTestId('reaction-r2')).toHaveAttribute('data-kind', 'removed');
    expect(screen.getByTestId('reaction-r2')).toHaveTextContent('They took their reaction back');
  });

  it('★ a Business App reaction with no emoji known (an old echo): "You reacted to an earlier message"', async () => {
    await stream([message({ id: 'e3', direction: 'OUTBOUND', body: '[reaction message]' })]);
    expect(screen.getByTestId('reaction-e3')).toHaveTextContent(
      'You reacted to an earlier message',
    );
    expect(document.body.textContent).not.toMatch(BRACKETS);
  });
});

describe('★ a reaction whose emoji is not known, on a message that is here', () => {
  it('is not folded into an empty pill: the line stays', async () => {
    await stream([
      target(),
      message({
        id: 'e4',
        direction: 'OUTBOUND',
        body: '[reaction message]',
        metadata: { messageEvent: { kind: 'reaction', targetExternalId: 'wamid.5', emoji: null } },
      }),
    ]);
    expect(screen.queryByTestId('reactions-m5')).toBeNull();
    expect(screen.getByTestId('reaction-e4')).toHaveTextContent(
      'You reacted to an earlier message',
    );
  });
});

describe('★ the rest is untouched', () => {
  it('an edit is still only named; an ordinary message is a message', async () => {
    const edit = message({
      id: 'x1',
      body: '[edit message]',
      metadata: { unsupported: { providerType: 'edit' } },
    });
    expect(unsupportedType(edit)).toBe('edit');
    await stream([edit, message({ id: 'm9', body: 'Hello' })]);
    expect(screen.getByTestId('unsupported-x1')).toHaveTextContent(/can.t show.*edit/i);
    expect(screen.getByText('Hello')).toBeInTheDocument();
    expect(screen.queryByTestId('reactions-m9')).toBeNull();
    expect(screen.getByTestId('message-m9')).not.toHaveAttribute('data-deleted');
  });
});

describe('★ the contract', () => {
  it('reads deletedAt and reactions; an unreadable entry is left out, an unreadable list is none', () => {
    const m = message({
      deletedAt: '2026-12-08T09:10:00.000Z',
      reactions: [{ emoji: '👍', direction: 'INBOUND', at: 'x' }, { emoji: '' }, 7],
    });
    expect(m.deletedAt).toBe('2026-12-08T09:10:00.000Z');
    expect(m.reactions).toEqual([{ emoji: '👍', direction: 'INBOUND', at: 'x' }]);
    expect(message({ reactions: 'no' }).reactions).toBeUndefined();
  });

  it('★ a service without them adds no keys: no other parse moves', () => {
    const m = message({});
    expect('deletedAt' in m).toBe(false);
    expect('reactions' in m).toBe(false);
  });
});

describe('★★ a reply quoting a deleted message (Backend f51556d75)', () => {
  const reply = (replyTo: Record<string, unknown>) =>
    message({ id: 'm9', body: 'what about this?', replyToMessageId: 'm5', replyTo });

  it('★★ the quote says it was deleted, never an empty line', async () => {
    await stream([
      reply({ id: 'm5', body: '', direction: 'OUTBOUND', deletedAt: '2026-12-08T09:10:00.000Z' }),
    ]);
    expect(screen.getByTestId('quote-m9')).toHaveTextContent(en.stream.quote.kind.deleted);
    expect(screen.getByTestId('quote-m9')).not.toHaveTextContent(en.stream.quote.noText);
  });

  it('a quote not deleted reads as before; an older service sends no deletedAt', async () => {
    await stream([reply({ id: 'm5', body: 'Your order ships tomorrow', direction: 'OUTBOUND' })]);
    expect(screen.getByTestId('quote-m9')).toHaveTextContent('Your order ships tomorrow');
    expect(screen.getByTestId('quote-m9')).not.toHaveTextContent(en.stream.quote.kind.deleted);
  });
});

describe('★ live: message:updated re-reads the thread', () => {
  it('is translated with its conversation and message; unattributable is dropped', () => {
    expect(
      translate('message:updated', {
        data: { tenantId: 't1', conversationId: 'c1', messageId: 'm2', change: 'reactions' },
      }),
    ).toMatchObject({
      type: 'message.updated',
      tenantId: 't1',
      conversationId: 'c1',
      messageId: 'm2',
    });
    expect(
      translate('message:updated', { data: { conversationId: 'c1', messageId: 'm2' } }),
    ).toBeNull();
  });
});

describe('★★ both languages', () => {
  it('every sentence exists in en and he', () => {
    for (const messages of [en, he]) {
      const s = messages.stream;
      expect(s.deleted.length).toBeGreaterThan(0);
      for (const who of ['theirs', 'ours'] as const) {
        expect(s.deletedEarlier[who].length).toBeGreaterThan(0);
        for (const key of ['removedBy', 'someEarlier', 'toEarlierBy', 'on'] as const) {
          expect(s.reaction[key][who].length).toBeGreaterThan(0);
        }
      }
    }
  });
});
