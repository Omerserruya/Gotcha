/** visitorAiReplies (shared) for one conversation, with her latest message read here. Never throws: unreadable is true (today's behaviour). */
import { prisma, visitorAiReplies } from "@chatcenter/shared";

export const AI_REPLIES_SELECT = {
  handledBy: true, isHandedOver: true, assignedAgentId: true, assignedAiAgentId: true, chatbotNodeId: true, automationRunId: true,
} as const;

export async function aiRepliesFor(tenantId: string, conversation: { id: string } & Parameters<typeof visitorAiReplies>[0]): Promise<boolean> {
  try {
    const last = await prisma.message.findFirst({
      where: { tenantId, conversationId: conversation.id, direction: "INBOUND" },
      orderBy: { createdAt: "desc" },
      select: { createdAt: true },
    });
    return visitorAiReplies(conversation, last?.createdAt ?? null);
  } catch {
    return true;
  }
}
