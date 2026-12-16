import axios from "axios";
import { alertNoPerson } from "../services/no-person-alert";
import { alertTeamQuestion, teamQuestionText } from "../services/team-question-alert";
import { LATE_MATCH_DELAY_MS, LATE_MATCH_JOB, lateMatchEnabled, runLateMatchJob, askLateMatch, liveLock, liveUnlock, type LateMatchJob } from "./v3-late-match";
import { isTransportFailure, UNREACHABLE_BACKOFF_MS } from "../lib/transport-failure";
import { DelayedError, type Job } from "bullmq";
import {
  prisma,
  createWorker,
  publishEvent,
  outgoingMessageQueue,
  getOutboundAdapter,
  getInternalServiceKey,
  describeNextOpening,
  aiOwnershipNow,
  V3_TURN_QUEUE,
  V3_SEND_JOB,
  V3_RENEW_EVERY_MS,
  V3_CANCEL_POLL_MS,
  v3SendJobOptions,
  v3TurnConcurrency,
  v3TenantCap,
  acquireTenantSlot,
  renewTenantSlot,
  releaseTenantSlot,
  acquireConversationLock,
  renewConversationLock,
  releaseConversationLock,
  drainPendingInbounds,
  restorePendingInbounds,
  newTurnId,
  createTurnRecord,
  setTurnStage,
  readTurnRecord,
  setActiveTurn,
  readActiveTurn,
  clearActiveTurn,
  markV3SideEffect,
  V3TurnCancelled,
  V3TurnHidden,
  countInboundInflight,
  v3InflightMaxMs,
  V3_INFLIGHT_RETRY_MS,
  v3TurnQueue,
  type V3TurnJob,
  readChannelHandovers,
  NO_PERSON_LINE,
  type NoPersonAlert,
  withOwnerHandoverMessage,
} from "@chatcenter/shared";
import { buildSendContext, escalateToHuman, getBusinessHoursState } from "../services/ai-bot.service";

/**
 * Reply engine v3: the turn worker (2026-11-23, design doc components 3, 4 and 9).
 *
 * Runs in incoming-worker's process, on its own queue ("v3-turns", ENGINE_V3_CONCURRENCY turns at once).
 * One job per inbound; a job that starts a turn answers every pending inbound of the conversation.
 *
 *   tenant slot (ENGINE_V3_TENANT_CAP) -> conversation lock -> drain the pending inbounds -> the turn record
 *   -> typing -> the brain (Backend's runV3Turn over HTTP, with an abort) -> handoff / approval / outbox
 *
 * - A slot or the lock is busy: the job goes back to delayed (no worker is held while it waits) and the
 *   wait is counted: stageMs.queue up to the first lock try, stageMs.lock from there to the lock.
 * - While the brain works the lock, the slot and the active pointer are renewed, and the turn's cancel flag
 *   is read every 200 ms. A newer inbound cancels a turn with no side effect: the HTTP call is aborted, the
 *   inbounds go back to the front of the pending list, and the newer job answers all of them.
 * - The turn never sends. The reply is written to the outbox (a PENDING Message) and outgoing-worker sends
 *   it; writing it is the turn's "send" side effect, refused if a cancel got there first.
 * - A process that dies mid-turn: its lock expires, BullMQ re-runs the stalled job, and the next turn on
 *   that conversation finds the dead turn's record and puts its inbounds back first.
 */

const AI_SERVICE_URL = process.env.AI_SERVICE_URL || "http://ai:4006";

/** The brain's wall clock, after which the turn is a failure and a person takes it (ENGINE_V3_TURN_TIMEOUT_MS). */
export function v3TurnTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.ENGINE_V3_TURN_TIMEOUT_MS);
  return Number.isInteger(n) && n >= 3000 && n <= 120_000 ? n : 25_000;
}

export const V3_SLOT_RETRY_MS = 250;
export const V3_LOCK_RETRY_MS = 200;

export interface V3BrainInput {
  tenantId: string;
  conversationId: string;
  aiAgentId: string;
  inboundIds: string[];
  turnId: string;
  closedHours?: { nextOpeningIso: string | null; timezone: string; nextOpeningText: { en: string; he: string } };
  pipelineMs: { queue: number; lock: number };
  startSkillId?: string;
}

