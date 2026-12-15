/**
 * Every attachment of a Messenger or Instagram DM, not only the first (2026-12-14, Instagram plan B0.2).
 *
 * Meta puts several photos sent together into one message: `attachments[]` with one entry per photo. The adapters
 * read `attachments[0]` and dropped the rest, so a customer who sent two photos of a product was answered about one.
 * Each attachment now becomes its own normalized message, the same way WhatsApp delivers them (one message per media):
 * the inbox renders one media row each, and the v3 dispatch coalesces a burst into one turn that sees them all.
 *
 * Ids: the first keeps the provider's mid (delivery receipts, quoted replies and dedupe all name it); the next ones are
 * "<mid>#2", "<mid>#3", stable across a webhook retry so the worker's idempotency check still holds.
 *
 * A text that came WITH attachments keeps its text row first. Only real media rides along with a text: a link
 * preview or template card ("share", "fallback", "template") attached to a text is the text's own decoration, and
 * reading it as a second message would answer the customer twice.
 *
 * Note for a future Meta unsend/reaction event: Meta names the bare mid, which is only the FIRST row. An unsend has to
 * remove "<mid>#n" too (the adapters emit no such event today, 2026-12-14).
 */
import type { MessageContent } from "./types";

/** The attachment types that are media the customer sent, as opposed to a card describing something else. */
const MEDIA_TYPES = new Set(["image", "video", "audio", "file"]);

/** At most this many rows from one message: Meta allows up to 10 photos in one send; anything beyond is noise. */
export const MAX_ATTACHMENTS = 10;

export function metaMessageContents(
  message: any,
  base: (message: any) => MessageContent,
  attachment: (attachment: any) => MessageContent,
): MessageContent[] {
  const atts: any[] = Array.isArray(message?.attachments) ? message.attachments.filter(Boolean) : [];
  if (message?.quick_reply || atts.length === 0) return [base(message)];
  if (message?.text) {
    const media = atts.filter((a) => MEDIA_TYPES.has(String(a?.type ?? ""))).slice(0, MAX_ATTACHMENTS - 1);
    return [base(message), ...media.map(attachment)];
  }
  return atts.slice(0, MAX_ATTACHMENTS).map(attachment);
}

/** The id of the n-th row (0-based) of a message whose provider id is `mid`. */
export function attachmentMessageId(mid: string, index: number): string {
  return index === 0 ? mid : `${mid}#${index + 1}`;
}

/**
 * For each normalized message id, the ids of the other rows split from the same provider message, on the first row
 * only ("m1" -> ["m1#2", "m1#3"]). Every other id maps to nothing. Used by the webhook to put `partIds` on the job.
 */
export function splitPartIds(ids: string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const id of ids) {
    const hash = id.lastIndexOf("#");
    if (hash <= 0 || !/^#\d+$/.test(id.slice(hash))) continue;
    const base = id.slice(0, hash);
    if (!ids.includes(base)) continue;
    out.set(base, [...(out.get(base) ?? []), id]);
  }
  return out;
}

/**
 * The members an inbound job marks in flight: its own id, then the other rows of the same provider message
 * (`partIds`, on the first row's job only), at most 10.
 */
export function inflightMembers(msg: { externalMessageId?: unknown; partIds?: unknown } | null | undefined): string[] {
  const own = typeof msg?.externalMessageId === "string" && msg.externalMessageId ? [msg.externalMessageId] : [];
  const parts = Array.isArray(msg?.partIds) ? (msg!.partIds as unknown[]).filter((id): id is string => typeof id === "string" && !!id) : [];
  return own.length ? [...own, ...parts.filter((id) => id !== own[0]).slice(0, MAX_ATTACHMENTS - 1)] : [];
}

/** A row after the first of a split provider message ("<mid>#2"...): not the customer's next answer to a flow. */
export function isSplitContinuation(externalMessageId: unknown): boolean {
  return typeof externalMessageId === "string" && /.#\d+$/.test(externalMessageId);
}
