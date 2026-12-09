import { toolCallRecord } from "@chatcenter/shared/src/lib/tool-call-record";
import { routingWithdrawn, releaseWithdrawnRouting } from "./routing-withdrawn.service";
import { localizedFallback } from "./escalation-language";
import { emitEscalated, emitAssigned } from "./notifications-emit";
import { assignOnAiHandover, handoverMessageFor, assignChannelHandler } from "@chatcenter/shared/src/lib/handover-assignment";
import { sendHandoverGreeting } from "./handover-greeting.service";
import { isConversationHidden, logHiddenSkip } from "@chatcenter/shared/src/lib/relevance-hidden";
import { getInternalServiceKey, readDurableSetting, recordHandover, assignSoleMemberOnHandoff, handoverOffFor, NO_PERSON_LINE, type NoPersonAlert } from "@chatcenter/shared";
import { alertNoPerson } from "./no-person-alert";
// Deep import: the pure switch, because this file's tests mock the barrel.
import { v3QueueEnabled } from "@chatcenter/shared/src/lib/v3-turn";
/**
 * Autonomous AI bot - worker side.
 *
 * After the 2026-04 refactor, this module DOES NOT call OpenAI directly.
 * The LLM call, prompt assembly, tool-calling loop, and KB retrieval all
 * live in the AI service (POST /api/ai-bot/reply). This file owns only
 * the side effects:
 *   - escalation threshold checks (max messages / minutes)
 *   - explicit "talk to a human" keyword detection
 *   - HTTP call to AI service for the reply decision
 *   - sending the reply via the channel adapter
 *   - persisting the OUTBOUND message + audit + usage
 *   - escalateToHuman() flow
 *   - "awaiting approval" pause + bridge ack
 *
 * Triggered from:
 *   - flow-executor.service.ts:dispatchRoute("agent")
 *   - incoming.worker.ts (ongoing AI conversation branch)
 *   - approval-resume worker (after a human approves a paused tool call)
 */

import axios from "axios";
import path from "path";
import { deliverProductVideo, aiVideoClient } from "./product-video-delivery";
import {
  prisma,
  getOutboundAdapter,
  decryptCredentials,
  publishEvent,
  describeSendError,
  getRedis,
  BUSINESS_HOURS_KEY,
  parseBusinessHours,
  evaluateBusinessHours,
  describeNextOpening,
  resolveEmailThread,
} from "@chatcenter/shared";
import type { ChannelCredentials, ProviderSendError, BusinessHoursConfig, BusinessOpenState } from "@chatcenter/shared";

const AI_SERVICE_URL = process.env.AI_SERVICE_URL || "http://ai:4006";
const INTERNAL_SERVICE_KEY = getInternalServiceKey();

interface SendContext {
  channel: "WHATSAPP" | "MESSENGER" | "INSTAGRAM" | "SHOPIFY_LIVE_CHAT";
  channelAccountExternalId: string;
  credentials: ChannelCredentials;
  recipientId: string;
}

interface AIBotReplyResult {
  reply: string | null;
  /** A "none" account's suppressed hand-over the owner hears about (2026-12-09). */
  ownerAlert?: NoPersonAlert;
  /** Short acks (e.g. "one moment, checking") to send as their own bubble(s) before `reply`. */
  interimMessages?: string[];
  /**
   * customerLine: the exact text to send (reply engine v2: what it answered plus the approved hand-over line), instead
   * of a generated one. announce: tell the team (conversation.escalated); the AI turn did not (2026-11-23).
   */
  escalation: { reason: string; priority?: "low" | "medium" | "high"; summary?: string; customerLine?: string; announce?: boolean } | null;
  awaitingApproval: { approvalRequestId: string; tool: string; reason: string } | null;
  toolCallLog: Array<{
    tool: string;
    args: Record<string, unknown>;
    result: string;
    decision?: string;
    sideEffect?: string;
  }>;
  modelUsed: string;
  totalTokens: number;
  /**
   * Messages the AI service prepared but deliberately did not persist, so
   * they land AFTER the text reply. Shopify product cards use this: the
   * bot says why it recommends something, then the card appears.
   */
  structuredMessages?: Array<{
    messageType: string;
    body: string;
    metadata: Record<string, unknown>;
  }>;
}