export interface V3BrainResult {
  reply: string | null;
  claims?: unknown[];
  handoff: { reason: string; summary?: string } | null;
  /** A "none" account's suppressed hand-over the owner hears about (2026-12-09). */
  ownerAlert?: NoPersonAlert;
  /** The engine kept the conversation and asks the team one question (2026-12-15, Instagram-Team contract). */
  teamAsk?: string | { question?: string; text?: string } | null;
  actions?: Array<{ tool: string; status: "executed" | "pending_approval" | "refused" | "failed"; approvalRequestId?: string }>;
  card?: unknown;
  sideEffect?: boolean;
  auditId?: string | null;
  trace?: unknown;
  /** Product cards (a web chat or Shopify chat answer about products): sent after the reply, as v2 sends them. */
  structuredMessages?: Array<{ messageType: string; body: string; metadata: Record<string, unknown> }>;
  /** Options to tap after a narrowing question (web chat only; the engine checked them): stored on the reply's row. */
  quickReplies?: string[];
  /** The picture's match was late and is still running (2026-12-15, Instagram-Team): one follow-up job is scheduled. */
  lateMatch?: { pictureMessageId: string; cacheKey?: string } | null;
}

export class V3BrainAborted extends Error {
  constructor() {
    super("the v3 turn was aborted");
    this.name = "V3BrainAborted";
  }
}

/** POST /api/ai-bot/v3/turn (Backend's route). A 499 or an aborted request is V3BrainAborted. */
export async function callBrain(input: V3BrainInput, signal: AbortSignal): Promise<V3BrainResult> {
  try {
    const res = await axios.post(`${AI_SERVICE_URL}/api/ai-bot/v3/turn`, input, {
      headers: { "X-Internal-Key": getInternalServiceKey(), "Content-Type": "application/json" },
      signal,
      timeout: v3TurnTimeoutMs() + 5000,
    });
    return res.data as V3BrainResult;
  } catch (err: any) {
    if (signal.aborted || axios.isCancel(err) || err?.response?.status === 499 || err?.response?.data?.aborted) throw new V3BrainAborted();
    throw err;
  }
}

export type V3TurnOutcome =
  | { kind: "wait"; ms: number; lockWaitFrom?: number }
  | { kind: "retry" }
  /** The ai service was not reached: the inbounds are back, the job is tried again after ms (attempt counts from 1). */
  | { kind: "unreachable"; ms: number; attempt: number }
  | { kind: "nothing" }
  | { kind: "gated" }
  | { kind: "cancelled" }
  | { kind: "replied"; outboxId: string }
  | { kind: "handoff" }
  | { kind: "silent" }
  | { kind: "failed" };

export interface V3TurnEffects {
  brain: (input: V3BrainInput, signal: AbortSignal) => Promise<V3BrainResult>;
  /** The conversation is still the AI's to answer: not deleted, handed over, assigned or hidden. */
  stillOurs: (tenantId: string, conversationId: string) => Promise<boolean>;
  closedHours: (tenantId: string) => Promise<V3BrainInput["closedHours"] | undefined>;
  typing: (tenantId: string, conversationId: string, inboundIds: string[]) => Promise<void>;
  writeOutbox: (args: { tenantId: string; conversationId: string; turnId: string; body: string; metadata: Record<string, unknown>; part: number }) => Promise<string | null>;
  handoff: (args: { tenantId: string; conversationId: string; aiAgentId: string; turnId: string; case: string; summary?: string; customerLine?: string }) => Promise<void>;
  awaitingApproval: (tenantId: string, conversationId: string, turnId: string, actions: NonNullable<V3BrainResult["actions"]>) => Promise<void>;
  /** "None" account: mark the conversation and alert the owner (no-person-alert.ts). Optional for older test effects. */
  noPersonAlert?: (args: { tenantId: string; conversationId: string; kind: NoPersonAlert; aiAgentId?: string | null; engine: string }) => Promise<boolean>;
  /** The team question line and alert (team-question-alert.ts). Optional for older test effects. */
  teamQuestion?: (args: { tenantId: string; conversationId: string; question: string; aiAgentId?: string | null; engine: string }) => Promise<boolean>;
  /** The late-match follow-up (v3-late-match.ts): one delayed job per picture. Optional for older test effects. */
  scheduleLateMatch?: (job: LateMatchJob) => Promise<unknown>;
  now: () => number;
  timeoutMs: () => number;
  /** Aborted when the process is shutting down past its grace period. */
  shutdown?: AbortSignal;
}

