import {
  prisma,
  pushPendingInbound,
  requestCancel,
  looksUnfinished,
  v3CoalesceMs,
  v3TurnQueue,
  v3InflightKey,
  clearInboundInflight,
  type V3TurnJob,
} from "@chatcenter/shared";

/**
 * Reply engine v3: the inbound's way into the turn queue (2026-11-23, design doc component 3).
 *
 * Reached from processAIBot after every gate passed (the employee is active, nothing escalated), for a
 * v3 tenant (every tenant unless ENGINE_V3_EXCLUDE or ENGINE_V3_QUEUE_EXCLUDE names it). Instead of calling the AI inline:
 *
 * 1. The inbound joins the conversation's PENDING list. The next turn answers every pending inbound.
 * 2. A running turn is asked to stop (requestCancel). It stops only if it has no side effect yet; then it
 *    puts its inbounds back and the next turn answers them with this one. A committed turn finishes, and
 *    this inbound's own job runs a follow-up turn once the lock frees.
 * 3. One job per inbound (job id = the inbound's id, so a redelivery adds nothing). An inbound that looks
 *    unfinished (short, no question, no full stop), or one that arrives while others are pending, waits
 *    ENGINE_V3_COALESCE_MS (1 s) for a follow-up; a turn started by any job drains all of them.
 *
 * Returns true: the turn is taken (queued), as processAIBot's callers read it. A queue that cannot be
 * reached is thrown, so the inbound job fails and BullMQ retries it rather than leaving silence.
 */
export interface EnqueueV3Input {
  tenantId: string;
  conversationId: string;
  aiAgentId: string;
  /** The inbound this turn answers; null from a caller that has none (a flow's AI step): the newest inbound. */
  messageId: string | null;
  body: string;
  startSkillId?: string | null;
  /** The conversation's channel account and customer id: the key of its in-flight inbounds. */
  channelAccountId?: string | null;
  customerExternalId?: string | null;
}

export interface V3DispatchDeps {
  push: typeof pushPendingInbound;
  cancel: typeof requestCancel;
  add: (name: string, data: V3TurnJob, opts: Record<string, unknown>) => Promise<unknown>;
  newestInbound: (tenantId: string, conversationId: string) => Promise<string | null>;
  /** The inbounds since the conversation's last outbound, oldest first (a caller that named none). */
  unanswered: (tenantId: string, conversationId: string) => Promise<string[]>;
  now: () => number;
  coalesceMs: () => number;
  /** The inbound's provider id (its in-flight entry), or null. */
  externalIdOf: (tenantId: string, messageId: string) => Promise<string | null>;
  clearInflight: (key: string, member: string) => Promise<void>;
}

async function newestInbound(tenantId: string, conversationId: string): Promise<string | null> {
  const row = await prisma.message.findFirst({
    where: { tenantId, conversationId, direction: "INBOUND", messageType: { not: "system" } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { id: true },
  });
  return row?.id ?? null;
}

async function unanswered(tenantId: string, conversationId: string): Promise<string[]> {
  const lastOut = await prisma.message.findFirst({
    where: { tenantId, conversationId, direction: "OUTBOUND" },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { createdAt: true },
  });
  const rows = await prisma.message.findMany({
    where: { tenantId, conversationId, direction: "INBOUND", messageType: { not: "system" }, ...(lastOut ? { createdAt: { gt: lastOut.createdAt } } : {}) },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: UNANSWERED_MAX,
    select: { id: true },
  });
  return rows.map((r) => r.id).reverse();
}
/** At most this many unanswered inbounds join a turn a caller named no inbound for. */
export const UNANSWERED_MAX = 10;

async function externalIdOf(tenantId: string, messageId: string): Promise<string | null> {
  const row = await prisma.message.findFirst({ where: { id: messageId, tenantId }, select: { externalMessageId: true } });
  return row?.externalMessageId ?? null;
}

const defaults: V3DispatchDeps = {
  push: pushPendingInbound,
  cancel: requestCancel,
  add: (name, data, opts) => v3TurnQueue().add(name as any, data, opts as any),
  newestInbound,
  unanswered,
  now: () => Date.now(),
  coalesceMs: () => v3CoalesceMs(),
  externalIdOf,
  clearInflight: (key, member) => clearInboundInflight(key, member),
};

export async function enqueueV3Turn(input: EnqueueV3Input, deps: V3DispatchDeps = defaults): Promise<boolean> {
  const { tenantId, conversationId, aiAgentId } = input;
  const named = input.messageId ?? null;
  const messageId = named ?? (await deps.newestInbound(tenantId, conversationId));
  if (!messageId) {
    console.warn(`[v3] conv=${conversationId}: no inbound to answer, no turn`);
    return false;
  }
  // A caller that named no inbound (a flow's AI step) answers every inbound since the last reply, not only the newest
  // (2026-12-14, test org IG: text and photo in the same second, the flow's turn took only the photo; the text was never
  // pending). Each inbound's own dispatch may push it again; the turn reads each id once.
  const ids = named ? [messageId] : await deps.unanswered(tenantId, conversationId).then((x) => (x.length ? x : [messageId])).catch(() => [messageId]);
  let pending = 0;
  for (const id of ids) pending = await deps.push(conversationId, id);
  // It is pending now, so no longer in flight: its own turn must not wait for it.
  const inflightKey = input.channelAccountId && input.customerExternalId ? v3InflightKey(tenantId, input.channelAccountId, input.customerExternalId) : null;
  if (inflightKey) {
    const ext = await deps.externalIdOf(tenantId, messageId).catch(() => null);
    if (ext) await deps.clearInflight(inflightKey, ext).catch(() => undefined);
  }
  const running = await deps.cancel(conversationId);
  if (running !== "none") console.log(`[v3] conv=${conversationId}: a turn was running, ${running === "cancelled" ? "cancelled to answer both" : "committed, a follow-up turn answers this"}`);
  const wait = looksUnfinished(input.body) || pending > 1 ? deps.coalesceMs() : 0;
  const data: V3TurnJob = {
    tenantId,
    conversationId,
    aiAgentId,
    messageId,
    enqueuedAt: deps.now(),
    ...(inflightKey ? { inflightKey } : {}),
    ...(input.startSkillId ? { startSkillId: input.startSkillId } : {}),
  };
  await deps.add("turn", data, {
    // A named inbound's own job (a redelivery adds nothing). A turn for no named inbound has its own id: sharing the
    // newest inbound's id, that inbound's own job was dropped as a duplicate while this one ran (2026-12-14).
    jobId: named ? `v3-turn-${messageId}` : `v3-turn-${messageId}-unnamed`,
    delay: wait,
    attempts: 3,
    backoff: { type: "fixed", delay: 1000 },
    removeOnComplete: 1000,
    removeOnFail: 1000,
  });
  return true;
}