/** How long a turn waits for a message right behind its own (TURN_SETTLE_MS, default 1500, 0 to 5000). */
export function turnSettleMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.TURN_SETTLE_MS);
  return Number.isFinite(n) && n >= 0 && n <= 5000 ? n : 1500;
}
/** A newer customer message than the one this turn answers. */
export async function overtaken(tenantId: string, conversationId: string, triggerMessageId: string): Promise<boolean> {
  const newest = await prisma.message.findFirst({
    where: { tenantId, conversationId, direction: "INBOUND", messageType: { not: "system" } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { id: true },
  }).catch(() => null);
  return !!newest && newest.id !== triggerMessageId;
}

/**
 * A person took the conversation while the AI worked (Omer, 2026-11-24: once a
 * person on the business side writes, the AI stops until it is returned).
 * The same condition as the v3 line's shared aiStillOwns, minus `hidden`,
 * which isConversationHidden reads on its own: handed over, assigned, or
 * handled by a person. Read right before anything goes to the customer, since
 * a turn takes 10-30 s and the gate at its start is stale by then (prod Alea
 * 2026-11-23). A failed read keeps the turn: the start gate already passed.
 */
export async function personTookIt(tenantId: string, conversationId: string, db: { conversation: { findFirst: Function } } = prisma): Promise<boolean> {
  const conv = await (db.conversation.findFirst as any)({
    where: { id: conversationId, tenantId },
    select: { isHandedOver: true, assignedAgentId: true, handledBy: true },
  }).catch(() => undefined);
  if (conv === undefined) return false;
  if (!conv) return true;
  return !!(conv.isHandedOver || conv.assignedAgentId || conv.handledBy === "human");
}

export async function processAIBot(
  tenantId: string,
  conversationId: string,
  incomingMessage: string,
  aiAgentId?: string | null,
  // An automation's "Run a skill": the employee starts this business skill
  // on this turn instead of choosing one.
  startSkillId?: string | null,
  // The inbound message this turn answers. With it, a turn a newer message overtook is skipped or its reply
  // dropped: the newer turn answers both (prod 2026-11-18, Smoovee: two near-identical replies seconds apart).
  triggerMessageId?: string | null,
): Promise<boolean> {
  const conversation = await prisma.conversation.findFirst({
    where: { id: conversationId, tenantId },
    include: { channelAccount: true },
  });

  if (!conversation || conversation.isHandedOver || conversation.assignedAgentId || conversation.handledBy === "human") return false;

  // Reply engine v3 queue path (every tenant unless ENGINE_V3_EXCLUDE / ENGINE_V3_QUEUE_EXCLUDE names it): the gates below run as today, then the turn goes to the v3 queue,
  // which coalesces close messages itself (services/v3-dispatch.ts). Unlisted tenants: this path, unchanged.
  const v3 = v3QueueEnabled(tenantId);
  // A message a second behind this one: let it land, and leave the turn to the newest.
  if (triggerMessageId && !v3) {
    await new Promise((r) => setTimeout(r, turnSettleMs()));
    if (await overtaken(tenantId, conversationId, triggerMessageId)) {
      console.log(`[AI-Bot] conv=${conversationId}: a newer message arrived, its turn answers (msg=${triggerMessageId} skipped)`);
      return true;
    }
  }

  // The routing automation that gave this conversation to the AI was turned
  // off: the AI stops here, for either reply engine (routing-withdrawn.service).
  {
    const withdrawn = await routingWithdrawn(conversation as any);
    if (withdrawn) {
      await releaseWithdrawnRouting(tenantId, conversationId, withdrawn);
      console.log(`[AI-Bot] routing flow ${withdrawn.flowId} is off: conv=${conversationId} released to the inbox, no AI reply`);
      return false;
    }
  }

  // Resolution order (graph is source of truth):
  //   1. Explicit `aiAgentId` argument (graph dispatched this call).
  //   2. `conversation.assignedAiAgentId` (set by a prior graph dispatch).
  // No legacy RouterRule fallback - if the graph never picked an agent for
  // this conversation, the AI bot does nothing and the conversation stays
  // unassigned for a human to claim.
  let resolvedAgentId: string | null = aiAgentId || null;
  if (!resolvedAgentId && (conversation as any).assignedAiAgentId) {
    resolvedAgentId = (conversation as any).assignedAiAgentId as string;
  }
  if (!resolvedAgentId) return false;

  // Validate the agent row before we round-trip - this catches "agent
  // deleted but assignedAiAgentId still set" without burning a network call.
  const agentLite = await prisma.aIAgent.findUnique({
    where: { id: resolvedAgentId },
    select: { id: true, tenantId: true, role: true, escalationMessage: true, maxAutonomousMessages: true, maxAutonomousMinutes: true, status: true },
  });
  if (!agentLite || agentLite.tenantId !== tenantId) return false;

  const sendContext = buildSendContext(conversation);
  if (!sendContext) return false;

  // Enforce the agent's lifecycle status at dispatch. "Pause" must actually
  // pause: a PAUSED employee hands the conversation to a human instead of
  // silently continuing to answer; a DRAFT (or any non-ACTIVE) employee is
  // never dispatched at all.
  if (agentLite.status !== "ACTIVE") {
    if (agentLite.status === "PAUSED") {
      console.warn(`[AI-Bot] agent ${agentLite.id} is PAUSED - escalating conv=${conversationId} to human`);
      await escalateToHuman(tenantId, conversationId, sendContext, agentLite.escalationMessage, agentLite.id, {
        case: "agent_paused",
        summary: "The AI employee is paused, so the conversation was handed to a human.",
      });
      return true;
    }
    console.warn(`[AI-Bot] agent ${agentLite.id} status=${agentLite.status} - not dispatching conv=${conversationId}`);
    return false;
  }

  // ── Business-hours gate (side-effect decision → worker-owned) ──
  // Evaluated from the tenant's PERSISTED config (shared evaluator), never
  // from frontend state. "silent" policy: while closed the AI does not answer
  // at all - the configured closed-hours response (or a generated default
  // with the REAL next opening time) is sent once per closed window.
  // "active" policy (default): the AI keeps answering; the closed context is
  // passed to the AI service so it never implies immediate human availability.
  const bizHours = await getBusinessHoursState(tenantId);
  if (bizHours.state.configured && !bizHours.state.open) {
    if ((bizHours.cfg?.aiOutsideHours || "active") === "silent") {
      await sendClosedHoursAutoReply(tenantId, conversationId, incomingMessage, sendContext, bizHours);
      return true;
    }
  }

  // Pre-check: hard limits set on the agent row. These are enforced by the
  // worker, not the AI service, because they're side-effect decisions
  // (escalate vs. continue) tied to the conversation's channel pipeline.
  const escalationCase = await checkEscalationThresholds(conversationId, tenantId, agentLite, incomingMessage);
  if (escalationCase) {
    await escalateToHuman(tenantId, conversationId, sendContext, agentLite.escalationMessage, agentLite.id, {
      case: escalationCase,
      summary: "The AI reached its autonomy limit for this conversation.",
    });
    return true;
  }

  // Pre-check: explicit human request - short-circuits the LLM call.
  if (isHumanRequest(incomingMessage)) {
    await escalateToHuman(tenantId, conversationId, sendContext, agentLite.escalationMessage, agentLite.id, {
      case: "customer_requested_human",
      summary: "The customer explicitly asked for a person.",
    });
    return true;
  }

  if (v3) {
    const { enqueueV3Turn } = await import("./v3-dispatch");
    return enqueueV3Turn({
      tenantId,
      conversationId,
      aiAgentId: resolvedAgentId,
      messageId: triggerMessageId ?? null,
      body: incomingMessage,
      startSkillId: startSkillId ?? null,
      channelAccountId: (conversation as any).channelAccountId ?? conversation.channelAccount?.id ?? null,
      customerExternalId: (conversation as any).customerExternalId ?? null,
    });
  }

  // Delegate the actual LLM work to AI service. The AI service:
  //   - loads the full agent config + history
  //   - builds the system prompt
  //   - performs RAG (KB retrieval)
  //   - runs the tool-calling loop (3 rounds)
  //   - returns reply / escalation / awaiting-approval signal
  let result: AIBotReplyResult;
  // A slow turn (a slow store, 81s on 2026-11-02) is not a failure: past
  // holdingAfterMs the customer is told we are checking, and the real reply
  // follows when it lands. Only an error, or no reply within aiReplyTimeoutMs,
  // hands the conversation to a person.
  try {
    const res = await withHolding(() => axios.post(
      `${AI_SERVICE_URL}/api/ai-bot/reply`,
      {
        tenantId,
        conversationId,
        aiAgentId: resolvedAgentId,
        incomingMessage,
        ...(startSkillId ? { startSkillId } : {}),
        // Closed + "active" policy: the AI answers, but must speak truthfully
        // about human availability. Localized next-opening wording is computed
        // HERE (the tenant config lives on this side) and injected as prompt
        // context by the AI service.
        ...(bizHours.state.configured && !bizHours.state.open
          ? {
              closedHours: {
                nextOpeningIso: bizHours.state.nextOpening?.toISOString() ?? null,
                timezone: bizHours.state.timezone,
                nextOpeningText: {
                  en: describeNextOpening(bizHours.state, "en"),
                  he: describeNextOpening(bizHours.state, "he"),
                },
              },
            }
          : {}),
      },
      {
        headers: { "X-Internal-Key": INTERNAL_SERVICE_KEY, "Content-Type": "application/json" },
        timeout: aiReplyTimeoutMs(),
      },
    ), () => sendHoldingMessage(tenantId, conversationId, sendContext, incomingMessage)
      .catch((err: any) => console.warn(`[AI-Bot] holding message failed conv=${conversationId}:`, err?.message)), holdingAfterMs());
    result = res.data as AIBotReplyResult;
  } catch (err: any) {
    // 499 - AI service aborted the in-flight LLM call because a newer
    // inbound for this conversation showed up. The newer job will produce
    // the reply; this job exits quietly. Critical: NO escalation, NO
    // error-level log - that would create the same "answering per message"
    // noise we're trying to suppress.
    if (err.response?.status === 499 || err.response?.data?.aborted) {
      console.log(
        `[AI-Bot] reply aborted conv=${conversationId} (newer turn took over) - dropping this job's reply`,
      );
      return false;
    }
    console.error("[AI-Bot] AI service /reply call failed:", err.response?.data || err.message);
    // Our AI units ran out: a billing block, labelled as one, so whoever picks
    // the conversation up sees why (eval L01c: it read as an AI failure).
    const unitsOut = /^ai_units:/.test(String(err.response?.data?.error ?? ""));
    // NEVER leave the customer in silence: an AI-service failure/timeout hands
    // the conversation to a human with the warm handoff line. (The handoff
    // copy generator also lives in the AI service - escalateToHuman already
    // falls back to the agent's static escalationMessage when it's down.)
    try {
      await escalateToHuman(tenantId, conversationId, sendContext, agentLite.escalationMessage, agentLite.id, unitsOut
        ? { case: `billing_blocked:${String(err.response?.data?.error).slice("ai_units:".length)}`, summary: "The workspace's AI units are used up, so the AI could not reply and the conversation was handed to a person." }
        : {
            case: "ai_service_failure",
            summary: "The AI could not produce a reply (service error or timeout), so the conversation was handed to a human.",
          });
      return true;
    } catch (escErr: any) {
      console.error("[AI-Bot] failure-escalation also failed:", escErr?.message);
      return false;
    }
  }

  // Side-effect: pause for human approval. Don't reply - set state, audit,
  // and send a short bridge ack so the customer isn't left hanging while a
  // human reviews the pending tool call.
  if (result.awaitingApproval) {
    try {
      await prisma.conversation.update({
        where: { id: conversationId },
        data: { handledBy: "awaiting_approval" },
      });
      await prisma.auditLog.create({
        data: {
          tenantId,
          actorType: "ai",
          action: "ai.paused_for_approval",
          targetType: "conversation",
          targetId: conversationId,
          metadata: {
            approvalRequestId: result.awaitingApproval.approvalRequestId,
            tool: result.awaitingApproval.tool,
            reason: result.awaitingApproval.reason,
          },
        },
      });
    } catch (err: any) {
      console.error("[AI-Bot] Failed to pause conversation:", err.message);
    }
    try {
      // Bridge-ack: a brief "give me a moment" while the human approves
      // the gated tool. Generated via AI oneshot so it lands in the
      // customer's language and stays in-character - never says "team
      // will reach out" since the bot is still the one handling the
      // conversation.
      let ack: string | null = null;
      try {
        // Pull a few recent inbound messages so the model can detect the
        // conversation's language even when the latest message is
        // language-less (an email, "ok", a number).
        const recentInbound = await prisma.message.findMany({
          where: { tenantId, conversationId, direction: "INBOUND" },
          orderBy: { createdAt: "desc" },
          take: 5,
          select: { body: true },
        });
        const inboundSample = recentInbound
          .map((m) => m.body?.trim())
          .filter((s): s is string => !!s)
          .reverse()
          .join("\n");
        const userInput =
          `[INTERNAL CONTEXT - do not echo to the customer]\n` +
          `Customer's recent messages (oldest → newest):\n${inboundSample || incomingMessage}\n\n` +
          `Customer's latest message: "${incomingMessage}"\n\n` +
          `TASK: Send ONE very short reply (max one sentence) acknowledging the request and saying it needs a quick confirmation on our side before it goes through, and that you will update them as soon as it is decided.\n` +
          `Rules:\n` +
          `- Detect the language from the FIRST customer message above (or any earlier non-trivial message). Reply in THAT language. If any message contains Hebrew characters, the language is Hebrew. Do not default to English.\n` +
          // The request is PENDING A DECISION, not underway. Saying "I'm
          // cancelling your order now" and then - however the decision goes -
          // having to walk it back is how the customer ends up feeling lied
          // to. It also made the original silent-failure incident far worse:
          // they had been told the cancellation was happening.
          `- Do NOT say the action is already happening or already done ("I'm cancelling it now", "I've processed it"). It has not run yet.\n` +
          `- Promising an update IS allowed and expected: the system sends the outcome automatically once it is decided.\n` +
          `- Do NOT say "a team member will reach out", "we'll get back to you", or anything that implies a handoff - you are handling this yourself.\n` +
          `- Do NOT mention the CRM, lead creation, or any internal system.\n` +
          `- Tone: warm, brief, like a human typing a quick "give me a sec".\n`;
        const oneshotRes = await axios.post(
          `${AI_SERVICE_URL}/api/ai-bot/oneshot`,
          { tenantId, aiAgentId: resolvedAgentId, userInput, feature: "approval_bridge_ack", maxTokens: 80 },
          {
            headers: { "X-Internal-Key": INTERNAL_SERVICE_KEY, "Content-Type": "application/json" },
            timeout: 15_000,
          },
        );
        const reply = (oneshotRes.data as { reply?: string | null } | undefined)?.reply;
        if (reply && reply.trim()) ack = reply.trim();
      } catch (err: any) {
        console.warn("[AI-Bot] bridge-ack oneshot failed; staying silent:", err?.message);
      }
      const adapter = ack ? getOutboundAdapter(sendContext.channel) : null;
      if (adapter && ack) {
        const extId = await adapter.sendTextMessage(
          sendContext.credentials,
          sendContext.channelAccountExternalId,
          sendContext.recipientId,
          ack,
          undefined,
          await emailThreadFor(tenantId, conversationId, sendContext.channel),
        );
        const bridgeMsg = await prisma.message.create({
          data: {
            tenantId,
            conversationId,
            channel: sendContext.channel,
            direction: "OUTBOUND",
            body: ack,
            senderName: "AI Bot",
            externalMessageId: extId,
            status: extId ? "SENT" : "FAILED",
            metadata: { source: "ai_bot", kind: "bridge_ack_for_approval" },
          },
        });
        // ★ ONLY WHEN THE SEND SUCCEEDED - see the reply path below for why.
        if (extId) {
          await prisma.conversation.update({
            where: { id: conversationId },
            data: { lastMessageAt: bridgeMsg.createdAt },
          });
        }
        await publishEvent({
          event: "message:new",
          tenantId,
          data: { message: bridgeMsg, conversationId, channel: sendContext.channel },
        });
      }
    } catch (err: any) {
      console.error("[AI-Bot] bridge ack failed:", err.message);
    }
    return true;
  }

  // A "none" account (2026-12-09): the AI answered in place of a hand-over; the owner hears of it. Best-effort.
  if (result.ownerAlert) {
    await alertNoPerson({ tenantId, conversationId, kind: result.ownerAlert, aiAgentId: agentLite.id, engine: "legacy" })
      .catch((err: any) => console.warn(`[AI-Bot] owner alert failed conv=${conversationId}: ${err?.message ?? err}`));
  }

  // Side-effect: model decided to escalate (via the escalate_to_human tool).
  if (result.escalation) {
    await escalateToHuman(tenantId, conversationId, sendContext, agentLite.escalationMessage, agentLite.id, {
      case: result.escalation.reason || "ai_decided",
      summary: result.escalation.summary,
      // The AI announces the escalations it decides in a turn; a billing block
      // returns before that, so the worker announces it.
      notify: /^billing_blocked/.test(String(result.escalation.reason ?? "")) || result.escalation.announce === true,
      customerLine: typeof result.escalation.customerLine === "string" ? result.escalation.customerLine : undefined,
    });
    return true;
  }

  // Side-effect: send the AI reply.
  if (!result.reply) return false;
  // Labelled hidden while the AI worked (2026-11-22: the inline label timed out and landed seconds
  // later): a personal, notice, marketing, auto-reply or internal conversation gets no reply. Read now.
  if (await isConversationHidden(tenantId, conversationId, prisma)) {
    logHiddenSkip("ai_reply", conversationId);
    return true;
  }
  // Overtaken while the AI worked: the newer turn answers with this message in its history; never two replies.
  if (triggerMessageId && (await overtaken(tenantId, conversationId, triggerMessageId))) {
    console.log(`[AI-Bot] conv=${conversationId}: reply dropped, a newer message's turn answers (msg=${triggerMessageId})`);
    return true;
  }
  // A person took it while the AI worked: their conversation now, the reply is dropped.
  if (await personTookIt(tenantId, conversationId)) {
    console.log(`[AI-Bot] conv=${conversationId}: reply dropped, a person took the conversation during the turn`);
    return true;
  }

  const adapter = getOutboundAdapter(sendContext.channel);
  if (!adapter) {
    console.error(`[AI-Bot] No outbound adapter for channel: ${sendContext.channel}`);
    return false;
  }

  // Two-bubble flow: send any pre-tool acks ("one moment, checking") as their
  // own message(s) first, then a brief pause so the result reads like the bot
  // actually went and checked, then the real reply. Best-effort: a failed
  // interim send never blocks the real reply.
  if (result.interimMessages?.length) {
    for (const interim of result.interimMessages) {
      if (!interim?.trim()) continue;
      try {
        const interimExtId = await adapter.sendTextMessage(
          sendContext.credentials,
          sendContext.channelAccountExternalId,
          sendContext.recipientId,
          interim,
          undefined,
          await emailThreadFor(tenantId, conversationId, sendContext.channel),
        );
        const interimMsg = await prisma.message.create({
          data: {
            tenantId,
            conversationId,
            channel: sendContext.channel,
            direction: "OUTBOUND",
            body: interim,
            senderName: "AI Bot",
            externalMessageId: interimExtId,
            status: interimExtId ? "SENT" : "FAILED",
            metadata: { source: "ai_bot", kind: "interim_ack" },
          },
        });
        // ★ ONLY WHEN THE SEND SUCCEEDED - see the reply path below for why.
        if (interimExtId) {
          await prisma.conversation.update({
            where: { id: conversationId },
            data: { lastMessageAt: interimMsg.createdAt },
          });
        }
        await publishEvent({
          event: "message:new",
          tenantId,
          data: { message: interimMsg, conversationId, channel: sendContext.channel },
        });
      } catch (err: any) {
        console.warn("[AI-Bot] interim ack send failed (continuing to reply):", err?.message);
      }
    }
    // Small human-feeling gap between "checking…" and the result.
    await new Promise((resolve) => setTimeout(resolve, 900));
    if (await personTookIt(tenantId, conversationId)) {
      console.log(`[AI-Bot] conv=${conversationId}: reply dropped after the interim line, a person took the conversation`);
      return true;
    }
  }

  // Adapter throws on provider errors despite the `string | null` signature.
  // A failed send must still persist the reply row as FAILED (visible in the
  // inbox) instead of crashing the job into a retry loop with no record.
  let extId: string | null = null;
  let sendErrorDetail: ProviderSendError | null = null;
  let sendErrorMessage: string | null = null;
  try {
    extId = await adapter.sendTextMessage(
      sendContext.credentials,
      sendContext.channelAccountExternalId,
      sendContext.recipientId,
      result.reply,
      undefined,
      await emailThreadFor(tenantId, conversationId, sendContext.channel),
    );
  } catch (err: any) {
    const described = describeSendError(err, sendContext.channel);
    sendErrorDetail = described.sendError;
    sendErrorMessage = described.errorMessage;
    // Full provider breakdown is persisted below (errorMessage + metadata.sendError)
    // so the failed send is diagnosable from the DB/UI without server logs.
    console.error(`[AI-Bot] reply send failed (persisting FAILED message):`, JSON.stringify(sendErrorDetail));
  }

  const aiMessage = await prisma.message.create({
    data: {
      tenantId,
      conversationId,
      channel: sendContext.channel,
      direction: "OUTBOUND",
      body: result.reply,
      senderName: "AI Bot",
      externalMessageId: extId,
      status: extId ? "SENT" : "FAILED",
      errorMessage: sendErrorMessage || undefined,
      metadata: {
        source: "ai_bot",
        ...(result.toolCallLog.length > 0 && {
          // Masked args and a result summary, never the payload (lib/tool-call-record).
          toolCalls: result.toolCallLog.map((tc) => toolCallRecord(tc)),
        }),
        ...(sendErrorDetail ? { sendError: sendErrorDetail } : {}),
      },
    },
  });

  trackMessageUsage(tenantId, conversationId, aiMessage.id, sendContext.channel).catch(() => {});

  /**
   * ★ A FAILED SEND DOES NOT MOVE THE CONVERSATION'S SORT KEY.
   *
   * The inbox orders by `lastMessageAt`. `status` is FAILED whenever no
   * `externalMessageId` came back, and a reply the customer never received must
   * not make the conversation look answered: the last real thing that happened
   * is still their inbound question, and advancing the column would sink a
   * customer who is still waiting below everyone the bot happened to answer.
   *
   * ★★ THIS PATH IS WHERE IT BIT HARDEST. The two ack writers above only reach
   * their `create` when the adapter RETURNS - a thrown send skips them. Here the
   * send error is caught further up so that the failure is persisted and
   * diagnosable, which means this site is reached on a thrown send too, and
   * therefore wrote a stale sort key on exactly the failures that matter most.
   *
   * The event below is still published for a FAILED row on purpose: the agent
   * needs to SEE the failed reply in the thread. It is only the ordering claim
   * that is withheld.
   */
  if (extId) {
    await prisma.conversation.update({
      where: { id: conversationId },
      data: { lastMessageAt: aiMessage.createdAt },
    });
  }

  await publishEvent({
    event: "message:new",
    tenantId,
    data: { message: aiMessage, conversationId, channel: sendContext.channel },
  });

  // Structured follow-ups (Shopify product cards). Persisted after the
  // text so the customer reads the reasoning before the card. Their
  // content was already resolved and validated by the AI service - the
  // worker only owns the write and the realtime fan-out.
  for (const extra of result.structuredMessages ?? []) {
    // The business's video of the product (2026-12-02): cached on the uploads volume, sent per the channel's limits.
    if (extra.messageType === "video") {
      const video = (extra.metadata as any)?.video;
      // v2 (2026-12-06): any video the AI service validated against the turn's list, product or not.
      if (video?.fileId) {
        await deliverProductVideo(
          { tenantId, conversationId, channel: sendContext.channel, credentials: sendContext.credentials, accountId: sendContext.channelAccountExternalId, recipientId: sendContext.recipientId, video, caption: String(extra.body ?? "") },
          {
            ai: aiVideoClient(AI_SERVICE_URL, INTERNAL_SERVICE_KEY, axios),
            uploadsDir: process.env.UPLOADS_DIR || path.resolve(process.cwd(), "uploads"),
            createMessage: (data) => prisma.message.create({ data: data as any }),
            updateMessage: async (id, data) => { await prisma.message.update({ where: { id }, data: data as any }); },
            publish: async (message) => {
              await prisma.conversation.update({ where: { id: conversationId }, data: { lastMessageAt: message.createdAt } });
              await publishEvent({ event: "message:new", tenantId, data: { message, conversationId, channel: sendContext.channel } });
            },
            adapter: getOutboundAdapter(sendContext.channel) as any,
            publicBaseUrl: process.env.PUBLIC_URL || null,
          },
        );
      }
      continue;
    }
    try {
      const structured = await prisma.message.create({
        data: {
          tenantId,
          conversationId,
          channel: sendContext.channel,
          direction: "OUTBOUND",
          body: extra.body,
          messageType: extra.messageType,
          senderName: "AI Bot",
          status: "SENT",
          metadata: extra.metadata as any,
        },
      });
      await prisma.conversation.update({
        where: { id: conversationId },
        data: { lastMessageAt: structured.createdAt },
      });
      await publishEvent({
        event: "message:new",
        tenantId,
        data: { message: structured, conversationId, channel: sendContext.channel },
      });
    } catch (err: any) {
      // A card that fails to persist must not lose the reply that was
      // already delivered - log and move on.
      console.error("[AI-Bot] structured message persist failed:", err?.message);
    }
  }

  // If the bot called close_conversation this turn, the dispatcher already
  // flipped the conversation row to CLOSED (see agent-tools.ts close handler)
  // but it is "side-effect free" by design - the caller publishes the
  // downstream event. Without this, the post-chat subscriber (which feeds
  // summary, CRM patch, Customer Brief refresh, tasks, follow-ups) never
  // fires for bot-initiated closes.
  const closedByBot = result.toolCallLog.some(
    (tc) => tc.tool === "close_conversation" && tc.decision === "executed",
  );
  if (closedByBot) {
    await publishEvent({
      event: "conversation:closed",
      tenantId,
      data: { id: conversationId, conversationId, channel: sendContext.channel, status: "CLOSED" },
    });
  }

  return true;
}

async function trackMessageUsage(tenantId: string, conversationId: string, messageId: string, channel: string) {
  try {
    await prisma.usageLog.create({
      data: {
        tenantId,
        type: "message_sent",
        quantity: 1,
        tokensEquivalent: 1,
        metadata: { channel, conversationId, messageId },
      },
    });

    await prisma.auditLog.create({
      data: {
        tenantId,
        actorType: "ai",
        action: "message.sent",
        targetType: "conversation",
        targetId: conversationId,
        metadata: { messageId, channel, source: "ai_bot" },
      },
    });
  } catch (err: any) {
    console.error("[AI-Bot] Message usage tracking failed:", err.message);
  }
}

const EMAIL_REPLY_CHANNELS = new Set(["EMAIL", "GMAIL", "OUTLOOK"]);
const EMAIL_THREAD_LOOKBACK = 50;

/**
 * The email thread an AI reply continues (2026-10-22).
 *
 * The bot sends through the adapter directly, not through the outgoing worker,
 * and until now passed no thread at all: an AI answer to a customer's email
 * went out as a NEW email with the default subject, beside the customer's
 * thread instead of in it. Resolved exactly as the outgoing worker does, from
 * the conversation's recent messages. Not an email channel: undefined, the
 * same call as before.
 */
export async function emailThreadFor(tenantId: string, conversationId: string, channel: string) {
  if (!EMAIL_REPLY_CHANNELS.has(String(channel))) return undefined;
  const history = await prisma.message
    .findMany({
      where: { tenantId, conversationId },
      select: { direction: true, metadata: true },
      orderBy: { createdAt: "desc" },
      take: EMAIL_THREAD_LOOKBACK,
    })
    .catch(() => []);
  return resolveEmailThread(history as any) || undefined;
}

export function buildSendContext(conversation: any): SendContext | null {
  if (!conversation.channelAccount) return null;

  const rawCreds = conversation.channelAccount.credentials;
  const creds = typeof rawCreds === "string" ? decryptCredentials(rawCreds) : (rawCreds as any);
  return {
    channel: conversation.channel,
    channelAccountExternalId: conversation.channelAccount.externalId,
    // Spread ALL decrypted fields (not just accessToken/appSecret) so channel
    // flags like `igLogin` survive - the Instagram adapter needs it to pick the
    // graph.instagram.com host instead of graph.facebook.com.
    credentials: { ...creds },
    recipientId: conversation.customerExternalId,
  };
}

/**
 * Where a conversation sits against its autonomy budget.
 *
 * Pure, so the thresholds can be tested without a database. The budget counts
 * AI-authored customer-facing replies and nothing else - not system messages,
 * not tool calls, not internal state transitions, not the approval
 * acknowledgement (a pause the system causes), and not the post-decision
 * continuation (written under a different source). Waiting on a manager for
 * six hours costs nothing, because the bot is not the one driving.
 *
 *   ok          - room to work
 *   approaching - one reply from the wall; say so while the AI can still frame it
 *   cap         - soft budget spent (goal-preservation may still override)
 *   ceiling     - runaway backstop, always hands over
 */
export function assessAutonomyBudget(
  aiMessageCount: number,
  maxMsgs: number,
): { state: "ok" | "approaching" | "cap" | "ceiling"; used: number; ceiling: number } {
  const ceiling = maxMsgs * 2;
  const base = { used: aiMessageCount, ceiling };
  if (aiMessageCount >= ceiling) return { state: "ceiling", ...base };
  if (aiMessageCount >= ceiling - 1) return { state: "approaching", ...base };
  if (aiMessageCount >= maxMsgs) return { state: "cap", ...base };
  return { state: "ok", ...base };
}

/**
 * A shop's floor: an employee that is not sales or booking, in a workspace with
 * a connected store. Its shoppers are not handed to a person for chatting long
 * (Omer, 2026-10-26: a webchat shopper was handed off at "כמה?", 15 minutes in).
 * A failed lookup is not a shop floor: the caps stay.
 */
export async function isShopFloorAgent(tenantId: string, role: string | null | undefined): Promise<boolean> {
  if (role === "sales" || role === "booking") return false;
  try {
    const stores = await prisma.tenantIntegration.count({
      where: { tenantId, status: "CONNECTED", integration: { slug: { in: ["woocommerce", "shopify"] } } },
    });
    return stores > 0;
  } catch (err: any) {
    console.warn("[AI-Bot] store lookup failed (non-fatal, caps stay):", err?.message);
    return false;
  }
}

/**
 * Deterministic escalation gates. Returns the machine-readable CASE that
 * fired (persisted so owners can see WHY the bot handed off) or null when
 * no gate tripped.
 */
export async function checkEscalationThresholds(
  conversationId: string,
  tenantId: string,
  config: { maxAutonomousMessages: number | null; maxAutonomousMinutes: number | null; role?: string | null },
  incomingText?: string,
): Promise<string | null> {
  // WHAT THIS COUNTS, precisely: outbound messages the AI chose to send.
  //
  // It is an autonomy budget - "how long has this bot been driving unattended"
  // - so it must not be charged for messages the SYSTEM caused. The approval
  // acknowledgement is exactly that: the customer asked for a cancellation,
  // the tool parked at an approval gate, and the bot said "this needs a quick
  // confirmation". Nobody chose that message, and waiting on a manager is not
  // the bot running away with a conversation. Charging it meant a cancellation
  // flow burned budget for the pause it was designed to take.
  //
  // The post-decision continuation is already exempt for a different reason:
  // it is written with source="approval_continuation", not "ai_bot".
  const aiMessageCount = await prisma.message.count({
    where: {
      conversationId,
      tenantId,
      direction: "OUTBOUND",
      metadata: { path: ["source"], equals: "ai_bot" },
      NOT: [
        { metadata: { path: ["kind"], equals: "bridge_ack_for_approval" } },
        // Replies, not the product cards that go with them (eval e9 W4).
        { messageType: { contains: "product" } },
      ],
    },
  });

  const maxMsgs = config.maxAutonomousMessages || 30;
  const hardCeiling = maxMsgs * 2;

  const budget = assessAutonomyBudget(aiMessageCount, maxMsgs);
  if (budget.state === "approaching") {
    // Warn BEFORE the wall. A conversation that is one turn from being taken
    // over should say so while the AI can still frame it, rather than stopping
    // mid-sentence and reappearing as a different party.
    console.log(
      `[AI-Bot] autonomy budget approaching ceiling (${aiMessageCount}/${hardCeiling}) conv=${conversationId}`,
    );
  }

  // Hard ceiling - true runaway-loop backstop, always escalates.
  if (budget.state === "ceiling") {
    console.log(`[AI-Bot] HARD ceiling reached (${aiMessageCount}/${hardCeiling}) for conversation ${conversationId} - escalating`);
    return "hard_message_ceiling";
  }

  // GOAL PRESERVATION: the soft message/time caps are autonomous-budget limits,
  // not a reason to abandon a live deal. When the objective is still viable - we
  // have a way to reach the customer (a contact email/phone) and they're engaged
  // (this runs on a fresh inbound) - suppress the soft caps so a hot lead one
  // message from booking isn't handed to a human just for crossing a counter.
  const conversation = await prisma.conversation.findUnique({
    where: { id: conversationId },
    select: { createdAt: true, channel: true, customerExternalId: true },
  });
  let hasReachPath = false;
  try {
    if (conversation) {
      const contact = await prisma.contact.findFirst({
        where: { tenantId, channel: conversation.channel, externalId: conversation.customerExternalId },
        select: { email: true, phone: true },
      });
      hasReachPath = !!(contact?.email || contact?.phone);
    }
  } catch (err: any) {
    console.warn("[AI-Bot] reach-path lookup failed (non-fatal):", err?.message);
  }
  // A scheduling request (book / move / cancel a meeting or demo) is an action
  // the AI can complete - never hand it to a human for crossing a counter. This
  // is the main reason a returning customer ("can we move the demo?") used to
  // auto-escalate. Treat such a turn as goal-viable.
  const schedulingIntent =
    /(reschedul|postpone|\bmove\b|cancel|book|schedule|לקבוע|לתאם|להזיז|לדחות|לבטל|לשנות|פגיש|דמו|demo|meeting)/i.test(
      incomingText || "",
    );
  const goalViable = hasReachPath || schedulingIntent; // engagement implied: runs on an inbound
  // The soft caps do not apply on a shop's floor; the hard ceiling above does.
  // Read only when a soft cap would fire, so an ordinary turn costs no query.
  let shopFloor: boolean | null = null;
  const onShopFloor = async () => (shopFloor ??= await isShopFloorAgent(tenantId, config.role));

  if (aiMessageCount >= maxMsgs) {
    if (await onShopFloor()) {
      console.log(`[AI-Bot] soft msg cap (${aiMessageCount}/${maxMsgs}) reached on a shop floor - NOT escalating conv=${conversationId}`);
    } else if (goalViable) {
      console.log(`[AI-Bot] soft msg cap (${aiMessageCount}/${maxMsgs}) reached but objective viable - NOT escalating (goal preservation) conv=${conversationId}`);
    } else {
      console.log(`[AI-Bot] Max messages reached (${aiMessageCount}/${maxMsgs}) for conversation ${conversationId}`);
      return "autonomous_message_cap";
    }
  }

  if (conversation) {
    // Measure the CURRENT autonomous burst, not the conversation's lifetime age.
    // A burst resets after a quiet gap (≥30m), so a customer returning hours/days
    // later doesn't trip the "AI ran too long" cap the instant they message.
    const BURST_RESET_MS = 30 * 60_000;
    let autonomousSinceMs = conversation.createdAt.getTime();
    try {
      // The last 50, oldest first (2026-10-25: `asc` + `take` read the first
      // 50, so a long conversation's burst was measured from its old messages).
      const recent = (await prisma.message.findMany({
        where: { conversationId, tenantId },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: 50,
        select: { createdAt: true },
      })).reverse();
      for (let i = 1; i < recent.length; i++) {
        const prev = new Date(recent[i - 1].createdAt).getTime();
        const cur = new Date(recent[i].createdAt).getTime();
        if (cur - prev >= BURST_RESET_MS) autonomousSinceMs = cur;
      }
      if (recent.length > 0) {
        const lastMs = new Date(recent[recent.length - 1].createdAt).getTime();
        if (Date.now() - lastMs >= BURST_RESET_MS) autonomousSinceMs = Date.now();
      }
    } catch (err: any) {
      console.warn("[AI-Bot] burst-start lookup failed (non-fatal):", err?.message);
    }
    const minutesElapsed = (Date.now() - autonomousSinceMs) / 60000;
    const maxMins = config.maxAutonomousMinutes || 15;
    if (minutesElapsed >= maxMins && !goalViable && !(await onShopFloor())) {
      console.log(`[AI-Bot] Max burst time reached (${Math.round(minutesElapsed)}m/${maxMins}m) for conversation ${conversationId}`);
      return "autonomous_time_cap";
    }
  }

  return null;
}

// A bare keyword like "נציג"/"agent"/"representative" is NOT a handoff request:
// it fires on questions ABOUT agents ("how many agents do you support?",
// "מה קורה כשזה מגיע לנציג?"). This short-circuits the LLM, so it must detect
// the customer's INTENT to reach a human - i.e. an ask/request verb paired with
// the human noun - not the noun alone. Mirrors the AI service's
// detectHumanHandoff() (services/ai/src/services/ai-bot.service.ts).
//
// \b doesn't work for Hebrew in JS (non-ASCII aren't word chars), so Hebrew
// patterns anchor on whitespace/start/end instead.
const HUMAN_HANDOFF_PATTERNS: RegExp[] = [
  // English - explicit request to be connected to a person.
  // `(?:an?\s+|the\s+)?` tolerates "a/an/the agent" (and no article).
  /\b(speak|talk|connect|chat|transfer|put me through)\s+(to|with|me)\s+(?:to\s+)?(?:an?\s+|the\s+)?(human|agent|person|someone|rep|representative)\b/i,
  /\b(can\s+i|i\s+(?:want|need|wanna|would like))\s+(to\s+)?(speak|talk|chat)\s+(to|with)\s+(?:an?\s+|the\s+)?(human|agent|person|someone|rep)\b/i,
  /\b(give|get|connect)\s+me\s+(?:to\s+)?(?:an?\s+|the\s+)?(human|agent|person|rep)\b/i,
  /\bnot\s+a\s+bot\b/i,
  // Hebrew - explicit request only
  /(?:^|\s)לדבר עם\s+(אדם|נציג|נציגה|מישהו|בנאדם)/,
  /(?:^|\s)תעבירו? אותי\s+(?:ל|אל)\s*(אדם|נציג|נציגה|מישהו)/,
  /(?:^|\s)(?:אני רוצה|אני צריך|תן לי|תני לי|אפשר)\s+(?:לדבר עם\s+)?(אדם|נציג|נציגה|בנאדם|אנושי)(?:\s|$|[.,!?])/,
  /(?:^|\s)נציג\s+(אנושי|אמיתי|בבקשה)(?:\s|$|[.,!?])/,
  /(?:^|\s)(אדם|בנאדם)\s+(אמיתי|אנושי)(?:\s|$|[.,!?])/,
];
function isHumanRequest(message: string): boolean {
  if (!message) return false;
  for (const re of HUMAN_HANDOFF_PATTERNS) if (re.test(message)) return true;
  return false;
}

// ─── Business hours (tenant-persisted; shared evaluator) ─────
const HEBREW_RE = /[֐-׿]/;

export async function getBusinessHoursState(
  tenantId: string,
): Promise<{ cfg: BusinessHoursConfig | null; state: BusinessOpenState }> {
  try {
    const raw = await readDurableSetting(tenantId, "businessHours");
    const cfg = parseBusinessHours(raw);
    return { cfg, state: evaluateBusinessHours(cfg) };
  } catch (err: any) {
    // Config store unreachable → behave as always-open. The bot answering
    // during closed hours is recoverable; the bot going mute is not.
    console.warn("[AI-Bot] business-hours read failed (treating as open):", err?.message);
    return { cfg: null, state: { configured: false, open: true, nextOpening: null, timezone: "UTC" } };
  }
}

/**
 * "silent" outside-hours policy: send the configured closed-hours response
 * (or a generated default carrying the REAL next opening time) instead of an
 * AI reply - at most once per closed window per conversation, so a customer
 * sending three messages overnight gets one notice, not three.
 */
/**
 * Await `call`; if it has not settled after `afterMs`, run `onHolding` once
 * (the customer's "one moment"). The call's own result or error is returned
 * unchanged, and the holding step never runs after it settled.
 */
export async function withHolding<T>(call: () => Promise<T>, onHolding: () => Promise<unknown> | void, afterMs: number): Promise<T> {
  const timer = setTimeout(() => { void onHolding(); }, afterMs);
  try {
    return await call();
  } finally {
    clearTimeout(timer);
  }
}

/** The worker waits this long for the AI's reply (AI_REPLY_TIMEOUT_MS, default 150s); past it is a failure. */
export function aiReplyTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.AI_REPLY_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? n : 150_000;
}

