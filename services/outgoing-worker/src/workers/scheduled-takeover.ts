import { prisma as defaultPrisma, recordHandover as defaultRecordHandover, publishEvent as defaultPublish } from "@chatcenter/shared";

/**
 * A person's scheduled message, sent now, is a person on the business side
 * writing to the customer: the AI stops in the conversation until it is
 * returned (Omer, 2026-11-24).
 *
 * The same rule as the inbox send (conversation service, reopen-on-send.ts
 * takeOverOnHumanReply), applied at the moment the message goes out, not when
 * it was scheduled: recordHandover to human with reason human_replied (the
 * person who scheduled it is the actor), the isHandedOver latch, the parked
 * flow cursor cleared, and the existing agent_claimed divider when the AI was
 * driving. A conversation already a person's is left alone. A failed history
 * write still sets the latch, and never stops the send.
 *
 * Only for a message a person wrote (writtenByPerson): what the AI or an
 * automation scheduled is the AI writing, not a person.
 */
export async function takeOverOnScheduledSend(
  args: { tenantId: string; conversationId: string; userId: string },
  deps: { db?: any; recordHandover?: typeof defaultRecordHandover; publishEvent?: typeof defaultPublish } = {},
): Promise<boolean> {
  try {
    const db = deps.db ?? defaultPrisma;
    const recordHandover = deps.recordHandover ?? defaultRecordHandover;
    const publishEvent = deps.publishEvent ?? defaultPublish;
    const conv = await db.conversation.findFirst({
      where: { id: args.conversationId, tenantId: args.tenantId },
      select: { id: true, handledBy: true, isHandedOver: true, assignedAgentId: true, channel: true },
    });
    if (!conv) return false;
    if (conv.handledBy === "human" && conv.isHandedOver) return false;
    const aiWasDriving = !conv.isHandedOver && !conv.assignedAgentId;
    const data = { isHandedOver: true, chatbotFlowId: null, chatbotNodeId: null };
    try {
      await recordHandover({ tenantId: args.tenantId, conversationId: conv.id, to: "human", actorUserId: args.userId, reason: "human_replied", data });
    } catch (err: any) {
      console.error(`[scheduled-worker] human_replied handover failed conv=${conv.id}, setting the latch directly:`, err?.message);
      await db.conversation.update({ where: { id: conv.id }, data: { ...data, handledBy: "human" } });
    }
    if (aiWasDriving) {
      const person = await db.user.findFirst({ where: { id: args.userId, tenantId: args.tenantId }, select: { name: true } }).catch(() => null);
      await db.message.create({
        data: {
          tenantId: args.tenantId,
          conversationId: conv.id,
          channel: conv.channel,
          direction: "INBOUND",
          body: "",
          messageType: "system",
          senderName: "System",
          status: "DELIVERED",
          metadata: { systemEvent: "agent_claimed", agentName: person?.name || "Agent" },
        },
      }).catch((err: any) => console.error("[scheduled-worker] takeover divider failed (non-fatal):", err?.message));
    }
    publishEvent({ event: "conversation:updated", tenantId: args.tenantId, data: { id: conv.id, handledBy: "human", isHandedOver: true } }).catch(() => {});
    console.log(`[scheduled-worker] conv=${conv.id} human_replied: a person's scheduled message went out, the AI stops until it is returned`);
    return true;
  } catch (err: any) {
    console.error(`[scheduled-worker] human_replied takeover failed conv=${args.conversationId}:`, err?.message);
    return false;
  }
}
