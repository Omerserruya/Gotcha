/**
 * "None" hand-over, the owner's alert (Omer, 2026-12-09): on an account where nobody takes a hand-over, a customer who
 * asks for a person or reports a damaged item is still heard. The conversation is marked (a divider in the thread, at
 * the top of the inbox) and the existing hand-over alert goes out (conversation.escalated, to the account's handler or
 * the admins). Nobody is assigned, the AI keeps the conversation, and the customer is never promised a call back.
 * Once per kind per conversation within ALERT_WINDOW_MS: a customer asking three times is one alert.
 */
import { prisma, publishEvent, NO_PERSON_ALERT_EVENT, type NoPersonAlert } from "@chatcenter/shared";
import { emitEscalated } from "./notifications-emit";

export const ALERT_WINDOW_MS = 6 * 60 * 60_000;
export const NO_PERSON_REASON: Record<NoPersonAlert, string> = { asked_for_person: "no_person:asked_for_person", damaged_item: "no_person:damaged_item" };

export interface NoPersonAlertDeps {
  db: any;
  emit: typeof emitEscalated;
  publish: typeof publishEvent;
  now: () => number;
}
const live: NoPersonAlertDeps = { db: prisma, emit: emitEscalated, publish: publishEvent, now: () => Date.now() };

/** Marks and alerts; returns false when the same kind was already raised in the window (or the conversation is gone). */
export async function alertNoPerson(
  a: { tenantId: string; conversationId: string; kind: NoPersonAlert; aiAgentId?: string | null; engine: string },
  deps: Partial<NoPersonAlertDeps> = {},
): Promise<boolean> {
  const d = { ...live, ...deps };
  const conv = await d.db.conversation.findFirst({ where: { id: a.conversationId, tenantId: a.tenantId }, select: { channel: true } });
  if (!conv) return false;
  const since = new Date(d.now() - ALERT_WINDOW_MS);
  const recent = await d.db.message.findMany({
    where: { tenantId: a.tenantId, conversationId: a.conversationId, messageType: "system", createdAt: { gte: since }, metadata: { path: ["systemEvent"], equals: NO_PERSON_ALERT_EVENT } },
    select: { metadata: true },
    take: 20,
  });
  if (recent.some((m: any) => m?.metadata?.noPersonAlert === a.kind)) return false;
  const at = new Date(d.now());
  const row = await d.db.message.create({
    data: {
      tenantId: a.tenantId, conversationId: a.conversationId, channel: conv.channel, direction: "INBOUND", body: "", messageType: "system",
      senderName: "System", status: "DELIVERED", createdAt: at,
      metadata: { systemEvent: NO_PERSON_ALERT_EVENT, noPersonAlert: a.kind, engine: a.engine },
    },
  });
  await d.db.conversation.update({ where: { id: a.conversationId }, data: { lastMessageAt: at } }).catch(() => {});
  await d.publish({ event: "message:new", tenantId: a.tenantId, data: { message: row, conversationId: a.conversationId, channel: conv.channel } }).catch(() => {});
  await d.publish({ event: "conversation:updated", tenantId: a.tenantId, data: { id: a.conversationId, channel: conv.channel, lastMessageAt: at, noPersonAlert: a.kind } }).catch(() => {});
  d.emit({ tenantId: a.tenantId, conversationId: a.conversationId, agentId: a.aiAgentId ?? undefined, reason: NO_PERSON_REASON[a.kind] });
  await d.db.auditLog.create({
    data: { tenantId: a.tenantId, actorType: "ai", action: "ai.no_person_alert", targetType: "conversation", targetId: a.conversationId, metadata: { kind: a.kind, engine: a.engine } },
  }).catch((err: any) => console.warn(`[no-person-alert] audit failed conv=${a.conversationId}: ${err?.message ?? err}`));
  return true;
}