/** After this long with no reply the customer is told we are checking (AI_HOLDING_AFTER_MS, default 30s). */
export function holdingAfterMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.AI_HOLDING_AFTER_MS);
  return Number.isFinite(n) && n > 0 ? n : 30_000;
}

const HEBREW = /[\u0590-\u05FF]/;

/** One short, neutral holding line in the conversation's language. Fixed text: no model call on a slow turn. */
export function holdingLine(hebrew: boolean): string {
  return hebrew ? "רגע אחד, בודקים את זה בשבילך." : "One moment, checking that for you.";
}

/** Send the holding line once, the way the approval bridge ack is sent. */
export async function sendHoldingMessage(
  tenantId: string,
  conversationId: string,
  sendContext: any,
  incomingMessage: string,
): Promise<void> {
  // The same last check as the reply's: a hidden conversation gets no "one moment" either.
  if (await isConversationHidden(tenantId, conversationId, prisma)) {
    logHiddenSkip("holding_message", conversationId);
    return;
  }
  if (await personTookIt(tenantId, conversationId)) return;
  let hebrew = HEBREW.test(incomingMessage ?? "");
  if (!hebrew) {
    const recent = await prisma.message.findMany({
      where: { tenantId, conversationId, direction: "INBOUND" },
      orderBy: { createdAt: "desc" }, take: 5, select: { body: true },
    }).catch(() => [] as Array<{ body: string | null }>);
    hebrew = recent.some((m) => HEBREW.test(m.body ?? ""));
  }
  const text = holdingLine(hebrew);
  const adapter = getOutboundAdapter(sendContext.channel);
  if (!adapter) return;
  const extId = await adapter.sendTextMessage(
    sendContext.credentials,
    sendContext.channelAccountExternalId,
    sendContext.recipientId,
    text,
    undefined,
    await emailThreadFor(tenantId, conversationId, sendContext.channel),
  );
  const msg = await prisma.message.create({
    data: {
      tenantId, conversationId, channel: sendContext.channel, direction: "OUTBOUND",
      body: text, senderName: "AI Bot", externalMessageId: extId, status: extId ? "SENT" : "FAILED",
      metadata: { source: "ai_bot", kind: "holding" },
    },
  });
  if (extId) await prisma.conversation.update({ where: { id: conversationId }, data: { lastMessageAt: msg.createdAt } });
  await publishEvent({ event: "message:new", tenantId, data: { message: msg, conversationId, channel: sendContext.channel } });
  console.log(`[AI-Bot] slow turn: holding message sent conv=${conversationId}`);
}

