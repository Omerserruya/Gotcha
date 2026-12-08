// Deep import: the pure rule, because this service's tests mock the barrel.
import { presentMediaUrl } from "@chatcenter/shared/src/lib/media-url";

type MediaCarrier = { id?: string; conversationId?: string | null; mediaUrl?: string | null };

/**
 * A message as it leaves this service: a stored "/api/uploads/<name>" becomes
 * the logged-in per-message media route, here and on its quoted message (which
 * is always in the same conversation). The DB keeps the stored value
 * (2026-10-10, uploads plan step 2); Meta CDN and other links pass through.
 */
export function presentMessageMedia<M extends MediaCarrier & { replyTo?: MediaCarrier | null }>(m: M): M {
  if (!m || typeof m !== "object") return m;
  return presentMessageEvents(presentMedia(m));
}

type EventCarrier = { metadata?: unknown; body?: string | null; mediaUrl?: string | null; fileName?: string | null };
/**
 * A reaction or a delete applied to this message (incoming-worker message-event.service, 2026-12-08, support gap 5):
 * top-level `deletedAt` (ISO or null) and `reactions` ([] by default, { emoji, direction, at }). A deleted message
 * leaves with no body, no media and no file name: the person deleted it. The row keeps them.
 */
export function presentMessageEvents<M extends EventCarrier>(m: M): M & { deletedAt: string | null; reactions: Array<{ emoji: string; direction: string; at: string }> } {
  const meta = (m.metadata && typeof m.metadata === "object" && !Array.isArray(m.metadata) ? m.metadata : {}) as Record<string, any>;
  const deletedAt = typeof meta.deletedAt === "string" ? meta.deletedAt : null;
  const reactions = Array.isArray(meta.reactions) ? meta.reactions.filter((r: any) => r && typeof r.emoji === "string") : [];
  return {
    ...m,
    deletedAt,
    reactions,
    ...(deletedAt ? { body: "", mediaUrl: null, fileName: null } : {}),
  };
}

function presentMedia<M extends MediaCarrier & { replyTo?: MediaCarrier | null }>(m: M): M {
  const conversationId = m.conversationId;
  const url = presentMediaUrl(m.mediaUrl, { conversationId, messageId: m.id });
  const reply = m.replyTo;
  const replyUrl = reply ? presentMediaUrl(reply.mediaUrl, { conversationId, messageId: reply.id }) : undefined;
  // Unchanged rows go out as the same object.
  if (url === m.mediaUrl && (!reply || replyUrl === reply.mediaUrl)) return m;
  return {
    ...m,
    mediaUrl: url,
    ...(reply && replyUrl !== reply.mediaUrl ? { replyTo: { ...reply, mediaUrl: replyUrl } } : {}),
  };
}

/**
 * A bus event relayed to sockets (incoming-worker's message:new) carries the
 * message with its stored "/api/uploads/..." path: present it here as every
 * read in this service does, so a live push never shows the old public path
 * (2026-10-10). Mutates the event's data in place; anything else untouched.
 */
export function presentRelayedMessage(data: unknown): void {
  if (!data || typeof data !== "object") return;
  const d = data as { message?: unknown };
  const msg = d.message as MediaCarrier | undefined;
  if (msg && typeof msg === "object") d.message = presentMessageMedia(msg);
}