/**
 * One job. Pure orchestration over the Redis state (lib/v3-turn) and the effects, so every branch is
 * testable without BullMQ, a database or the brain.
 */
export async function runV3TurnJob(data: V3TurnJob, fx: V3TurnEffects): Promise<V3TurnOutcome> {
  const { tenantId, conversationId, aiAgentId } = data;
  const turnId = newTurnId();

  // Another inbound of this customer is still on its way in (relevance, contact, automations): wait for it,
  // so a burst is answered once. Bounded from this job's enqueue; holds no slot and no lock while it waits.
  if (data.inflightKey && data.lockWaitFrom === undefined && fx.now() - data.enqueuedAt < v3InflightMaxMs()) {
    const inflight = await countInboundInflight(data.inflightKey, undefined, fx.now()).catch(() => 0);
    if (inflight > 0) return { kind: "wait", ms: V3_INFLIGHT_RETRY_MS };
  }

  const firstTry = data.lockWaitFrom ?? fx.now();

  if (!(await acquireTenantSlot(tenantId, turnId, v3TenantCap()))) {
    return { kind: "wait", ms: V3_SLOT_RETRY_MS, lockWaitFrom: data.lockWaitFrom };
  }
  let slotHeld = true;
  let lockHeld = false;
  let activeSet = false;
  const release = async () => {
    if (activeSet) await clearActiveTurn(conversationId, turnId).catch(() => undefined);
    if (lockHeld) await releaseConversationLock(conversationId, turnId).catch(() => undefined);
    if (slotHeld) await releaseTenantSlot(tenantId, turnId).catch(() => undefined);
    activeSet = lockHeld = slotHeld = false;
  };

  try {
    if (!(await acquireConversationLock(conversationId, turnId))) {
      return { kind: "wait", ms: V3_LOCK_RETRY_MS, lockWaitFrom: firstTry };
    }
    lockHeld = true;
    const started = fx.now();
    const pipelineMs = { queue: Math.max(0, firstTry - data.enqueuedAt), lock: Math.max(0, started - firstTry) };

    // A turn that died with its process: its inbounds were drained and never answered. They go first.
    const stale = await readActiveTurn(conversationId);
    if (stale && stale !== turnId) {
      const rec = await readTurnRecord(stale);
      if (rec && !["done", "cancelled", "failed", "outbox", "handoff"].includes(rec.stage)) {
        console.warn(`[v3] conv=${conversationId}: turn ${stale} died at "${rec.stage}", its ${rec.inboundIds.length} inbound(s) answered now`);
        await restorePendingInbounds(conversationId, rec.inboundIds);
        await setTurnStage(stale, "failed");
      }
    }

    const inboundIds = await drainPendingInbounds(conversationId);
    if (inboundIds.length === 0) return { kind: "nothing" };

    await createTurnRecord({ turnId, tenantId, conversationId, inboundIds });
    await setActiveTurn(conversationId, turnId);
    activeSet = true;

    if (!(await fx.stillOurs(tenantId, conversationId))) {
      await setTurnStage(turnId, "done");
      console.log(`[v3] turn=${turnId} conv=${conversationId}: no longer the AI's, no reply`);
      return { kind: "gated" };
    }

    void fx.typing(tenantId, conversationId, inboundIds).catch(() => undefined);
    await setTurnStage(turnId, "brain");

    const controller = new AbortController();
    let why: "superseded" | "timeout" | "shutdown" | null = null;
    const stop = (reason: typeof why) => {
      if (!why) why = reason;
      controller.abort();
    };
    const onShutdown = () => stop("shutdown");
    fx.shutdown?.addEventListener("abort", onShutdown);
    const timeout = setTimeout(() => stop("timeout"), fx.timeoutMs());
    const renew = setInterval(() => {
      void renewConversationLock(conversationId, turnId).catch(() => undefined);
      void renewTenantSlot(tenantId, turnId).catch(() => undefined);
      void setActiveTurn(conversationId, turnId).catch(() => undefined);
    }, V3_RENEW_EVERY_MS);
    const poll = setInterval(() => {
      void readTurnRecord(turnId)
        .then((rec) => {
          if (rec?.cancel) stop("superseded");
        })
        .catch(() => undefined);
    }, V3_CANCEL_POLL_MS);

    let result: V3BrainResult | null = null;
    let failure: unknown = null;
    try {
      const closedHours = await fx.closedHours(tenantId);
      result = await fx.brain(
        { tenantId, conversationId, aiAgentId, inboundIds, turnId, pipelineMs, ...(closedHours ? { closedHours } : {}), ...(data.startSkillId ? { startSkillId: data.startSkillId } : {}) },
        controller.signal,
      );
    } catch (err) {
      failure = err;
    } finally {
      clearTimeout(timeout);
      clearInterval(renew);
      clearInterval(poll);
      fx.shutdown?.removeEventListener("abort", onShutdown);
    }

    // Superseded (or the cancel landed as the brain answered): answer again with every inbound, unless the
    // turn already wrote something. Writing the reply is a side effect too, and refused after a cancel.
    const cancelled = why === "superseded" || (await readTurnRecord(turnId))?.cancel === true;
    if (cancelled || why === "shutdown") {
      const rec = await readTurnRecord(turnId);
      if (!rec?.sideEffect) {
        await restorePendingInbounds(conversationId, inboundIds);
        await setTurnStage(turnId, "cancelled");
        console.log(`[v3] turn=${turnId} conv=${conversationId}: ${why === "shutdown" ? "stopped by shutdown" : "superseded by a newer message"}, ${inboundIds.length} inbound(s) answered by the next turn`);
        return { kind: "cancelled" };
      }
    }

    if (failure || !result) {
      // ★ The brain answered "aborted" to a call this turn did not abort (dev 2026-11-23: a burst's second
      // turn got a 499 and the conversation was never answered). Never silence: with no side effect the
      // inbounds go back and the turn is tried once more; after that, or after a write, a person takes it.
      if (failure instanceof V3BrainAborted && why === null) {
        const rec = await readTurnRecord(turnId);
        // The brain stopped because the label came back hidden (its markV3SideEffect refused): silence.
        if (rec?.hidden) {
          await setTurnStage(turnId, "done");
          console.log(`[v3] turn=${turnId} conv=${conversationId}: labelled hidden while the brain worked, no reply`);
          return { kind: "gated" };
        }
        if (!rec?.sideEffect && (data.retries ?? 0) < 1) {
          await restorePendingInbounds(conversationId, inboundIds);
          await setTurnStage(turnId, "cancelled");
          console.warn(`[v3] turn=${turnId} conv=${conversationId}: the brain aborted a turn nobody cancelled, trying once more`);
          return { kind: "retry" };
        }
      }
      // ★ The ai service was not reached (2026-12-08, prod: ECONNREFUSED in the second ai was recreated, a person got
      // the conversation 0.26 s later): nothing was decided. With no side effect the inbounds go back and the job is
      // tried again after 2, 4, 8, 15, 30 s; a newer message meanwhile is answered with them by whichever turn runs
      // first. A person takes it only after that. A real error from the brain keeps the hand-over below.
      if (!(failure instanceof V3BrainAborted) && why === null && isTransportFailure(failure)) {
        const attempt = (data.unreachable ?? 0) + 1;
        const rec = await readTurnRecord(turnId);
        if (!rec?.sideEffect && attempt <= UNREACHABLE_BACKOFF_MS.length) {
          await restorePendingInbounds(conversationId, inboundIds);
          await setTurnStage(turnId, "cancelled");
          const ms = UNREACHABLE_BACKOFF_MS[attempt - 1];
          console.warn(`[v3] turn=${turnId} conv=${conversationId}: the brain was not reached (${String((failure as any)?.code ?? (failure as any)?.message ?? "").slice(0, 60)}), try ${attempt} of ${UNREACHABLE_BACKOFF_MS.length} in ${ms} ms`);
          return { kind: "unreachable", ms, attempt };
        }
      }
      if (failure instanceof V3BrainAborted && why === "shutdown") {
        // Stopped by shutdown after a write: the next process cannot redo it safely. A person takes it.
        console.warn(`[v3] turn=${turnId} conv=${conversationId}: stopped by shutdown after a side effect`);
      }
      console.error(`[v3] turn=${turnId} conv=${conversationId}: the brain failed (${why ?? (failure instanceof V3BrainAborted ? "aborted again" : (failure as any)?.message ?? "no result")}), handed to a person`);
      await setTurnStage(turnId, "handoff");
      await fx.handoff({
        tenantId,
        conversationId,
        aiAgentId,
        turnId,
        case: "ai_service_failure",
        summary: "The AI could not produce a reply (service error or timeout), so the conversation was handed to a human.",
      });
      return { kind: "failed" };
    }

    // The conversation may have been taken while the brain worked: a person's turn now.
    if (!(await fx.stillOurs(tenantId, conversationId))) {
      await setTurnStage(turnId, "done");
      return { kind: "gated" };
    }

    const pendingApproval = (result.actions ?? []).filter((a) => a.status === "pending_approval");
    if (pendingApproval.length > 0) await fx.awaitingApproval(tenantId, conversationId, turnId, pendingApproval);

    // A "none" account (2026-12-09): the engine answered in place of a hand-over; the owner still hears of a customer
    // who asked for a person or reported a damaged item. Best-effort: the reply goes out either way.
    if (result.ownerAlert && fx.noPersonAlert) {
      await fx.noPersonAlert({ tenantId, conversationId, kind: result.ownerAlert, aiAgentId, engine: "v3" })
        .catch((err: any) => console.warn(`[v3] turn=${turnId}: owner alert failed: ${err?.message ?? err}`));
    }
    // The engine kept the conversation and has one question for the team: a line in the thread and the team alert.
    // Never an assignment or a hand-over. Best-effort: the reply goes out either way.
    const teamQuestion = teamQuestionText(result.teamAsk);
    if (teamQuestion && fx.teamQuestion) {
      await fx.teamQuestion({ tenantId, conversationId, question: teamQuestion, aiAgentId, engine: "v3" })
        .catch((err: any) => console.warn(`[v3] turn=${turnId}: team question failed: ${err?.message ?? err}`));
    }

    if (result.handoff) {
      try {
        await markV3SideEffect(turnId, "send");
      } catch (err) {
        if (err instanceof V3TurnHidden) {
          await setTurnStage(turnId, "done");
          console.log(`[v3] turn=${turnId} conv=${conversationId}: labelled hidden while the turn worked, no reply`);
          return { kind: "gated" };
        }
        if (err instanceof V3TurnCancelled) {
          await restorePendingInbounds(conversationId, inboundIds);
          await setTurnStage(turnId, "cancelled");
          return { kind: "cancelled" };
        }
        throw err;
      }
      await setTurnStage(turnId, "handoff");
      await fx.handoff({
        tenantId,
        conversationId,
        aiAgentId,
        turnId,
        case: result.handoff.reason || "ai_decided",
        summary: result.handoff.summary,
        customerLine: result.reply ?? undefined,
      });
      await setTurnStage(turnId, "done");
      return { kind: "handoff" };
    }

    const reply = result.reply?.trim();
    if (!reply) {
      await setTurnStage(turnId, "done");
      return { kind: "silent" };
    }
    try {
      await markV3SideEffect(turnId, "send");
    } catch (err) {
      if (err instanceof V3TurnHidden) {
        await setTurnStage(turnId, "done");
        console.log(`[v3] turn=${turnId} conv=${conversationId}: labelled hidden while the turn worked, no reply`);
        return { kind: "gated" };
      }
      if (err instanceof V3TurnCancelled) {
        await restorePendingInbounds(conversationId, inboundIds);
        await setTurnStage(turnId, "cancelled");
        return { kind: "cancelled" };
      }
      throw err;
    }
    await setTurnStage(turnId, "outbox");
    const outboxId = await fx.writeOutbox({
      tenantId,
      conversationId,
      turnId,
      body: reply,
      part: 0,
      metadata: {
        source: "ai_bot",
        engine: "v3",
        turnId,
        inboundIds,
        ...(result.auditId ? { auditId: result.auditId } : {}),
        ...(result.actions?.length ? { actions: result.actions.map((a) => ({ tool: a.tool, status: a.status })) } : {}),
        // The product cards ride on the reply's outbox row: the outbox writes them only after it sent the text,
        // behind the same ownership gate (v3-outbox.ts). A stopped, cancelled or superseded reply sends none.
        ...(result.structuredMessages?.length ? { v3Cards: result.structuredMessages } : {}),
        // Quick replies (2026-12-03, web chat): the widget draws them under this message; the visitor projection
        // re-checks them (shared visitorQuickReplies).
        ...(Array.isArray(result.quickReplies) && result.quickReplies.length ? { quickReplies: result.quickReplies.filter((x) => typeof x === "string").slice(0, 5) } : {}),
      },
    });
    await setTurnStage(turnId, "done");
    // The picture's match is still running: one follow-up, 20 s later (best-effort; the reply is already out).
    const pic = result.lateMatch?.pictureMessageId;
    if (outboxId && pic && fx.scheduleLateMatch && lateMatchEnabled(tenantId)) {
      await fx.scheduleLateMatch({ tenantId, conversationId, aiAgentId, turnId, pictureMessageId: String(pic) })
        .catch((err: any) => console.warn(`[v3] turn=${turnId}: late-match schedule failed: ${err?.message ?? err}`));
    }
    return outboxId ? { kind: "replied", outboxId } : { kind: "failed" };
  } finally {
    await release();
  }
}