async function sendClosedHoursAutoReply(
  tenantId: string,
  conversationId: string,
  incomingMessage: string,
  sendContext: SendContext,
  biz: { cfg: BusinessHoursConfig | null; state: BusinessOpenState },
): Promise<void> {
  // Dedupe: an auto-reply already sent after the last opening? The next
  // opening is at most a week away, so "within the last 24h" bounds one
  // closed window for any realistic schedule without tracking window edges.
  const recent = await prisma.message.findFirst({
    where: {
      tenantId,
      conversationId,
      direction: "OUTBOUND",
      createdAt: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
      metadata: { path: ["closedHoursAutoReply"], equals: true },
    },
    select: { id: true },
  });
  if (recent) return;

  const he = HEBREW_RE.test(incomingMessage || "");
  const when = describeNextOpening(biz.state, he ? "he" : "en");
  const body =
    biz.cfg?.autoResponse?.trim() ||
    (he
      ? `תודה שפניתם אלינו! אנחנו כרגע סגורים. נחזור לפעילות ${when} ונענה לכם אז.`
      : `Thanks for reaching out! We're currently closed. We'll be back ${when} and will reply then.`);

  const adapter = getOutboundAdapter(sendContext.channel);
  if (!adapter) return;
  let extId: string | null = null;
  let sendErrorMessage: string | null = null;
  try {
    extId = await adapter.sendTextMessage(
      sendContext.credentials,
      sendContext.channelAccountExternalId,
      sendContext.recipientId,
      body,
      undefined,
      await emailThreadFor(tenantId, conversationId, sendContext.channel),
    );
  } catch (err: any) {
    sendErrorMessage = describeSendError(err, sendContext.channel).errorMessage;
    console.warn("[AI-Bot] closed-hours auto-reply send failed:", sendErrorMessage);
  }
  await prisma.message.create({
    data: {
      tenantId,
      conversationId,
      channel: sendContext.channel,
      direction: "OUTBOUND",
      body,
      senderName: "AI Bot",
      externalMessageId: extId,
      status: extId ? "SENT" : "FAILED",
      errorMessage: sendErrorMessage || undefined,
      metadata: { source: "ai_bot", closedHoursAutoReply: true },
    },
  });
  await publishEvent({ event: "conversation:updated", tenantId, data: { id: conversationId } });
}

