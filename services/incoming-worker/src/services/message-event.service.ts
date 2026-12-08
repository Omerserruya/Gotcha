/**
 * A reaction or a revoke is an event on an earlier message, not a message (2026-12-08, support gap 5, Omer-approved:
 * a revoke from the Business App landed as an outbound "[revoke message]" bubble, a reaction as an inbound "[reaction
 * message]" row). Applied to the message it names, on that row's metadata (no schema change):
 *   - revoke:   metadata.deletedAt (ISO, the event's time) and metadata.deletedBy (who deleted: INBOUND, OUTBOUND);
 *   - reaction: metadata.reactions, the current state, one per side ({ emoji, direction, at }); a later one replaces
 *     it, and Meta's empty emoji removes it.
 * Nothing else happens: no row, no unread, no preview, no message:new, no AI reply, no automation. The inbox hears
 * message:updated { tenantId, conversationId, messageId, change, deletedAt, reactions }.
 *
 * When the named message is not stored (it predates GOTCHA, or arrives later), applyMessageEvent returns false and the
 * caller keeps today's row (its metadata.unsupported.raw still names the target), so nothing is lost.
 */
import { prisma, publishEvent } from "@chatcenter/shared";

export type MessageEventInput = { kind: "reaction"; targetExternalId: string; emoji: string } | { kind: "revoke"; targetExternalId: string };
export interface MessageReaction { emoji: string; direction: "INBOUND" | "OUTBOUND"; at: string }

export interface MessageEventDeps {
  db?: any;
  publish?: typeof publishEvent;
}

/** The reactions after one event: one per side, a later one replaces it, an empty emoji removes it. Pure. */
export function nextReactions(current: unknown, direction: "INBOUND" | "OUTBOUND", emoji: string, at: string): MessageReaction[] {
  const list = (Array.isArray(current) ? current : []).filter((r: any) => r && typeof r.emoji === "string" && (r.direction === "INBOUND" || r.direction === "OUTBOUND")) as MessageReaction[];
  const others = list.filter((r) => r.direction !== direction);
  return emoji.trim() ? [...others, { emoji, direction, at }] : others;
}

/** Apply a reaction or a revoke to the message it names. False when that message is not stored in this workspace. */
export async function applyMessageEvent(
  input: { tenantId: string; event: MessageEventInput; direction: "INBOUND" | "OUTBOUND"; at: string },
  deps: MessageEventDeps = {},
): Promise<boolean> {
  const db = deps.db ?? prisma;
  const publish = deps.publish ?? publishEvent;
  const { tenantId, event, direction, at } = input;
  if (!event?.targetExternalId) return false;
  const target = await db.message.findFirst({
    where: { tenantId, externalMessageId: event.targetExternalId },
    select: { id: true, conversationId: true, metadata: true },
    orderBy: { createdAt: "asc" },
  });
  if (!target) return false;
  const meta = (target.metadata && typeof target.metadata === "object" && !Array.isArray(target.metadata) ? target.metadata : {}) as Record<string, any>;
  let next: Record<string, any>;
  if (event.kind === "revoke") {
    // A second delivery of the same revoke keeps the first time.
    next = { ...meta, deletedAt: meta.deletedAt ?? at, deletedBy: meta.deletedBy ?? direction };
  } else {
    next = { ...meta, reactions: nextReactions(meta.reactions, direction, event.emoji ?? "", at) };
  }
  await db.message.update({ where: { id: target.id }, data: { metadata: next } });
  await publish({
    event: "message:updated",
    tenantId,
    data: {
      tenantId,
      conversationId: target.conversationId,
      messageId: target.id,
      change: event.kind === "revoke" ? "deleted" : "reactions",
      deletedAt: next.deletedAt ?? null,
      reactions: Array.isArray(next.reactions) ? next.reactions : [],
    },
  } as any).catch(() => undefined);
  // Ids only: a reaction's emoji and a deleted message's text are the customer's.
  console.log(`[message-event] ${event.kind} tenant=${tenantId} message=${target.id} by=${direction}`);
  return true;
}
