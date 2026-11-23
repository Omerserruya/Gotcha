import { randomUUID } from "crypto";
import type { Job } from "bullmq";
import { prisma, notificationsQueue, reportOperationalFailure, ERROR_CODES, type OutgoingMessageJob } from "@chatcenter/shared";
import { processOutgoingMessage } from "./outgoing.worker";

/**
 * Reply engine v3: the outbox send (2026-11-23, design doc component 9).
 *
 * The turn never sends. It writes the reply as a PENDING outbound Message (the durable record) and enqueues
 * one "v3-reply" job per message, with a job id per turn and part (v3SendJobOptions: 5 tries, exponential).
 * This worker sends it through the one send path every producer uses (processOutgoingMessage: sanitizer,
 * reply window, threading, status event, sort key), and adds three things around it:
 *
 * - DEDUPE: a row that already has a provider id was delivered. A retry after a crash (the send landed, the
 *   job did not complete) skips it, so the customer never gets the same reply twice.
 * - The SEND ROW: on success, an append-only audit row "ai.reply_engine_v3_send" { turnId, stageMs.send,
 *   outboxId, providerMessageId, attempt }. stageMs.send runs from the outbox write to the provider's answer.
 *   Backend's "ai.reply_engine_v3" row joins it on turnId; neither row is ever updated.
 * - The ALERT on final failure: an error log, a Sentry operational failure, the admins' "tool.action_failed"
 *   notification (kind "reply_send") and an audit row "ai.reply_engine_v3_send_failed". Final is the last
 *   try, or a refusal the send path does not retry (the reply window closed, no channel account).
 */

export type V3SendOutcome = "sent" | "duplicate" | "missing" | "retry" | "failed";

export interface V3OutboxDeps {
  send: (job: Job<OutgoingMessageJob>) => Promise<void>;
  now: () => number;
  alert: (job: Job<OutgoingMessageJob>, reason: string) => Promise<void>;
}

const defaultDeps: V3OutboxDeps = {
  send: processOutgoingMessage,
  now: () => Date.now(),
  alert: alertV3SendFailed,
};

export async function processV3Reply(job: Job<OutgoingMessageJob>, deps: V3OutboxDeps = defaultDeps): Promise<V3SendOutcome> {
  const { tenantId, conversationId, messageId, turnId } = job.data;
  const row = await prisma.message.findUnique({
    where: { id: messageId },
    select: { status: true, externalMessageId: true, createdAt: true },
  });
  if (!row) {
    console.warn(`[v3-outbox] turn=${turnId} outbox=${messageId}: the row is gone, nothing to send`);
    return "missing";
  }
  if (row.externalMessageId && row.status !== "FAILED") {
    console.log(`[v3-outbox] turn=${turnId} outbox=${messageId}: already delivered, not sent again`);
    return "duplicate";
  }

  let thrown: unknown = null;
  try {
    await deps.send(job);
  } catch (err) {
    thrown = err;
  }

  const after = await prisma.message.findUnique({
    where: { id: messageId },
    select: { status: true, externalMessageId: true, errorMessage: true },
  });
  const attempt = job.attemptsMade + 1;

  if (after?.externalMessageId && after.status !== "FAILED") {
    await prisma.auditLog
      .create({
        data: {
          tenantId,
          actorType: "system",
          action: "ai.reply_engine_v3_send",
          targetType: "conversation",
          targetId: conversationId ?? "",
          metadata: {
            turnId: turnId ?? null,
            stageMs: { send: Math.max(0, deps.now() - new Date(row.createdAt).getTime()) },
            outboxId: messageId,
            providerMessageId: after.externalMessageId,
            attempt,
          },
        },
      })
      .catch((err: any) => console.warn(`[v3-outbox] turn=${turnId} send row failed:`, err?.message));
    return "sent";
  }

  const lastTry = attempt >= (job.opts?.attempts ?? 1);
  const reason = String(after?.errorMessage ?? (thrown as any)?.message ?? "send failed").slice(0, 200);
  if (thrown && !lastTry) {
    console.warn(`[v3-outbox] turn=${turnId} outbox=${messageId}: try ${attempt} failed, retrying: ${reason}`);
    throw thrown;
  }
  await deps.alert(job, reason);
  return "failed";
}

export async function alertV3SendFailed(job: Job<OutgoingMessageJob>, reason: string): Promise<void> {
  const { tenantId, conversationId, messageId, turnId, channel } = job.data;
  const attempts = job.attemptsMade + 1;
  console.error(`[v3-outbox] ALERT turn=${turnId} outbox=${messageId} channel=${channel}: the reply was NOT delivered after ${attempts} tries: ${reason}`);
  reportOperationalFailure({
    errorCode: ERROR_CODES.action_provider_failed,
    domain: "action",
    service: "outgoing-worker",
    provider: String(channel).toLowerCase(),
    context: { turnId: turnId ?? null, outboxId: messageId, conversationId, attempts, engine: "v3" },
  });
  await notificationsQueue
    .add(
      "system-event",
      {
        id: randomUUID(),
        type: "tool.action_failed",
        tenantId,
        data: { kind: "reply_send", tool: "reply", failure: "errored", reason },
        metadata: { conversationId, timestamp: new Date().toISOString() },
      },
      { removeOnComplete: 1000, removeOnFail: 100, attempts: 5, backoff: { type: "exponential", delay: 2_000 } },
    )
    .catch((err: any) => console.warn(`[v3-outbox] turn=${turnId} admin notification failed:`, err?.message));
  await prisma.auditLog
    .create({
      data: {
        tenantId,
        actorType: "system",
        action: "ai.reply_engine_v3_send_failed",
        targetType: "conversation",
        targetId: conversationId ?? "",
        metadata: { turnId: turnId ?? null, outboxId: messageId, attempts, reason },
      },
    })
    .catch((err: any) => console.warn(`[v3-outbox] turn=${turnId} failure row failed:`, err?.message));
}
