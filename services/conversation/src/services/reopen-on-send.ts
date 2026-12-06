/**
 * A person writing into a CLOSED conversation reopens it (Omer, 2026-11-03).
 *
 * The worker never reopens a closed conversation on an inbound message (stale
 * assignment, handoff, bot state), so an agent's "היי" into a closed thread
 * used to stay there, and the customer's reply opened a NEW conversation the
 * bot took and the agent never saw. Now the person's send reopens it, takes
 * it (when nobody had it) and stops the bot; the reply finds it open.
 *
 * Only a signed-in person: not the system (internal key), and support mode
 * reopens without assigning the hidden support actor.
 */
import type { Prisma } from "@prisma/client";
import { prisma, publishEvent, recordHandover } from "@chatcenter/shared";
import { getIO } from "../lib/socket";
import * as messageService from "./message.service";

export interface SendingPrincipal { userId?: string; isInternal?: boolean; support?: unknown }

export function reopenOnSend(
  conversation: { status: string; assignedAgentId: string | null },
  user: SendingPrincipal | undefined | null,
): Prisma.ConversationUncheckedUpdateInput | null {
  if (conversation.status !== "CLOSED") return null;
  if (!user?.userId || user.isInternal || user.userId === "system") return null;
  return {
    status: "OPEN",
    closedAt: null,
    archivedAt: null,
    // A person drives it now: the same latch a takeover sets, so no bot answers the reply.
    handledBy: "human",
    isHandedOver: true,
    chatbotNodeId: null,
    chatbotFlowId: null,
    automationRunId: null,
    ...(conversation.assignedAgentId || user.support ? {} : { assignedAgentId: user.userId }),
  };
}

/**
 * Apply the reopen and tell every inbox, the way claim/release/close do
 * (conversation.service emitToTenant): conversation:updated with the full row
 * and its assignee, to the tenant room and the event bus. Without it the
 * sender and everyone else still see it closed until a refresh.
 */
export async function applyReopenOnSend(tenantId: string, conversationId: string, data: Prisma.ConversationUncheckedUpdateInput) {
  const updated = await prisma.conversation.update({
    where: { id: conversationId },
    data,
    include: { assignedAgent: { select: { id: true, name: true, email: true } } },
  });
  try { getIO()?.to(`tenant:${tenantId}`).emit("conversation:updated", updated); } catch { /* socket not ready */ }
  publishEvent({ event: "conversation:updated", tenantId, data: updated }).catch(() => {});
  return updated;
}

/** Sends that never reach the customer: they are not a person answering. */
const NOT_TO_CUSTOMER = new Set(["note", "internal_note", "internal", "system"]);

/** A signed-in person sending to the customer: not the system, not an internal caller, not a note. */
export function isPersonReply(user: SendingPrincipal | undefined | null, messageType?: string | null): boolean {
  if (!user?.userId || user.isInternal || user.userId === "system") return false;
  return !NOT_TO_CUSTOMER.has(String(messageType ?? "").toLowerCase());
}

/**
 * A person on the business side wrote to the customer: the AI stops in this
 * conversation until someone returns it (Omer, 2026-11-24).
 *
 * Prod Alea 2026-11-23: a team member answered from the inbox into an OPEN AI
 * conversation, nothing changed ownership (only a CLOSED one was taken, by
 * reopenOnSend), and the AI answered the customer's next five messages in the
 * middle of the person's conversation. Now every customer-facing send by a
 * person (text, template, file) moves the conversation to `human` through
 * recordHandover (one row, reason human_replied) and sets the isHandedOver
 * latch every AI entry point reads. A parked flow cursor is cleared too, or the
 * flow would answer the customer's next message over the person.
 *
 * The divider is the existing agent_claimed one ("{agentName} joined the
 * conversation"), shown only when the AI was driving. Support mode stops the
 * AI without naming the hidden support actor.
 *
 * Returns true when it took the conversation.
 */
export async function takeOverOnHumanReply(
  tenantId: string,
  conversation: { id: string; handledBy?: string | null; isHandedOver?: boolean | null; assignedAgentId?: string | null },
  user: SendingPrincipal | undefined | null,
  messageType?: string | null,
): Promise<boolean> {
  if (!isPersonReply(user, messageType)) return false;
  if (conversation.handledBy === "human" && conversation.isHandedOver) return false;
  try {
    return await takeOver(tenantId, conversation, user!);
  } catch (err: any) {
    // Never fail the person's send over the takeover; say it loudly instead.
    console.error(`[conversation] human_replied takeover failed conv=${conversation.id}:`, err?.message);
    return false;
  }
}

async function takeOver(
  tenantId: string,
  conversation: { id: string; handledBy?: string | null; isHandedOver?: boolean | null; assignedAgentId?: string | null },
  user: SendingPrincipal,
): Promise<boolean> {
  const aiWasDriving = !conversation.isHandedOver && !conversation.assignedAgentId;
  const data = { isHandedOver: true, chatbotFlowId: null, chatbotNodeId: null };
  try {
    await recordHandover({
      tenantId,
      conversationId: conversation.id,
      to: "human",
      actorUserId: user.support ? null : user.userId,
      reason: "human_replied",
      data,
    });
  } catch (err: any) {
    // The latch is what stops the AI; the history row is secondary. Never fail the person's send over it.
    console.error(`[conversation] human_replied handover failed conv=${conversation.id}, setting the latch directly:`, err?.message);
    await prisma.conversation.update({ where: { id: conversation.id }, data: { ...data, handledBy: "human" } });
  }
  if (aiWasDriving && !user.support) {
    const person = await prisma.user.findUnique({ where: { id: user.userId! }, select: { name: true } }).catch(() => null);
    await messageService.create({
      tenantId,
      conversationId: conversation.id,
      direction: "INBOUND",
      body: "",
      messageType: "system",
      senderName: "System",
      metadata: { systemEvent: "agent_claimed", agentName: person?.name || "Agent" },
    } as any).catch((err: any) => console.error("System message error (non-fatal):", err?.message));
  }
  const updated = await prisma.conversation.findFirst({
    where: { id: conversation.id, tenantId },
    include: { assignedAgent: { select: { id: true, name: true, email: true } } },
  }).catch(() => null);
  if (updated) {
    try { getIO()?.to(`tenant:${tenantId}`).emit("conversation:updated", updated); } catch { /* socket not ready */ }
    publishEvent({ event: "conversation:updated", tenantId, data: updated }).catch(() => {});
  }
  console.log(`[conversation] conv=${conversation.id} human_replied: a person wrote, the AI stops until it is returned`);
  return true;
}