/**
 * What a hand-over becomes on a "none" account: no escalation, nobody assigned, the AI keeps the conversation. The
 * customer gets the no-person line, except when the AI itself could not answer (it failed, it is paused, the units are
 * used up): "I'm here to help" would not be true, so nothing is sent. An ask for a person is marked and alerted.
 */
export const AI_UNAVAILABLE_CASE = /^(?:ai_service_failure|agent_paused|billing_blocked)/;
export function noPersonLineForCase(caseName: string | undefined, sample: string): string | null {
  if (AI_UNAVAILABLE_CASE.test(String(caseName ?? ""))) return null;
  return NO_PERSON_LINE[/[\u0590-\u05FF]/.test(sample) || !sample.trim() ? "he" : "en"];
}
export function noPersonAlertForCase(caseName: string | undefined): NoPersonAlert | null {
  return /^customer_requested_human/.test(String(caseName ?? "")) ? "asked_for_person" : null;
}
async function noPersonInPlaceOfHandover(
  tenantId: string,
  conversationId: string,
  sendContext: SendContext,
  aiAgentId: string | undefined,
  reason: { case: string; customerLine?: string; viaOutbox?: (text: string, metadata: Record<string, unknown>) => Promise<void> } | undefined,
): Promise<void> {
  const last = await prisma.message.findFirst({ where: { tenantId, conversationId, direction: "INBOUND" }, orderBy: { createdAt: "desc" }, select: { body: true } }).catch(() => null);
  const line = noPersonLineForCase(reason?.case, String(last?.body ?? reason?.customerLine ?? ""));
  const meta = { source: "ai_bot", handoverOff: true, ...(reason ? { escalationCase: reason.case } : {}) };
  if (line && reason?.viaOutbox) {
    await reason.viaOutbox(line, meta).catch((err: any) => console.warn(`[AI-Bot] no-person line outbox write failed:`, err?.message));
  } else if (line) {
    const adapter = getOutboundAdapter(sendContext.channel);
    let extId: string | null = null;
    let errorMessage: string | null = null;
    try {
      if (adapter) extId = await adapter.sendTextMessage(sendContext.credentials, sendContext.channelAccountExternalId, sendContext.recipientId, line, undefined, await emailThreadFor(tenantId, conversationId, sendContext.channel));
    } catch (err: any) {
      errorMessage = describeSendError(err, sendContext.channel).errorMessage;
    }
    const row = await prisma.message.create({
      data: { tenantId, conversationId, channel: sendContext.channel, direction: "OUTBOUND", body: line, senderName: "AI Bot", externalMessageId: extId, status: extId ? "SENT" : "FAILED", errorMessage: errorMessage || undefined, metadata: meta },
    }).catch(() => null);
    if (row) await publishEvent({ event: "message:new", tenantId, data: { message: row, conversationId, channel: sendContext.channel } }).catch(() => {});
  }
  await prisma.auditLog.create({
    data: { tenantId, actorType: "ai", action: "ai.handover_unavailable", targetType: "conversation", targetId: conversationId, metadata: { engine: "legacy", case: reason?.case ?? null, told: !!line } },
  }).catch((err: any) => console.error(`[AI-Bot] audit of a suppressed hand-over failed:`, err?.message));
  const kind = noPersonAlertForCase(reason?.case);
  if (kind) await alertNoPerson({ tenantId, conversationId, kind, aiAgentId: aiAgentId ?? null, engine: "legacy" }).catch(() => false);
}