// ─── The effects, for real ─────────────────────────────────

async function loadConversation(tenantId: string, conversationId: string) {
  return prisma.conversation.findFirst({ where: { id: conversationId, tenantId }, include: { channelAccount: true } });
}

/** The shared rule (aiOwnershipNow): the same one the outbox applies right before the provider call. */
async function stillOurs(tenantId: string, conversationId: string): Promise<boolean> {
  const reason = await aiOwnershipNow(tenantId, conversationId, prisma);
  if (reason) console.log(`[v3] conv=${conversationId}: not the AI's (${reason})`);
  return reason === null;
}

async function closedHours(tenantId: string): Promise<V3BrainInput["closedHours"] | undefined> {
  const biz = await getBusinessHoursState(tenantId);
  if (!biz.state.configured || biz.state.open) return undefined;
  return {
    nextOpeningIso: biz.state.nextOpening?.toISOString() ?? null,
    timezone: biz.state.timezone,
    nextOpeningText: { en: describeNextOpening(biz.state, "en"), he: describeNextOpening(biz.state, "he") },
  };
}

const TYPING_CHANNELS = new Set(["WHATSAPP", "INSTAGRAM", "MESSENGER"]);

async function typing(tenantId: string, conversationId: string, inboundIds: string[]): Promise<void> {
  const c = await loadConversation(tenantId, conversationId);
  if (!c || !TYPING_CHANNELS.has(String(c.channel))) return; // web chat draws its own dots
  const ctx = buildSendContext(c);
  const adapter = ctx ? getOutboundAdapter(ctx.channel) : null;
  if (!ctx || !adapter?.sendTypingIndicator) return;
  const last = inboundIds.length
    ? await prisma.message.findFirst({ where: { id: inboundIds[inboundIds.length - 1], tenantId }, select: { externalMessageId: true } })
    : null;
  const shown = await adapter.sendTypingIndicator(ctx.credentials, ctx.channelAccountExternalId, ctx.recipientId, last?.externalMessageId ?? undefined);
  // The dev walk reads this line: shown=false comes with the adapter's own warning (the provider's code).
  console.log(`[v3] typing conv=${conversationId} channel=${ctx.channel} shown=${shown}${last?.externalMessageId ? "" : " (no provider id on the inbound)"}`);
}

