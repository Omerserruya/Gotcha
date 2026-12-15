/**
 * The late-match follow-up (2026-12-15, contract with Instagram-Team, Supervisor approved). A turn answered before
 * the picture's product match was ready; the ai side says so with result.lateMatch. One delayed job per picture
 * (20 s, job id late-<pictureMessageId>, so BullMQ drops a second one) asks POST /api/ai-bot/v3/late-match once:
 * - not the AI's conversation any more: dropped;
 * - the conversation lock is busy: dropped (a live turn is running and reads the cached match itself);
 * - send:false, an error, or nothing to say: logged and dropped. No retry, no hand-over, no alert;
 * - otherwise the reply goes out exactly as a v3 reply does (the outbox row, cards after the reply text), under
 *   the turn id late-<pictureMessageId>.
 * Off unless ENGINE_V3_LATE_MATCH is on (every v3 tenant) or lists the tenant ids. The ai side keeps its own dedupe.
 */
import axios from "axios";
import { acquireConversationLock, releaseConversationLock, getInternalServiceKey, v3Enabled } from "@chatcenter/shared";

export const LATE_MATCH_DELAY_MS = 20_000;
export const LATE_MATCH_JOB = "late-match";
const AI_SERVICE_URL = process.env.AI_SERVICE_URL || "http://ai:4006";

export interface LateMatchJob {
  tenantId: string;
  conversationId: string;
  aiAgentId: string;
  /** The finished turn's id: the ai side's trace links the two. */
  turnId: string;
  pictureMessageId: string;
}
export interface LateMatchResult {
  send?: boolean;
  why?: string;
  reply?: string | null;
  structuredMessages?: Array<{ messageType: string; body: string; metadata: Record<string, unknown> }>;
  quickReplies?: string[];
  auditId?: string | null;
}

/** ENGINE_V3_LATE_MATCH: unset/off = off; on/true/1 = every v3 tenant; otherwise a comma list of tenant ids. */
export function lateMatchEnabled(tenantId: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = String(env.ENGINE_V3_LATE_MATCH ?? "").trim();
  if (!raw || /^(off|false|0|no)$/i.test(raw)) return false;
  if (!v3Enabled(tenantId, env)) return false;
  if (/^(on|true|1|yes)$/i.test(raw)) return true;
  return raw.split(",").map((s) => s.trim()).filter(Boolean).includes(tenantId);
}

export const lateTurnId = (pictureMessageId: string) => `late-${pictureMessageId}`;

export interface LateMatchEffects {
  stillOurs: (tenantId: string, conversationId: string) => Promise<boolean>;
  lock: (conversationId: string, owner: string, ttlMs: number) => Promise<boolean>;
  unlock: (conversationId: string, owner: string) => Promise<unknown>;
  ask: (job: LateMatchJob, timeoutMs: number) => Promise<LateMatchResult>;
  writeOutbox: (args: { tenantId: string; conversationId: string; turnId: string; body: string; metadata: Record<string, unknown>; part: number }) => Promise<string | null>;
  timeoutMs: () => number;
  log: (line: string) => void;
}

export type LateMatchOutcome = "sent" | "not_ours" | "busy" | "declined" | "failed" | "nothing";

export async function runLateMatchJob(job: LateMatchJob, fx: LateMatchEffects): Promise<LateMatchOutcome> {
  const tag = `[v3-late] conv=${job.conversationId} picture=${job.pictureMessageId}`;
  if (!(await fx.stillOurs(job.tenantId, job.conversationId))) { fx.log(`${tag}: not the AI's conversation, dropped`); return "not_ours"; }
  const owner = lateTurnId(job.pictureMessageId);
  // Held for the whole call (the turn lock is 30 s and the call may take the v3 timeout), released after.
  if (!(await fx.lock(job.conversationId, owner, fx.timeoutMs() + 10_000))) { fx.log(`${tag}: a turn holds the conversation, dropped`); return "busy"; }
  try {
    let r: LateMatchResult;
    try {
      r = await fx.ask(job, fx.timeoutMs());
    } catch (err: any) {
      fx.log(`${tag}: late-match call failed, dropped: ${err?.message ?? err}`);
      return "failed";
    }
    if (!r || r.send === false) { fx.log(`${tag}: nothing to send (${r?.why ?? "send:false"})`); return "declined"; }
    const reply = typeof r.reply === "string" ? r.reply.trim() : "";
    // The cards ride on the reply's outbox row (v3-outbox.ts): no text row, no cards.
    if (!reply) { fx.log(`${tag}: no reply text${r.structuredMessages?.length ? " (cards need a reply line)" : ""}, dropped`); return "nothing"; }
    const outboxId = await fx.writeOutbox({
      tenantId: job.tenantId, conversationId: job.conversationId, turnId: owner, body: reply, part: 0,
      metadata: {
        source: "ai_bot", engine: "v3", turnId: owner, lateMatch: { pictureMessageId: job.pictureMessageId, afterTurnId: job.turnId },
        ...(r.auditId ? { auditId: r.auditId } : {}),
        ...(r.structuredMessages?.length ? { v3Cards: r.structuredMessages } : {}),
        ...(Array.isArray(r.quickReplies) && r.quickReplies.length ? { quickReplies: r.quickReplies.filter((x) => typeof x === "string").slice(0, 5) } : {}),
      },
    });
    fx.log(`${tag}: ${outboxId ? `sent outbox=${outboxId}` : "outbox refused"}`);
    return outboxId ? "sent" : "failed";
  } finally {
    await Promise.resolve(fx.unlock(job.conversationId, owner)).catch(() => undefined);
  }
}

/** POST /api/ai-bot/v3/late-match, the same headers as /v3/turn. */
export async function askLateMatch(job: LateMatchJob, timeoutMs: number): Promise<LateMatchResult> {
  const res = await axios.post(`${AI_SERVICE_URL}/api/ai-bot/v3/late-match`, {
    tenantId: job.tenantId, conversationId: job.conversationId, aiAgentId: job.aiAgentId, turnId: job.turnId, pictureMessageId: job.pictureMessageId,
  }, { headers: { "X-Internal-Key": getInternalServiceKey(), "Content-Type": "application/json" }, timeout: timeoutMs + 5000 });
  return res.data as LateMatchResult;
}

export const liveLock = (conversationId: string, owner: string, ttlMs: number) => acquireConversationLock(conversationId, owner, undefined, ttlMs);
export const liveUnlock = (conversationId: string, owner: string) => releaseConversationLock(conversationId, owner);
