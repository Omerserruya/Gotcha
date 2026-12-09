/**
 * A reaction or a revoke is an event on an earlier message, not a message (2026-12-08, support gap 5, Omer-approved:
 * a revoke from the Business App landed as an outbound "[revoke message]" bubble, a reaction as an inbound "[reaction
 * message]" row). Applied to the message it names, on that row's metadata (no schema change):
 *   - revoke:   metadata.deletedAt (ISO, the event's time) and metadata.deletedBy (who deleted: INBOUND, OUTBOUND), and
 *               the content is ERASED (Omer 2026-12-09), both directions: body "", mediaUrl and fileName null, every
 *               metadata key that can carry content (eraseContentKeys), and the stored upload when no other message
 *               uses the same file. A quote of it is a link (replyToMessageId), so it shows nothing either;
 *   - reaction: metadata.reactions, the current state, one per side ({ emoji, direction, at }); a later one replaces
 *     it, and Meta's empty emoji removes it.
 * Nothing else happens: no row, no unread, no preview, no message:new, no AI reply, no automation. The inbox hears
 * message:updated { tenantId, conversationId, messageId, change, deletedAt, reactions }.
 *
 * When the named message is not stored (it predates GOTCHA, or arrives later), applyMessageEvent returns false and the
 * caller keeps today's row (its metadata.unsupported.raw still names the target), so nothing is lost.
 */
import fs from "fs";
import path from "path";
import { prisma, publishEvent, storedUploadName } from "@chatcenter/shared";

export type MessageEventInput = { kind: "reaction"; targetExternalId: string; emoji: string } | { kind: "revoke"; targetExternalId: string };
export interface MessageReaction { emoji: string; direction: "INBOUND" | "OUTBOUND"; at: string }

export interface MessageEventDeps {
  db?: any;
  publish?: typeof publishEvent;
  /** Removes a stored upload by its bare name (tests pass a fake). */
  removeUpload?: (name: string) => Promise<void>;
}

const UPLOADS_DIR = process.env.UPLOADS_DIR || path.resolve(process.cwd(), "uploads");
const defaultRemoveUpload = async (name: string) => { await fs.promises.unlink(path.join(UPLOADS_DIR, name)).catch(() => undefined); };

/** Metadata keys that can carry a deleted message's content: text, captions, media, quotes, raw payloads, cards. */
const CONTENT_KEY = /caption|text|body|raw|media|transcri|translat|preview|location|contact|interactive|template|button|quick|product|card|file|attachment|url|unsupported|quote|context|link|summary|ocr/i;
const KEEP_KEY = new Set(["deletedAt", "deletedBy", "reactions"]);

/** A revoked message's metadata: its markers and reactions, and nothing that carries what it said. Pure. */
export function eraseContentKeys(meta: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(meta)) if (KEEP_KEY.has(k) || !CONTENT_KEY.test(k)) out[k] = v;
  return out;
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
    select: { id: true, conversationId: true, metadata: true, mediaUrl: true },
    orderBy: { createdAt: "asc" },
  });
  if (!target) return false;
  const meta = (target.metadata && typeof target.metadata === "object" && !Array.isArray(target.metadata) ? target.metadata : {}) as Record<string, any>;
  let next: Record<string, any>;
  if (event.kind === "revoke") {
    // A second delivery of the same revoke keeps the first time.
    next = eraseContentKeys({ ...meta, deletedAt: meta.deletedAt ?? at, deletedBy: meta.deletedBy ?? direction });
    const storedMedia = target.mediaUrl as string | null;
    await db.message.update({ where: { id: target.id }, data: { metadata: next, body: "", mediaUrl: null, fileName: null } });
    // The stored copy goes too, unless another message points at the same file (a broadcast shares one upload).
    const name = storedUploadName(storedMedia);
    if (name) {
      // Tenant-scoped (the tenant guard refuses a count without tenantId, and the catch would keep every file).
      const others = await db.message.count({ where: { tenantId, mediaUrl: storedMedia, id: { not: target.id } } }).catch(() => 1);
      if (!others) await (deps.removeUpload ?? defaultRemoveUpload)(name).catch(() => undefined);
    }
  } else {
    next = { ...meta, reactions: nextReactions(meta.reactions, direction, event.emoji ?? "", at) };
    await db.message.update({ where: { id: target.id }, data: { metadata: next } });
  }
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
