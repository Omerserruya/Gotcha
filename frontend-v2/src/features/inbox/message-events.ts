import type { InboxMessage, MessageReaction } from '@/api/contracts/inbox';

/**
 * A reaction or a delete in WhatsApp, as a row carries it - not a message.
 *
 * Since Backend 26c241e74 (08.12) an applied event is no row at all: the
 * message it names carries `deletedAt` / `reactions`. Rows from before it,
 * and events whose message is not stored, still arrive as rows:
 *   - `metadata.messageEvent` - a Business App echo (Backend's fallback);
 *   - `metadata.unsupported.raw.reaction` / `.revoke` - the customer's, as
 *     Meta sent it;
 *   - only the provider's type, or the adapter's filler body - an echo from
 *     before either: what happened, without whom it was done to.
 */
export type MessageEvent =
  | {
      readonly kind: 'reaction';
      readonly target: string | null;
      /** `''`: the reaction was removed. `null`: not known (an old echo). */
      readonly emoji: string | null;
    }
  | { readonly kind: 'revoke'; readonly target: string | null };

export function messageEventOf(message: InboxMessage): MessageEvent | null {
  const event = message.metadata?.messageEvent;
  if (event) {
    const target = event.targetExternalId?.trim() || null;
    return event.kind === 'reaction'
      ? { kind: 'reaction', target, emoji: event.emoji ?? null }
      : { kind: 'revoke', target };
  }
  const unsupported = message.metadata?.unsupported;
  const type = unsupported?.providerType?.trim() || null;
  const body = message.body.trim();
  if (type === 'reaction' || (type === null && body === '[reaction message]')) {
    const raw = unsupported?.raw?.reaction;
    return {
      kind: 'reaction',
      target: raw?.message_id?.trim() || null,
      emoji: raw ? (raw.emoji ?? '') : null,
    };
  }
  if (type === 'revoke' || (type === null && body === '[revoke message]')) {
    return {
      kind: 'revoke',
      target: unsupported?.raw?.revoke?.original_message_id?.trim() || null,
    };
  }
  return null;
}

/**
 * ★★ EVENTS ONTO THEIR MESSAGES (Omer, 08.12): a delete is drawn in place of
 * the message, a reaction on it - never as rows of their own.
 *
 * An event row whose message is on this page is folded onto it and leaves
 * the list: a delete sets `deletedAt`, a reaction sets that side's emoji (a
 * later one replaces it, a removed one clears it). The server's own state on
 * the message wins over an old row for the same side. A row whose message is
 * not here, or whose reaction is not known, stays - the stream says what it
 * can. Pure: the rows are copies.
 */
export function foldMessageEvents(messages: readonly InboxMessage[]): InboxMessage[] {
  const byExternal = new Map<string, string>();
  for (const m of messages) if (m.externalMessageId) byExternal.set(m.externalMessageId, m.id);

  const folded = new Set<string>();
  const deleted = new Map<string, string>();
  const sides = new Map<string, Map<MessageReaction['direction'], MessageReaction | null>>();
  for (const m of messages) {
    const event = messageEventOf(m);
    if (!event || event.target === null) continue;
    const targetId = byExternal.get(event.target);
    if (targetId === undefined || targetId === m.id) continue;
    if (event.kind === 'revoke') {
      deleted.set(targetId, m.createdAt);
    } else {
      if (event.emoji === null) continue;
      const side = sides.get(targetId) ?? new Map();
      side.set(
        m.direction,
        event.emoji === '' ? null : { emoji: event.emoji, direction: m.direction, at: m.createdAt },
      );
      sides.set(targetId, side);
    }
    folded.add(m.id);
  }

  return messages.flatMap((m) => {
    if (folded.has(m.id)) return [];
    const legacy = sides.get(m.id);
    const own = m.reactions ?? [];
    const reactions = legacy
      ? [
          ...own,
          ...[...legacy.values()].filter(
            (r): r is MessageReaction =>
              r !== null && !own.some((o) => o.direction === r.direction),
          ),
        ]
      : own;
    const deletedAt = m.deletedAt ?? deleted.get(m.id) ?? null;
    return [{ ...m, deletedAt, reactions }];
  });
}