/** The outbox record: a PENDING outbound Message, shown in the inbox at once, then the send job. */
export async function writeOutbox(args: { tenantId: string; conversationId: string; turnId: string; body: string; metadata: Record<string, unknown>; part: number }): Promise<string | null> {
  const c = await loadConversation(args.tenantId, args.conversationId);
  if (!c?.channelAccount) {
    console.error(`[v3] turn=${args.turnId} conv=${args.conversationId}: no channel account, the reply cannot be sent`);
    return null;
  }
  const row = await prisma.message.create({
    data: {
      tenantId: args.tenantId,
      conversationId: args.conversationId,
      channel: c.channel,
      direction: "OUTBOUND",
      body: args.body,
      senderName: "AI Bot",
      status: "PENDING",
      metadata: args.metadata as any,
    },
  });
  await publishEvent({ event: "message:new", tenantId: args.tenantId, data: { message: row, conversationId: args.conversationId, channel: c.channel } });
  await outgoingMessageQueue.add(
    V3_SEND_JOB,
    {
      tenantId: args.tenantId,
      conversationId: args.conversationId,
      channel: c.channel as any,
      channelAccountId: c.channelAccount.id,
      recipientExternalId: c.customerExternalId,
      body: args.body,
      messageType: "text",
      senderName: "AI Bot",
      messageId: row.id,
      turnId: args.turnId,
    },
    v3SendJobOptions(args.turnId, args.part),
  );
  return row.id;
}

