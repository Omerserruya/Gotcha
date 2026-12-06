/**
 * The worker's producer onto the shared "notifications" BullMQ queue, consumed
 * by services/notifications (the same queue and event shape as
 * services/ai/src/services/notifications-emit.ts).
 *
 * Exists for one reason (2026-10-25): the worker's own handoffs (the AI failing,
 * AI units exhausted, the autonomy caps, an explicit request for a person) set
 * the conversation WAITING and told the customer a person would pick up, and
 * notified nobody. Only escalations decided inside an AI turn were announced.
 */
import { randomUUID } from "crypto";
import { Queue } from "bullmq";

const REDIS_URL = process.env.REDIS_URL || "redis://localhost:6379";

let q: Queue | null = null;

export function emitEscalated(input: {
  tenantId: string;
  conversationId: string;
  agentId?: string;
  reason: string;
  summary?: string;
}): void {
  setImmediate(() => {
    try {
      q ??= new Queue("notifications", { connection: { url: REDIS_URL } });
      const id = randomUUID();
      void q
        .add(
          "conversation.escalated",
          {
            id,
            type: "conversation.escalated",
            tenantId: input.tenantId,
            data: { reason: input.reason, summary: input.summary, source: "worker" },
            metadata: { conversationId: input.conversationId, agentId: input.agentId, timestamp: new Date().toISOString() },
          },
          { removeOnComplete: 1000, removeOnFail: 100, attempts: 5, backoff: { type: "exponential", delay: 2_000 }, jobId: `evt-${id}` },
        )
        .catch((err) => console.warn("[notifications.emit] failed:", err?.message));
    } catch (err: any) {
      console.warn("[notifications.emit] failed:", err?.message);
    }
  });
}

/**
 * "A conversation was assigned to you", the same event and shape the
 * conversation service sends on a transfer (conversation.assigned, assignedByName
 * "GOTCHA", the assignee in metadata.userId).
 *
 * For a NEW conversation the worker gives to a person while that person did not
 * just write in it (prod Alea 2026-11-23/24: a conversation the 24h owner-recent
 * rule made the owner's sat silent until morning; nobody was told). Not for a
 * takeover by the person's own phone reply: they know.
 */
export function emitAssigned(input: {
  tenantId: string;
  conversationId: string;
  userId: string;
  customerName?: string | null;
  channel?: string | null;
}): void {
  setImmediate(() => {
    try {
      q ??= new Queue("notifications", { connection: { url: REDIS_URL } });
      const id = randomUUID();
      void q
        .add(
          "system-event",
          {
            id,
            type: "conversation.assigned",
            tenantId: input.tenantId,
            data: { conversationId: input.conversationId, assignedByName: "GOTCHA", customerName: input.customerName ?? null, channel: input.channel ?? null },
            metadata: { conversationId: input.conversationId, userId: input.userId, timestamp: new Date().toISOString() },
          },
          { removeOnComplete: 1000, removeOnFail: 100, attempts: 5, backoff: { type: "exponential", delay: 2_000 }, jobId: `evt-${id}` },
        )
        .catch((err) => console.warn("[notifications.emit] failed:", err?.message));
    } catch (err: any) {
      console.warn("[notifications.emit] failed:", err?.message);
    }
  });
}
