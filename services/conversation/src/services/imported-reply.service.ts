/**
 * Replying from an imported conversation (2026-12-09, Omer).
 *
 * An imported WhatsApp thread is a record of something that ended, and stays read only: claim, reopen and the
 * conversation's own reply routes answer 404 on it. A reply from it goes to the customer's LIVE conversation on the same
 * number, exactly as "New message" sends (startOutbound): the open one is reused, or one is opened; the reply window
 * and the template rules apply as usual; the contact is found by the number, or made.
 */
import { prisma } from "@chatcenter/shared";
import { OutboundError, reachForAddress, startOutbound, type ReachOption, type Sender, type StartInput } from "./outbound-start.service";

interface Source { channelAccountId: string; address: string }

/** The imported conversation's number and customer, as the outbound start takes them. */
export async function importedSource(tenantId: string, conversationId: string): Promise<Source> {
  const conv = await prisma.conversation.findFirst({
    where: { id: conversationId, tenantId, origin: "HISTORICAL_IMPORT" },
    select: { channel: true, channelAccountId: true, customerExternalId: true },
  });
  if (!conv) {
    // A live conversation is answered in place (the inbox's own reply), not through here.
    const live = await prisma.conversation.findFirst({ where: { id: conversationId, tenantId }, select: { id: true } });
    throw live ? new OutboundError("NOT_IMPORTED", 409) : new OutboundError("CONVERSATION_NOT_FOUND", 404);
  }
  // The number it was imported from was removed (its conversations keep a null account).
  if (!conv.channelAccountId) throw new OutboundError("CHANNEL_ACCOUNT_GONE", 409);
  const ext = String(conv.customerExternalId ?? "").trim();
  if (!ext) throw new OutboundError("CONTACT_NOT_FOUND", 404);
  const address = String(conv.channel) === "WHATSAPP" ? `+${ext.replace(/^\+/, "")}` : ext;
  return { channelAccountId: conv.channelAccountId, address };
}

/** What a reply may be now (free text, a template only, nothing) and the live conversation it would continue. */
export async function reachFromImported(tenantId: string, conversationId: string, now = new Date()): Promise<ReachOption> {
  const src = await importedSource(tenantId, conversationId);
  return reachForAddress(tenantId, src.channelAccountId, src.address, now);
}

/** The send itself. The number and the customer always come from the imported conversation, never from the body. */
export async function replyFromImported(tenantId: string, sender: Sender, conversationId: string, input: Partial<StartInput>) {
  const src = await importedSource(tenantId, conversationId);
  return startOutbound(tenantId, sender, {
    messageType: input.messageType,
    body: input.body,
    templateId: input.templateId,
    variables: input.variables,
    subject: input.subject,
    newThread: input.newThread,
    requestId: input.requestId,
    channelAccountId: src.channelAccountId,
    address: src.address,
  });
}