export async function escalateToHuman(
  tenantId: string,
  conversationId: string,
  sendContext: SendContext,
  fallbackMessage: string,
  aiAgentId?: string,
  // viaOutbox (reply engine v3): the handoff line is written to the outbox and sent by outgoing-worker,
  // never by this process; the row it writes carries the same escalation metadata.
  reason?: { case: string; summary?: string; notify?: boolean; customerLine?: string; viaOutbox?: (text: string, metadata: Record<string, unknown>) => Promise<void> },
): Promise<void> {
  // A hidden conversation is not escalated: no handoff line to the customer, no team alert.
  if (await isConversationHidden(tenantId, conversationId, prisma)) {
    logHiddenSkip("escalation", conversationId);
    return;
  }
  // A person already has it: no handoff line over their conversation.
  if (await personTookIt(tenantId, conversationId)) {
    console.log(`[AI-Bot] conv=${conversationId}: escalation skipped, a person took the conversation during the turn`);
    return;
  }
  // "None" (2026-12-09, Omer): nobody takes a hand-over on this account, from any path that still reaches here.
  if (await Promise.resolve().then(() => handoverOffFor(tenantId, conversationId)).catch(() => false)) {
    await noPersonInPlaceOfHandover(tenantId, conversationId, sendContext, aiAgentId, reason);
    return;
  }
  const adapter = getOutboundAdapter(sendContext.channel);
  if (!adapter) return;

  // Every handoff must know whether the business is OPEN: telling a customer
  // "connecting you with a person" at 2am implies availability that doesn't
  // exist. Evaluated here - the single choke point every escalation path
  // (limits, keywords, model-decided, AI failure, paused agent) runs through.
  const biz = await getBusinessHoursState(tenantId);
  const closed = biz.state.configured && !biz.state.open;

  // Generate the customer-facing handoff message via AI so it lands in
  // the conversation's language (Hebrew/English/Arabic/…) and stays in
  // the agent's voice. Falls back to the agent's configured static
  // `escalationMessage` if the oneshot fails - never block the actual
  // escalation just because copywriting hiccupped.
  // The automation step's own hand-over message when it sets one (2026-11-29, Omer), sent as written; else the engine's
  // own fixed line when it gave one (Omer's approved wording, 2026-11-23); else generated as before.
  const stepLine = await Promise.resolve().then(() => handoverMessageFor(tenantId, conversationId, aiAgentId ?? null)).catch(() => null);
  let escalationMessage = stepLine || reason?.customerLine?.trim() || await generateEscalationHandoff(
    tenantId,
    conversationId,
    aiAgentId,
    fallbackMessage,
    closed,
  );

  if (closed) {
    // Deterministic availability line - appended AFTER generation so the real
    // next-opening time always reaches the customer even when the oneshot
    // fell back to the static message. Owner-written copy wins when set.
    const he = HEBREW_RE.test(escalationMessage);
    const custom = biz.cfg?.outsideHoursHandoffMessage?.trim();
    const when = describeNextOpening(biz.state, he ? "he" : "en");
    const line = custom ||
      (he
        ? `הצוות שלנו כרגע מחוץ לשעות הפעילות - נציג יחזור אליכם ${when}.`
        : `Our team is currently outside business hours - a representative will get back to you ${when}.`);
    escalationMessage = `${escalationMessage}\n${line}`;
  }

  // The adapter THROWS on provider errors (bad number, closed 24h window,
  // template required) despite the `string | null` signature. A failed SEND
  // must never abort the ESCALATION itself - the human takeover and the
  // audit trail matter more than the courtesy message. Degrade to a FAILED
  // message row and continue.
  const escalationMeta = {
    source: "ai_bot",
    escalation: true,
    aiGenerated: !stepLine && escalationMessage !== fallbackMessage,
    ...(stepLine ? { handoverMessageFrom: "automation" } : {}),
    ...(reason ? { escalationCase: reason.case, ...(reason.summary ? { escalationSummary: reason.summary } : {}) } : {}),
  };
  if (reason?.viaOutbox) {
    await reason.viaOutbox(escalationMessage, escalationMeta).catch((err: any) =>
      console.warn(`[AI-Bot] escalation handoff outbox write failed (continuing with handover):`, err?.message),
    );
  } else {
  let extId: string | null = null;
  let escSendError: ProviderSendError | null = null;
  let escSendErrorMessage: string | null = null;
  try {
    extId = await adapter.sendTextMessage(
      sendContext.credentials,
      sendContext.channelAccountExternalId,
      sendContext.recipientId,
      escalationMessage,
      undefined,
      await emailThreadFor(tenantId, conversationId, sendContext.channel),
    );
  } catch (err: any) {
    const described = describeSendError(err, sendContext.channel);
    escSendError = described.sendError;
    escSendErrorMessage = described.errorMessage;
    console.warn(`[AI-Bot] escalation handoff send failed (continuing with handover):`, JSON.stringify(escSendError));
  }

  await prisma.message.create({
    data: {
      tenantId,
      conversationId,
      channel: sendContext.channel,
      direction: "OUTBOUND",
      body: escalationMessage,
      senderName: "AI Bot",
      externalMessageId: extId,
      status: extId ? "SENT" : "FAILED",
      errorMessage: escSendErrorMessage || undefined,
      metadata: {
        ...escalationMeta,
        ...(escSendError ? { sendError: escSendError } : {}),
      },
    },
  });
  }

  // Ownership follows the handoff. Leaving this as "ai_agent" (or "flow")
  // described a conversation the AI had just handed away as still being driven
  // by it, which is what let a refused AI turn keep presenting itself as an
  // AI-owned conversation. recordHandover writes the column and the history in
  // one transaction, so the two cannot drift.
  const handover = await recordHandover({
    tenantId,
    conversationId,
    to: "human",
    reason: "escalation",
    data: { isHandedOver: true, status: "WAITING" },
  });
  // The business's "when the AI hands over" automations (2026-11-26, Omer: the user-facing way): one run per hand-over
  // (the handover row is the event key). When one runs, it decides whom and what to send; the setting below is then
  // not applied. Best-effort: a failed run never undoes the hand-over.
  let automated = false;
  if (handover) {
    try {
      const { runAutomationsForEvent } = await import("./automation-runner.service");
      // Typed (no cast): Conversation has no contactId (2026-11-26, prod: the cast hid it, and every hand-over's
      // automations threw before running).
      const conv = await prisma.conversation.findFirst({ where: { id: conversationId, tenantId }, select: { channelAccountId: true } });
      const r = await runAutomationsForEvent({
        tenantId, types: ["ai_handover"], eventKey: `handover:${(handover as any).id}`, conversationId,
        contactId: null, channel: String(sendContext.channel ?? "").toLowerCase(), message: "",
        channelAccountId: conv?.channelAccountId ?? null, aiAgentId: aiAgentId ?? null,
      });
      automated = r.runs.length > 0;
      if (automated) console.log(`[handover] automations ran conv=${conversationId} runs=${r.runs.map((x) => `${x.flowId}:${x.status}`).join(",")}`);
    } catch (err: any) {
      console.warn(`[handover] automations failed conv=${conversationId}: ${err?.message ?? err}`);
    }
  }
  // Whom it goes to (2026-11-26, Omer: NE'A): the hand-over policy of this number, this employee or the workspace;
  // with none set, a workspace of one gives it to that one (sole-member.ts), as before.
  // Automations that left it with nobody: the account's active handler, if it has one (2026-11-29).
  const automatedAssignment = async () => {
    const current = (await prisma.conversation.findFirst({ where: { id: conversationId, tenantId }, select: { assignedAgentId: true } }))?.assignedAgentId ?? null;
    const handler = current ? null : await assignChannelHandler(tenantId, conversationId);
    return handler
      ? { assignedAgentId: handler as string | null, departmentId: null, via: "user" as const, policy: null }
      : { assignedAgentId: current as string | null, departmentId: null, via: "automation" as const, policy: null };
  };
  const assignment = automated ? await automatedAssignment() : await assignOnAiHandover(tenantId, conversationId, aiAgentId ?? null);
  const soleMember = assignment.assignedAgentId;
  // Outside the business hours with the step's "defer" (2026-11-29, Omer): handed over and in the queue as always, but
  // the team's alerts wait for the next opening (deferred-alert.ts), and are dropped if a person took it by then.
  const { heldAlertUntil } = await import("./deferred-alert");
  const deferUntil = assignment.policy?.outsideHours === "defer"
    ? heldAlertUntil("defer", (await getBusinessHoursState(tenantId).catch(() => null))?.state ?? null)
    : null;
  if (!deferUntil && assignment.assignedAgentId && (assignment.via === "user" || assignment.via === "department")) {
    emitAssigned({ tenantId, conversationId, userId: assignment.assignedAgentId, channel: sendContext.channel });
  }

  await prisma.message.create({
    data: {
      tenantId,
      conversationId,
      channel: sendContext.channel,
      direction: "INBOUND",
      body: "",
      messageType: "system",
      senderName: "System",
      status: "DELIVERED",
      metadata: {
        systemEvent: "ai_bot_escalation",
        // Why the bot handed off - rendered on the inbox divider so the
        // handover is explainable, not a bare label.
        ...(reason ? { escalationCase: reason.case, ...(reason.summary ? { escalationSummary: reason.summary } : {}) } : {}),
      },
    },
  });

  await publishEvent({
    event: "conversation:updated",
    tenantId,
    // The channel too: the visitor relay tells the widget only for its own channels (2026-11-28, Teva: without it the
    // bot's own hand-over never reached the web chat or Shopify chat, and the typing dots stayed).
    data: { id: conversationId, channel: sendContext.channel, isHandedOver: true, ...(soleMember ? { status: "OPEN", assignedAgentId: soleMember } : { status: "WAITING" }), ...(assignment.departmentId ? { departmentId: assignment.departmentId } : {}), ...(reason ? { escalationCase: reason.case } : {}) },
  });

  // The assigned person's first message, after the hand-over line (once, never over a person's own reply).
  if (handover && assignment.assignedAgentId && assignment.policy?.firstMessage.value) {
    await sendHandoverGreeting({
      tenantId, conversationId, assignedAgentId: assignment.assignedAgentId,
      firstMessage: assignment.policy.firstMessage.value, handoverAt: new Date((handover as any).at ?? Date.now()),
    }).catch((err: any) => console.warn(`[handover-greeting] conv=${conversationId}: ${err?.message ?? err}`));
  }

  // Tell the team (the notifications service routes it), unless the AI turn
  // that decided this escalation already did.
  if (deferUntil) {
    const { scheduleDeferredAlert } = await import("./deferred-alert");
    await scheduleDeferredAlert({
      tenantId, conversationId, at: deferUntil, handoverAt: new Date(),
      escalation: reason?.notify !== false ? { agentId: aiAgentId ?? undefined, reason: reason?.case ?? "handoff", summary: reason?.summary } : null,
      assignedUserId: assignment.assignedAgentId && (assignment.via === "user" || assignment.via === "department") ? assignment.assignedAgentId : null,
      channel: String(sendContext.channel ?? ""),
    }).catch((err: any) => {
      // Never silent: unschedulable, the alert goes now.
      console.warn(`[handover] deferred alert not scheduled conv=${conversationId}: ${err?.message ?? err}`);
      if (reason?.notify !== false) emitEscalated({ tenantId, conversationId, agentId: aiAgentId, reason: reason?.case ?? "handoff", summary: reason?.summary });
    });
    return;
  }
  if (reason?.notify !== false) {
    emitEscalated({ tenantId, conversationId, agentId: aiAgentId, reason: reason?.case ?? "handoff", summary: reason?.summary });
  }
}

