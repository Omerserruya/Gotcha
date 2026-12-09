/**
 * The satisfaction survey a person may send with the manual Close (Omer, 2026-12-09).
 *
 * The text is the business's own (idleAutomation.surveyMessage, switched on by surveyEnabled; auth
 * agents.ts). There was no CSAT sender before this (billing's "manager.auto_csat" is catalogued, not
 * built). Answers are not scored or stored: the customer's reply arrives as any message does.
 *
 * Sent the way a person's inbox reply is sent, before the close: on the website chat the row is the
 * delivery; elsewhere the outgoing worker sends it, inside the customer's reply window only (a person
 * writes: Meta's Human Agent window counts). Never fails the close: a skip says why.
 */
import { prisma, outgoingMessageQueue, readDurableSetting } from "@chatcenter/shared";
import * as messageService from "./message.service";
import { replyWindowRefusal } from "../lib/reply-window-gate";

export type SurveySkip = "not_configured" | "window_closed" | "no_channel";
export interface SurveyOutcome { surveySent: boolean; surveySkipped?: SurveySkip }

const BROWSER = new Set(["WEBCHAT", "SHOPIFY_LIVE_CHAT"]);

/** The survey text when it is on, else null. */
export async function surveyText(tenantId: string): Promise<string | null> {
  const raw = await readDurableSetting(tenantId, "idleAutomation").catch(() => null);
  if (!raw) return null;
  try {
    const v = JSON.parse(raw);
    const text = typeof v?.surveyMessage === "string" ? v.surveyMessage.trim() : "";
    return v?.surveyEnabled === true && text ? text : null;
  } catch {
    return null;
  }
}

export async function sendCloseSurvey(tenantId: string, conversationId: string, sender: { email?: string | null }, io?: any): Promise<SurveyOutcome> {
  const text = await surveyText(tenantId);
  if (!text) return { surveySent: false, surveySkipped: "not_configured" };
  const conv = await prisma.conversation.findFirst({
    where: { id: conversationId, tenantId },
    select: { id: true, tenantId: true, channel: true, channelAccountId: true, customerExternalId: true, channelAccount: { select: { id: true, isActive: true } } },
  });
  if (!conv) return { surveySent: false, surveySkipped: "no_channel" };
  const channel = String(conv.channel || "WHATSAPP");
  if (!conv.channelAccount || conv.channelAccount.isActive === false) return { surveySent: false, surveySkipped: "no_channel" };

  if (BROWSER.has(channel)) {
    const message = await messageService.create({
      tenantId, conversationId, direction: "OUTBOUND", body: text, messageType: "text", channel,
      senderName: sender.email ?? undefined, status: "SENT", metadata: { source: "close_survey" },
    } as any);
    if (io) io.to(`tenant:${tenantId}`).emit("message:new", { conversationId, message });
    return { surveySent: true };
  }

  if (await replyWindowRefusal(conv as any)) return { surveySent: false, surveySkipped: "window_closed" };
  const message = await messageService.create({
    tenantId, conversationId, direction: "OUTBOUND", body: text, messageType: "text",
    senderName: sender.email ?? undefined, metadata: { source: "close_survey" },
  } as any);
  await outgoingMessageQueue.add("send", {
    tenantId, conversationId, channel, channelAccountId: conv.channelAccountId!, recipientExternalId: conv.customerExternalId,
    body: text, messageType: "text", senderName: sender.email ?? undefined, humanAgent: true, messageId: message.id,
  } as any, { attempts: 3, backoff: { type: "exponential", delay: 1000 } });
  return { surveySent: true };
}