/**
 * On a "none" account, what the customer is told in place of a hand-over: the no-person line, in the line's language.
 * Nothing when the brain failed (no reply was decided; a fixed line would answer nothing she asked).
 */
export function noPersonLineFor(caseName: string, customerLine: string | undefined): string | null {
  if (caseName === "ai_service_failure") return null;
  return NO_PERSON_LINE[/[\u0590-\u05FF]/.test(String(customerLine ?? "")) || !customerLine ? "he" : "en"];
}

/** The customer line of a hand-over on this account: the owner's message in "message" mode, else the engine's line. */
export function handoverCustomerLine(setting: { mode: string; message: string | null } | undefined, customerLine: string | undefined): string | undefined {
  return setting?.mode === "message" && setting.message ? withOwnerHandoverMessage(customerLine, setting.message) : customerLine;
}

async function handoff(args: { tenantId: string; conversationId: string; aiAgentId: string; turnId: string; case: string; summary?: string; customerLine?: string }): Promise<void> {
  const c = await loadConversation(args.tenantId, args.conversationId);
  const ctx = c ? buildSendContext(c) : null;
  if (!c || !ctx) return;
  const agent = await prisma.aIAgent.findUnique({ where: { id: args.aiAgentId }, select: { escalationMessage: true } });
  // The account's hand-over (2026-11-30, per channel): "message" says the owner's text in place of the fixed line.
  // A step's own hand-over message still wins (escalateToHuman reads it first).
  const setting = c.channelAccountId ? (await readChannelHandovers(args.tenantId))[c.channelAccountId] : undefined;
  // "none" (2026-12-09, Omer): nobody takes a hand-over on this account. The engine already answers in place of one;
  // this is the backstop for any path that still reaches here (an older brain, the brain failing). No escalation: the
  // AI keeps the conversation, the customer is never told a person is coming, and the case is audited.
  if (setting?.mode === "none") {
    const line = noPersonLineFor(args.case, args.customerLine);
    if (line) await writeOutbox({ tenantId: args.tenantId, conversationId: args.conversationId, turnId: args.turnId, body: line, part: 1, metadata: { engine: "v3", turnId: args.turnId, handoverOff: true } });
    await prisma.auditLog.create({
      data: { tenantId: args.tenantId, actorType: "ai", action: "ai.handover_unavailable", targetType: "conversation", targetId: args.conversationId, metadata: { engine: "v3", turnId: args.turnId, case: args.case, told: !!line } },
    }).catch((err: any) => console.error(`[v3] turn=${args.turnId}: audit of a suppressed hand-over failed:`, err?.message));
    return;
  }
  const customerLine = handoverCustomerLine(setting, args.customerLine);
  let part = 1;
  await escalateToHuman(args.tenantId, args.conversationId, ctx, agent?.escalationMessage ?? "", args.aiAgentId, {
    case: args.case,
    summary: args.summary,
    // The brain does not announce; the worker does.
    notify: true,
    customerLine,
    viaOutbox: async (text, metadata) => {
      await writeOutbox({ tenantId: args.tenantId, conversationId: args.conversationId, turnId: args.turnId, body: text, part: part++, metadata: { ...metadata, engine: "v3", turnId: args.turnId } });
    },
  });
}