/**
 * Produce a natural-language escalation handoff message in the customer's
 * language by calling the AI service's oneshot endpoint. Mirrors the
 * approval-bridge-ack pattern: pulls the recent inbound messages so the
 * model can detect language even when the latest message is language-
 * less (an emoji, "ok", a number).
 *
 * Falls back to the agent's configured static `escalationMessage` when
 * the oneshot fails - never block the actual handoff because copywriting
 * hiccupped. The agent-level static remains the safety net that ships in
 * a known language and tone.
 */
async function generateEscalationHandoff(
  tenantId: string,
  conversationId: string,
  aiAgentId: string | undefined,
  fallback: string,
  outsideBusinessHours = false,
): Promise<string> {
  if (!aiAgentId) return fallback;
  let inboundSample = "";
  try {
    const recentInbound = await prisma.message.findMany({
      where: { tenantId, conversationId, direction: "INBOUND" },
      orderBy: { createdAt: "desc" },
      take: 5,
      select: { body: true },
    });
    inboundSample = recentInbound
      .map((m) => m.body?.trim())
      .filter((s): s is string => !!s)
      .reverse()
      .join("\n");
    if (!inboundSample) return fallback;

    const userInput =
      `[INTERNAL CONTEXT - do not echo to the customer]\n` +
      `Customer's recent messages (oldest → newest):\n${inboundSample}\n\n` +
      `TASK: Send ONE short reply (max one sentence) telling the customer that you're connecting them with a human team member who will continue from here.\n` +
      `Rules:\n` +
      `- Detect the language from the FIRST customer message above (or any earlier non-trivial message). Reply in THAT language. If any message contains Hebrew characters, the language is Hebrew. If Arabic characters, the language is Arabic. Do not default to English.\n` +
      `- Tone: warm, brief, like a human typing a quick handoff note.\n` +
      `- Do NOT mention the CRM, lead creation, or any internal system.\n` +
      `- Do NOT promise a specific response time unless it is implicit in the conversation.\n` +
      `- Do NOT add greetings like "Hi" or sign-offs.\n` +
      (outsideBusinessHours
        ? `- The human team is OUTSIDE business hours right now: say a team member will follow up, but do NOT imply anyone is available immediately (no "right away", "shortly", "connecting you now").\n`
        : "");

    const res = await axios.post(
      `${AI_SERVICE_URL}/api/ai-bot/oneshot`,
      { tenantId, aiAgentId, userInput, feature: "escalation_handoff", maxTokens: 80 },
      {
        headers: { "X-Internal-Key": INTERNAL_SERVICE_KEY, "Content-Type": "application/json" },
        timeout: 15_000,
      },
    );
    const reply = (res.data as { reply?: string | null } | undefined)?.reply;
    if (reply && reply.trim()) return reply.trim();
  } catch (err: any) {
    console.warn("[AI-Bot] escalation oneshot failed; falling back to static:", err?.message);
  }
  return localizedFallback(fallback, inboundSample);
}

// ─── One-shot reply (delegated to AI service) ──────────────
//
// Used by the comment-trigger walker for `send_comment_reply` (mode=ai).
// Worker keeps the public-comment side effect; the LLM call itself goes
// through AI service so all OpenAI traffic stays in one place.

export async function generateOneShotReply(
  tenantId: string,
  aiAgentId: string,
  userInput: string,
  options: { maxTokens?: number; feature?: string; comment?: { target: "public" | "dm"; instructions?: string; postCaption?: string } } = {},
): Promise<string | null> {
  try {
    const res = await axios.post(
      `${AI_SERVICE_URL}/api/ai-bot/oneshot`,
      {
        tenantId,
        aiAgentId,
        userInput,
        maxTokens: options.maxTokens,
        feature: options.feature,
        ...(options.comment ? { comment: options.comment } : {}),
      },
      {
        headers: { "X-Internal-Key": INTERNAL_SERVICE_KEY, "Content-Type": "application/json" },
        timeout: 30_000,
      },
    );
    const data = res.data as { reply: string | null };
    return data.reply || null;
  } catch (err: any) {
    console.error("[AI-OneShot] AI service call failed:", err.response?.data || err.message);
    return null;
  }
}
