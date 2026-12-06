/**
 * The first message from the person the AI handed a conversation to (2026-11-26, Omer via support, NE'A): the owner's
 * own text (HandoverPolicy.firstMessage, with {agentName} and {businessName}), sent as that person right after the
 * approved hand-over line, through the outbox.
 *
 *   - only when a person is assigned (a queue has no name for {agentName});
 *   - once per hand-over: none after this hand-over's moment already;
 *   - never when a person already wrote in the conversation (the inbox, an email sender; the WhatsApp Business app);
 *   - only inside the channel's free-form window (right after the customer's message it always is), never a template.
 * Sent under the person's display NAME with metadata.source "handover_greeting" and onBehalfOfUserId: the inbox shows
 * them, and nothing that counts a person's own reply (first reply time, a human takeover) counts this one.
 */
import { prisma, outgoingMessageQueue } from "@chatcenter/shared";
import { replyWindowFor, lastInboundAtForRecipient } from "@chatcenter/shared/src/lib/reply-window";
import { renderFirstMessage, type HandoverFirstMessage } from "@chatcenter/shared/src/lib/handover-assignment";

export const HANDOVER_GREETING_SOURCE = "handover_greeting";
export const GREETING_DELAY_MS = 3000;
export type GreetingOutcome = "sent" | "off" | "no_person" | "already_sent" | "person_wrote" | "outside_window" | "no_channel" | "empty";

/** A person on the business side wrote this outbound message: from the inbox (an email as the sender) or the WhatsApp Business app. */
export const personWrote = (m: { senderName?: string | null; metadata?: any; origin?: string | null }) =>
  m.origin !== "HISTORICAL_IMPORT" && ((typeof m.senderName === "string" && m.senderName.includes("@")) || m.metadata?.source === "whatsapp_business_app");

export async function sendHandoverGreeting(
  args: { tenantId: string; conversationId: string; assignedAgentId: string | null; firstMessage: HandoverFirstMessage | null; handoverAt: Date },
  deps: { db?: any; queue?: { add: (name: string, data: any, opts?: any) => Promise<unknown> }; now?: Date } = {},
): Promise<GreetingOutcome> {
  const db = deps.db ?? prisma;
  const queue = deps.queue ?? outgoingMessageQueue;
  const fm = args.firstMessage;
  if (!fm?.enabled) return "off";
  if (!fm.text.trim()) return "empty";
  if (!args.assignedAgentId) return "no_person";

  const conv = await db.conversation.findFirst({
    where: { id: args.conversationId, tenantId: args.tenantId },
    select: { id: true, channel: true, channelAccountId: true, customerExternalId: true, channelAccount: { select: { id: true, channel: true } } },
  });
  if (!conv?.channelAccount || !conv.customerExternalId) return "no_channel";

  const outbound = await db.message.findMany({
    where: { tenantId: args.tenantId, conversationId: args.conversationId, direction: "OUTBOUND" },
    select: { senderName: true, metadata: true, origin: true, createdAt: true },
    orderBy: { createdAt: "desc" },
    take: 200,
  });
  if (outbound.some((m: any) => m.metadata?.source === HANDOVER_GREETING_SOURCE && new Date(m.createdAt).getTime() >= args.handoverAt.getTime())) return "already_sent";
  if (outbound.some(personWrote)) return "person_wrote";

  const last = await lastInboundAtForRecipient({ tenantId: args.tenantId, channel: String(conv.channel), channelAccountId: conv.channelAccountId, customerExternalId: conv.customerExternalId }, db).catch(() => null);
  if (replyWindowFor(String(conv.channel), last, deps.now ?? new Date()).mode !== "free") return "outside_window";

  const [person, profile, tenant] = await Promise.all([
    db.user.findFirst({ where: { id: args.assignedAgentId, tenantId: args.tenantId }, select: { name: true } }),
    db.businessProfile.findUnique({ where: { tenantId: args.tenantId }, select: { organizationName: true } }).catch(() => null),
    db.tenant.findUnique({ where: { id: args.tenantId }, select: { name: true } }).catch(() => null),
  ]);
  const agentName = String(person?.name ?? "").trim().split(/\s+/)[0] ?? "";
  if (!agentName && /\{agentName\}/.test(fm.text)) return "no_person";
  const businessName = String(profile?.organizationName ?? tenant?.name ?? "").trim();
  const body = renderFirstMessage(fm.text, { agentName, businessName });
  if (!body) return "empty";

  const metadata = { source: HANDOVER_GREETING_SOURCE, onBehalfOfUserId: args.assignedAgentId };
  const message = await db.message.create({
    data: {
      tenantId: args.tenantId, conversationId: args.conversationId, direction: "OUTBOUND", body, messageType: "text",
      senderName: String(person?.name ?? agentName), status: "PENDING", metadata,
    },
  });
  await queue.add("send", {
    tenantId: args.tenantId, conversationId: args.conversationId, channel: conv.channelAccount.channel, channelAccountId: conv.channelAccount.id,
    recipientExternalId: conv.customerExternalId, body, messageType: "text", senderName: String(person?.name ?? agentName), messageId: message.id,
  // A few seconds after the hand-over line, so the two arrive in that order (both go through the outbox).
  }, { attempts: 3, backoff: { type: "exponential", delay: 1000 }, delay: GREETING_DELAY_MS });
  console.log(`[handover-greeting] sent conv=${args.conversationId} as=${args.assignedAgentId}`);
  return "sent";
}