async function awaitingApproval(tenantId: string, conversationId: string, turnId: string, actions: NonNullable<V3BrainResult["actions"]>): Promise<void> {
  try {
    await prisma.conversation.update({ where: { id: conversationId }, data: { handledBy: "awaiting_approval" } });
    await prisma.auditLog.create({
      data: {
        tenantId,
        actorType: "ai",
        action: "ai.paused_for_approval",
        targetType: "conversation",
        targetId: conversationId,
        metadata: { engine: "v3", turnId, approvals: actions.map((a) => ({ tool: a.tool, approvalRequestId: a.approvalRequestId ?? null })) },
      },
    });
  } catch (err: any) {
    console.error(`[v3] turn=${turnId}: pausing for approval failed:`, err?.message);
  }
}

const shutdownController = new AbortController();

export const liveEffects: V3TurnEffects = {
  brain: callBrain,
  stillOurs,
  closedHours,
  typing,
  writeOutbox,
  handoff,
  awaitingApproval,
  noPersonAlert: (args) => alertNoPerson(args),
  teamQuestion: (args) => alertTeamQuestion(args),
  scheduleLateMatch: (job) => v3TurnQueue().add(LATE_MATCH_JOB, job as any, { jobId: `late-${job.pictureMessageId}`, delay: LATE_MATCH_DELAY_MS, removeOnComplete: 1000, removeOnFail: 1000 }),
  now: () => Date.now(),
  timeoutMs: () => v3TurnTimeoutMs(),
  shutdown: shutdownController.signal,
};

