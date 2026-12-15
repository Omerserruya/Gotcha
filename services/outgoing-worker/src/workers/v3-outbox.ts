import { randomUUID } from "crypto";
import { channelCardsOf, sendChannelCards } from "./channel-cards";
import type { Job } from "bullmq";
import { prisma, notificationsQueue, publishEvent, reportOperationalFailure, ERROR_CODES, aiOwnershipNow, AI_NOT_OWNER, type AiNotOwnedReason, type OutgoingMessageJob } from "@chatcenter/shared";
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
 * - The OWNERSHIP GATE (2026-11-24, the prod Alea bug): right before the provider call, the conversation is
 *   read again with the shared rule (aiOwnershipNow, the one the turn uses). A send can land up to about 30 s
 *   after the turn's last check (5 tries, backoff from 2 s); a team member who took over in that window must
 *   not get the AI's reply on top of theirs. Not the AI's: the row is marked FAILED with
 *   sendError.type AI_NOT_OWNER (not retryable), no alert (nothing failed), and the job returns "gated".
 *   The handoff line (metadata.escalation) is exempt: the handover it announces is what set those flags.
 * - The PRODUCT CARDS (2026-11-24): a reply's cards ride on its row (metadata.v3Cards) and are written only after
 *   this send delivered the text, so they pass the same ownership gate, in order after it. A gated, failed or
 *   missing reply writes none. They are taken off the row as they are written (v3CardsWritten: n), so a retry
 *   never writes them twice; a retry that finds the text already delivered writes cards still on the row only if
 *   the conversation is still the AI's.
 */

export type V3SendOutcome = "sent" | "duplicate" | "missing" | "retry" | "failed" | "gated";

export interface V3OutboxDeps {
  send: (job: Job<OutgoingMessageJob>) => Promise<void>;
  now: () => number;
  alert: (job: Job<OutgoingMessageJob>, reason: string) => Promise<void>;
  /** Null: the conversation is still the AI's. Throws when it cannot be read (the job retries). */
  owner: (tenantId: string, conversationId: string) => Promise<AiNotOwnedReason | null>;
  notSent: (job: Job<OutgoingMessageJob>, reason: AiNotOwnedReason) => Promise<void>;
  /** The reply's product cards, after its text was delivered. Defaults to writeV3Cards. */
  cards?: (job: Job<OutgoingMessageJob>, cards: V3Card[], rowMetadata: Record<string, unknown>) => Promise<number>;
}

export interface V3Card { messageType: string; body: string; metadata: Record<string, unknown> }

/** The cards still on a reply's row. */
export function pendingCards(metadata: unknown): V3Card[] {
  const c = (metadata as Record<string, unknown> | null)?.v3Cards;
  return Array.isArray(c) ? (c as any[]).filter((x) => x && typeof x.messageType === "string" && typeof x.body === "string") : [];
}

/**
 * The cards as v2 writes them (incoming-worker ai-bot.service: the structured follow-ups): one SENT row each, in
 * order, its realtime event. First taken off the reply's row, so no retry writes them again. A card that fails is
 * logged; it never undoes the reply.
 */
export async function writeV3Cards(job: Job<OutgoingMessageJob>, cards: V3Card[], rowMetadata: Record<string, unknown>): Promise<number> {
  const { tenantId, conversationId, messageId, turnId, channel } = job.data;
  const { v3Cards: _taken, ...rest } = rowMetadata ?? {};
  await prisma.message.update({ where: { id: messageId }, data: { metadata: { ...rest, v3CardsWritten: cards.length } as any } });
  let n = 0;
  for (const card of cards) {
    try {
      const row = await prisma.message.create({
        data: {
          tenantId,
          conversationId: conversationId as string,
          channel: channel as any,
          direction: "OUTBOUND",
          body: card.body,
          messageType: card.messageType,
          senderName: "AI Bot",
          status: "SENT",
          metadata: { ...(card.metadata ?? {}), engine: "v3", turnId: turnId ?? null, outboxId: messageId } as any,
        },
      });
      await prisma.conversation.update({ where: { id: conversationId as string }, data: { lastMessageAt: row.createdAt } });
      await publishEvent({ event: "message:new", tenantId, data: { message: row, conversationId, channel } });
      // Instagram and Messenger (2026-12-14, Backend-Team agreed): the row's carousel to the person, one try, never a
      // throw; a refusal marks only this row FAILED. A retry never gets here twice: the cards left the reply row above.
      const cc = channelCardsOf(card.metadata);
      if (cc) await sendChannelCards(job.data as any, row.id, cc);
      n++;
    } catch (err: any) {
      console.error(`[v3-outbox] turn=${turnId} outbox=${messageId}: a product card was not written:`, err?.message);
    }
  }
  return n;
}

