/**
 * A WhatsApp message Meta could not deliver to us (`type: "unsupported"`,
 * errors 131051 "Message type unknown" or 131060 "This message is
 * unavailable"). Meta sends no content at all, and the only record of it is
 * the placeholder body "[unsupported message]".
 *
 * Smoovee prod 2026-11-13 09:03: that placeholder reached the AI as if the
 * customer had typed it, and the bot answered "ההודעה נראית כ'לא נתמכת'",
 * our internal word, to a customer who had written "טרם".
 *
 * Now the AI never sees it. While no person owns the conversation, the
 * customer is asked once, gently and in their language, to send it again as
 * text. The reply is the system's (senderName "System"), so the next message
 * is still routed as the conversation's first answerable one.
 *
 * Not asked:
 *  - when no AI employee answers here (2026-12-01, prod GOTCHA: the owner runs the number from the WhatsApp Business
 *    app, no employee serves it, and prospects got this system line seven times; one wrote "הבנתי זה לא בן אדם
 *    אמיתי"). The same decision the reply path makes: the conversation is an active employee's and its routing still
 *    holds (processAIBot), or, for a new one, an active "who answers" automation for this channel or number hands it
 *    to an active employee (runAutomationsForEvent: triggerMatches, routingFallbackLast);
 *  - when a person on the business side wrote in the conversation (the inbox, the WhatsApp Business app, its away
 *    message): handover-greeting personWrote, plus the app's automatic echo;
 *  - an album: Meta announces it as unsupported and then delivers each
 *    picture as its own message (prod 2026-11-15 06:29), so nothing is lost;
 *  - any other unmodelled type (a reaction, a deleted message): there is
 *    nothing to resend;
 *  - a second time within ten minutes.
 */
import { prisma, outgoingMessageQueue, publishEvent } from "@chatcenter/shared";
import { personWrote } from "./handover-greeting.service";
import { AUTO_ECHO_SOURCE } from "./auto-echo.service";
import { routingWithdrawn } from "./routing-withdrawn.service";

export const RESEND_ASK = {
  he: "נראה שההודעה האחרונה לא הגיעה אלינו. אפשר לשלוח אותה שוב בטקסט?",
  en: "It looks like your last message did not reach us. Could you send it again as text?",
} as const;

export const RESEND_ASK_EVENT = "undeliverable_resend_ask";
export const RESEND_ASK_GAP_MS = 10 * 60_000;

/** What to do with an inbound message: null = an ordinary message. */
export function undeliverableAction(metadata: unknown): null | "ask" | "ignore" {
  const u = (metadata as any)?.unsupported;
  if (!u || typeof u !== "object") return null;
  if (u.providerType !== "unsupported") return "ignore";
  const kind = String(u.raw?.unsupported?.type ?? "").toLowerCase();
  return kind === "album" ? "ignore" : "ask";
}

export function resendAskLanguage(detectedLocale: string | null | undefined): "he" | "en" {
  return String(detectedLocale ?? "").toLowerCase().startsWith("en") ? "en" : "he";
}

export interface ResendConversation {
  id: string; tenantId: string; channel: string; channelAccountId?: string | null; status?: string | null;
  assignedAiAgentId?: string | null; assignedAgentId?: string | null; isHandedOver?: boolean | null; handledBy?: string | null;
}

/**
 * Does an AI employee answer this conversation? The reply path's own decision, read without running it:
 *  - it is an employee's already (handled by the AI), that employee is ACTIVE and the routing that gave it is still on
 *    (processAIBot: routingWithdrawn);
 *  - else an active "who answers new conversations" automation for this channel or number hands it to an ACTIVE
 *    employee (runAutomationsForEvent's triggerMatches and routingFallbackLast, the conversation_started trigger).
 */
export async function aiAnswersHere(c: ResendConversation, db: any = prisma): Promise<boolean> {
  const active = async (id: string | null | undefined) => !!id && !!(await db.aIAgent.findFirst({ where: { id, tenantId: c.tenantId, status: "ACTIVE" }, select: { id: true } }));
  if (c.assignedAiAgentId && (c.handledBy === "ai_agent" || c.handledBy === "awaiting_approval")) {
    return (await active(c.assignedAiAgentId)) && !(await routingWithdrawn(c as any, db));
  }
  const { triggerMatches, routingFallbackLast } = await import("./automation-runner.service");
  const flows: any[] = await db.chatbotFlow.findMany({
    where: { tenantId: c.tenantId, isActive: true, triggerType: "conversation_started" },
    orderBy: { activatedAt: "asc" },
    select: { id: true, triggerType: true, triggerConfig: true, nodes: true },
  });
  const matching = routingFallbackLast(flows.filter((f) => triggerMatches(f, { type: "conversation_started", channel: c.channel, message: "", channelAccountId: c.channelAccountId ?? null } as any)));
  for (const f of matching) {
    const agents = (Array.isArray(f.nodes) ? f.nodes : []).filter((n: any) => n?.type === "hand_to_ai" || n?.type === "run_skill").map((n: any) => String(n?.data?.aiAgentId ?? "").trim()).filter(Boolean);
    for (const id of agents) if (await active(id)) return true;
  }
  return false;
}

