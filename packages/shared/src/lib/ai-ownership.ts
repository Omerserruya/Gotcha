/**
 * Is the conversation still the AI's to answer? (2026-11-24, the prod Alea bug: the AI answered in a
 * conversation a team member was handling from the inbox.)
 *
 * ONE rule for every place that is about to put an AI reply in front of the customer: the v3 turn (before
 * and after the brain), the v3 outbox right before the provider call, and the v2 pre-send check. Not the AI's:
 *   - the conversation is gone;
 *   - it was handed over to a person (isHandedOver);
 *   - a team member is assigned (assignedAgentId);
 *   - a person is handling it (handledBy "human"), e.g. a reply typed from the inbox or the phone;
 *   - it is hidden (relevanceHidden: personal, a notice, internal and the like).
 *
 * The rule is pure (aiNotOwnedReason). aiOwnershipNow reads the one row it needs and applies it; a read
 * that fails THROWS, so the caller's job retries rather than sending into a conversation it could not check.
 */
import { relevanceHidden } from "./relevance-hidden";

export type AiNotOwnedReason = "missing" | "handed_over" | "assigned" | "human" | "hidden";

export interface AiOwnershipRow {
  isHandedOver?: boolean | null;
  assignedAgentId?: string | null;
  handledBy?: string | null;
  relevanceCategory?: string | null;
  relevanceConfidence?: number | null;
  relevanceOverriddenBy?: string | null;
  channelAccount?: { relevanceFilterEnabled?: boolean | null } | null;
}

/** Pure. Null: the AI still owns it. Otherwise the first reason it does not, in the order above. */
export function aiNotOwnedReason(conv: AiOwnershipRow | null | undefined): AiNotOwnedReason | null {
  if (!conv) return "missing";
  if (conv.isHandedOver) return "handed_over";
  if (conv.assignedAgentId) return "assigned";
  if (conv.handledBy === "human") return "human";
  if (relevanceHidden(conv, conv.channelAccount?.relevanceFilterEnabled !== false)) return "hidden";
  return null;
}

/** Pure. True: the AI may still answer this conversation. */
export function aiStillOwns(conv: AiOwnershipRow | null | undefined): boolean {
  return aiNotOwnedReason(conv) === null;
}

/** The fields aiNotOwnedReason reads, as a Prisma select. */
export const AI_OWNERSHIP_SELECT = {
  isHandedOver: true,
  assignedAgentId: true,
  handledBy: true,
  relevanceCategory: true,
  relevanceConfidence: true,
  relevanceOverriddenBy: true,
  channelAccount: { select: { relevanceFilterEnabled: true } },
} as const;

/** Reads the conversation now and applies the rule. Throws when the read fails. */
export async function aiOwnershipNow(tenantId: string, conversationId: string, db?: any): Promise<AiNotOwnedReason | null> {
  db ??= (await import("./prisma")).prisma;
  const row = await db.conversation.findFirst({ where: { id: conversationId, tenantId }, select: AI_OWNERSHIP_SELECT });
  return aiNotOwnedReason(row);
}

/**
 * A reply the outbox did not send because the AI no longer owned the conversation (sendError.type).
 * The row stays in the database for the audit; the thread, any failed-message count and any failed-send
 * alert leave it out: it was never sent, so it is not a failure, and showing it invites a resend into a
 * conversation a person now has.
 */
export const AI_NOT_OWNER = "AI_NOT_OWNER";

/**
 * Prisma where for those rows. POSITIVE on purpose: a NOT on a JSON path is NULL for a row without
 * metadata, so it would drop every such row. Read the ids with this, then exclude them by id.
 */
export const AI_NOT_OWNER_WHERE = {
  status: "FAILED" as const,
  metadata: { path: ["sendError", "type"], equals: AI_NOT_OWNER },
};

/** Pure: the row is one the outbox gated. */
export function isAiNotOwnerRow(m: { status?: string | null; metadata?: unknown } | null | undefined): boolean {
  const type = (m?.metadata as { sendError?: { type?: unknown } } | null | undefined)?.sendError?.type;
  return String(m?.status ?? "").toUpperCase() === "FAILED" && type === AI_NOT_OWNER;
}
