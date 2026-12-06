/**
 * The team's hand-over alert held until the business opens (2026-11-29, Omer: the hand_to_ai step's "outside the
 * business hours: the bot keeps handling"). At a closed-hours hand-over the conversation is handed over and queued as
 * always; only the alerts (conversation.escalated, and conversation.assigned to the person it went to) wait. One
 * delayed job per conversation, at the next opening. When it runs it alerts only if nobody took the conversation in
 * the meantime: still handed over, not closed, and no person has written in it since the hand-over.
 */
import { prisma, idleConversationQueue } from "@chatcenter/shared";
import { emitEscalated, emitAssigned } from "./notifications-emit";

export const DEFERRED_ALERT_JOB = "deferred_alert";
export interface DeferredAlertJob {
  type: typeof DEFERRED_ALERT_JOB;
  tenantId: string;
  conversationId: string;
  handoverAt: string;
  escalation: { agentId?: string; reason: string; summary?: string } | null;
  assignedUserId: string | null;
  channel: string;
}
export const deferredAlertJobId = (conversationId: string) => `deferred-alert-${conversationId}`;

/**
 * When the hand-over's alerts wait (pure): the next opening, only for the step's "defer" while the business is closed
 * and has an opening ahead. Open, "handover", hours not set, or no opening in the coming week: null (alert now).
 */
export function heldAlertUntil(outsideHours: string | null | undefined, hours: { configured: boolean; open: boolean; nextOpening: Date | null } | null | undefined): Date | null {
  if (outsideHours !== "defer" || !hours || !hours.configured || hours.open) return null;
  return hours.nextOpening ?? null;
}

/** Queue the alert for the next opening. A second hand-over of the same conversation before it keeps the first. */
export async function scheduleDeferredAlert(i: { tenantId: string; conversationId: string; at: Date; handoverAt: Date; escalation: DeferredAlertJob["escalation"]; assignedUserId: string | null; channel: string }, queue: { add: (...a: any[]) => Promise<any> } = idleConversationQueue as any): Promise<void> {
  const data: DeferredAlertJob = {
    type: DEFERRED_ALERT_JOB, tenantId: i.tenantId, conversationId: i.conversationId, handoverAt: i.handoverAt.toISOString(),
    escalation: i.escalation, assignedUserId: i.assignedUserId, channel: i.channel,
  };
  const delay = Math.max(0, i.at.getTime() - Date.now());
  await queue.add(DEFERRED_ALERT_JOB, data, { delay, jobId: deferredAlertJobId(i.conversationId), removeOnComplete: 500, removeOnFail: 100, attempts: 3, backoff: { type: "exponential", delay: 5000 } });
  console.log(`[handover] alert held until ${i.at.toISOString()} conv=${i.conversationId}`);
}

/** A person's own message: an inbox send (an email sender name), or the business's own app. */
const byPerson = (m: { senderName?: string | null; metadata?: unknown }) =>
  String(m.senderName ?? "").includes("@") || (m.metadata as any)?.source === "whatsapp_business_app";

/** At the opening: the held alerts, unless a person took the conversation since. Returns what it did. */
export async function runDeferredAlert(job: DeferredAlertJob, db: any = prisma): Promise<"sent" | "dropped"> {
  const conv = await db.conversation.findFirst({ where: { id: job.conversationId, tenantId: job.tenantId }, select: { status: true, isHandedOver: true, assignedAgentId: true } });
  if (!conv || String(conv.status) === "CLOSED" || !conv.isHandedOver) return "dropped";
  const since = await db.message.findMany({
    where: { tenantId: job.tenantId, conversationId: job.conversationId, direction: "OUTBOUND", createdAt: { gt: new Date(job.handoverAt) } },
    select: { senderName: true, metadata: true }, take: 50,
  });
  if (since.some(byPerson)) return "dropped";
  if (job.assignedUserId && conv.assignedAgentId === job.assignedUserId) {
    emitAssigned({ tenantId: job.tenantId, conversationId: job.conversationId, userId: job.assignedUserId, channel: job.channel as any });
  }
  if (job.escalation) emitEscalated({ tenantId: job.tenantId, conversationId: job.conversationId, ...job.escalation });
  console.log(`[handover] held alert sent conv=${job.conversationId}`);
  return "sent";
}