const defaultDeps: V3OutboxDeps = {
  send: processOutgoingMessage,
  now: () => Date.now(),
  alert: alertV3SendFailed,
  owner: (tenantId, conversationId) => aiOwnershipNow(tenantId, conversationId, prisma),
  notSent: markV3NotSent,
};

export async function processV3Reply(job: Job<OutgoingMessageJob>, deps: V3OutboxDeps = defaultDeps): Promise<V3SendOutcome> {
  const { tenantId, conversationId, messageId, turnId } = job.data;
  const row = await prisma.message.findUnique({
    where: { id: messageId },
    select: { status: true, externalMessageId: true, createdAt: true, metadata: true },
  });
  if (!row) {
    console.warn(`[v3-outbox] turn=${turnId} outbox=${messageId}: the row is gone, nothing to send`);
    return "missing";
  }
  const cards = pendingCards(row.metadata);
  const writeCards = deps.cards ?? writeV3Cards;
  if (row.externalMessageId && row.status !== "FAILED") {
    console.log(`[v3-outbox] turn=${turnId} outbox=${messageId}: already delivered, not sent again`);
    // Delivered on an earlier try that stopped before its cards: they follow only while the AI still owns it.
    if (cards.length && conversationId && (await deps.owner(tenantId, conversationId).catch(() => "unreadable" as any)) === null) {
      await writeCards(job, cards, (row.metadata as Record<string, unknown>) ?? {}).catch((err: any) => console.error(`[v3-outbox] turn=${turnId} cards failed:`, err?.message));
    }
    return "duplicate";
  }

  const handoffLine = (row.metadata as Record<string, unknown> | null)?.escalation === true;
  if (conversationId && !handoffLine) {
    let reason: AiNotOwnedReason | null;
    try {
      reason = await deps.owner(tenantId, conversationId);
    } catch (err) {
      // Not checked is not sent. Before the last try BullMQ retries; on the last one it is a final failure.
      if (job.attemptsMade + 1 < (job.opts?.attempts ?? 1)) throw err;
      await deps.alert(job, `ownership read failed: ${String((err as any)?.message ?? err).slice(0, 160)}`);
      return "failed";
    }
    if (reason) {
      console.log(`[v3] outbox gated conv=${conversationId} reason=${reason} turn=${turnId} outbox=${messageId}`);
      await deps.notSent(job, reason);
      return "gated";
    }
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
    // The text is out, past the ownership gate: now its cards, in order after it.
    if (cards.length) {
      await writeCards(job, cards, (row.metadata as Record<string, unknown>) ?? {}).catch((err: any) => console.error(`[v3-outbox] turn=${turnId} cards failed:`, err?.message));
    }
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

/**
 * The reply the AI may no longer send: FAILED with sendError.type AI_NOT_OWNER and the reason. No alert and
 * no failure audit row. The row stays for the audit; the thread leaves it out (isAiNotOwnerRow), and the
 * status event lets an open inbox drop it at once.
 */
export async function markV3NotSent(job: Job<OutgoingMessageJob>, reason: AiNotOwnedReason): Promise<void> {
  const { tenantId, conversationId, messageId, channel, turnId } = job.data;
  const message = `Not sent: the AI no longer owns this conversation (${reason})`;
  const sendError = { channel, phase: "send", type: AI_NOT_OWNER, message, retryable: false, at: new Date().toISOString() };
  const existing = await prisma.message.findUnique({ where: { id: messageId }, select: { metadata: true } });
  const base = existing?.metadata && typeof existing.metadata === "object" ? (existing.metadata as Record<string, any>) : {};
  await prisma.message.update({
    where: { id: messageId },
    data: { status: "FAILED", errorMessage: message, metadata: { ...base, sendError, v3NotSent: { reason, turnId: turnId ?? null } } as any },
  });
  if (conversationId) {
    await publishEvent({
      event: "message:status",
      tenantId,
      data: { messageId, conversationId, status: "FAILED", externalMessageId: null, error: message, sendError },
    }).catch((err: any) => console.warn(`[v3-outbox] turn=${turnId} status event failed:`, err?.message));
  }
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