/** The BullMQ processor: a wait moves the job back to delayed without holding a worker. */
export async function processV3TurnJob(
  job: Job<V3TurnJob>,
  token: string | undefined,
  fx: V3TurnEffects = liveEffects,
  requeue: (data: V3TurnJob, jobId: string, delayMs?: number) => Promise<unknown> = (data, jobId, delayMs) => v3TurnQueue().add("turn", data, { jobId, attempts: 3, backoff: { type: "fixed", delay: 1000 }, removeOnComplete: 1000, removeOnFail: 1000, ...(delayMs ? { delay: delayMs } : {}) }),
): Promise<void> {
  const started = Date.now();
  // The late-match follow-up rides the same queue under its own job name.
  if ((job as any).name === LATE_MATCH_JOB) {
    await runLateMatchJob(job.data as unknown as LateMatchJob, {
      stillOurs: fx.stillOurs, lock: liveLock, unlock: liveUnlock, ask: askLateMatch, writeOutbox: fx.writeOutbox,
      timeoutMs: fx.timeoutMs, log: (l) => console.log(l),
    });
    return;
  }
  const outcome = await runV3TurnJob(job.data, fx);
  // One line per job: an outcome that says nothing cannot be told from one that never ran.
  if (outcome.kind !== "wait") {
    console.log(`[v3] job=${job.id} conv=${job.data.conversationId} outcome=${outcome.kind}${outcome.kind === "replied" ? ` outbox=${outcome.outboxId}` : ""} ms=${Date.now() - started}`);
  }
  // A superseded turn put its inbounds back; the job that superseded it answers them. That job may not exist: an add
  // with the id of a job still running is dropped (2026-12-14, test org IG: the photo's own job id was the running
  // turn's, the customer got no reply). So a cancelled turn always leaves ONE follow-up behind, its own id; when
  // another turn answered first it finds nothing pending and ends.
  if (outcome.kind === "cancelled" && (job.data.followUps ?? 0) < V3_CANCEL_FOLLOW_UPS) {
    const followUps = (job.data.followUps ?? 0) + 1;
    await requeue({ ...job.data, followUps, lockWaitFrom: undefined, enqueuedAt: Date.now() }, `${job.id}-c${followUps}`, V3_CANCEL_FOLLOW_UP_MS);
    return;
  }
  if (outcome.kind === "retry") {
    const retries = (job.data.retries ?? 0) + 1;
    await requeue({ ...job.data, retries, lockWaitFrom: undefined }, `${job.id}-r${retries}`);
    return;
  }
  if (outcome.kind === "unreachable") {
    await requeue({ ...job.data, unreachable: outcome.attempt, lockWaitFrom: undefined }, `${job.id}-u${outcome.attempt}`, outcome.ms);
    return;
  }
  if (outcome.kind === "wait") {
    if (outcome.lockWaitFrom !== undefined && job.data.lockWaitFrom === undefined) {
      await job.updateData({ ...job.data, lockWaitFrom: outcome.lockWaitFrom });
    }
    await job.moveToDelayed(Date.now() + outcome.ms, token);
    throw new DelayedError();
  }
}

/** A cancelled turn's follow-up job: how many in a row at most, and after how long (the superseding job goes first). */
export const V3_CANCEL_FOLLOW_UPS = 5;
export const V3_CANCEL_FOLLOW_UP_MS = 1500;

let worker: ReturnType<typeof createWorker<V3TurnJob>> | null = null;

export function startV3TurnWorker() {
  worker = createWorker<V3TurnJob>(V3_TURN_QUEUE, (job, token) => processV3TurnJob(job, token), { concurrency: v3TurnConcurrency() });
  console.log(`[v3] turn worker started (concurrency ${v3TurnConcurrency()}, ${v3TenantCap()} per tenant)`);
  return worker;
}

/** Past the grace period: in-flight turns stop, put their inbounds back, and the next process answers them. */
export function abortV3Turns(): void {
  shutdownController.abort();
}