/** A person on the business side wrote in this conversation: personWrote, or the WhatsApp Business app's automatic echo. */
export async function personWroteIn(c: { id: string; tenantId: string }, db: any = prisma): Promise<boolean> {
  const outbound: any[] = await db.message.findMany({
    where: { tenantId: c.tenantId, conversationId: c.id, direction: "OUTBOUND" },
    select: { senderName: true, metadata: true, origin: true },
    orderBy: { createdAt: "desc" },
    take: 200,
  });
  return outbound.some((m) => personWrote(m) || (m.origin !== "HISTORICAL_IMPORT" && m.metadata?.source === AUTO_ECHO_SOURCE));
}

/**
 * True when the message was undeliverable and is fully handled here: the
 * worker then stops, and no automation, playbook or AI answers it.
 */
export async function handleUndeliverable(input: {
  tenantId: string;
  conversationId: string;
  channel: string;
  channelAccountId: string | null | undefined;
  recipientExternalId: string;
  metadata: unknown;
  detectedLocale: string | null | undefined;
  /** A person owns the conversation: nothing is sent, the message just sits in the inbox. */
  humanOwned: boolean;
  /** The conversation row, for who answers it. */
  conversation: ResendConversation;
}, deps: { aiAnswers?: typeof aiAnswersHere; personWrote?: typeof personWroteIn } = {}): Promise<boolean> {
  const action = undeliverableAction(input.metadata);
  if (!action) return false;
  if (action === "ignore" || input.humanOwned || !input.channelAccountId) {
    console.log(`[incoming-worker] undeliverable message conv=${input.conversationId} action=${action === "ignore" ? "ignore" : "none"} (no reply)`);
    return true;
  }
  // The system speaks for the AI only: never where no employee answers, never after a person wrote. A failed read
  // sends nothing (a missing ask is a quiet inbox message; a wrong one tells a prospect they talk to a machine).
  const why = await (async () => {
    if (await (deps.personWrote ?? personWroteIn)(input.conversation).catch(() => true)) return "a person wrote";
    if (!(await (deps.aiAnswers ?? aiAnswersHere)(input.conversation).catch(() => false))) return "no AI employee answers here";
    return null;
  })();
  if (why) {
    console.log(`[incoming-worker] undeliverable message conv=${input.conversationId} action=none (${why}; no reply)`);
    return true;
  }
  const recent = await prisma.message.findFirst({
    where: {
      conversationId: input.conversationId,
      direction: "OUTBOUND",
      createdAt: { gte: new Date(Date.now() - RESEND_ASK_GAP_MS) },
      metadata: { path: ["systemEvent"], equals: RESEND_ASK_EVENT },
    } as any,
    select: { id: true },
  });
  if (recent) {
    console.log(`[incoming-worker] undeliverable message conv=${input.conversationId}: asked already within 10 minutes`);
    return true;
  }
  const body = RESEND_ASK[resendAskLanguage(input.detectedLocale)];
  try {
    const reply = await prisma.message.create({
      data: {
        tenantId: input.tenantId, conversationId: input.conversationId, channel: input.channel as any,
        direction: "OUTBOUND", body, messageType: "text", senderName: "System", status: "PENDING",
        metadata: { systemEvent: RESEND_ASK_EVENT },
      } as any,
    });
    await prisma.conversation.update({ where: { id: input.conversationId }, data: { lastMessageAt: new Date() } });
    await outgoingMessageQueue.add("send", {
      tenantId: input.tenantId, conversationId: input.conversationId, channel: input.channel as any,
      channelAccountId: input.channelAccountId, recipientExternalId: input.recipientExternalId,
      body, messageType: "text", senderName: "System", messageId: reply.id,
    }, { attempts: 3, backoff: { type: "exponential", delay: 1000 } });
    await publishEvent({ event: "message:new", tenantId: input.tenantId, data: { message: reply, conversationId: input.conversationId } });
    console.log(`[incoming-worker] undeliverable message conv=${input.conversationId}: asked to resend as text`);
  } catch (err: any) {
    console.error(`[incoming-worker] resend ask failed conv=${input.conversationId}: ${err?.message}`);
  }
  return true;
}
