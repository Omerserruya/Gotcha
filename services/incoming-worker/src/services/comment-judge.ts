/**
 * "AI decides on the comment" (Instagram plan P4 / B5, 2026-12-14; Backend-Team's conditions 12-14): the decision for
 * one comment. The comment walker (comment-trigger.service.ts, node ai_comment_judge) takes it and either logs it as a
 * proposal (watch mode, the default) or follows the outcome's branch (live).
 *
 * In order, and never throwing:
 * 1. Our own account's comment: none, no model.
 * 2. The step's rules (comment-judge-rules.ts), in code: the first that holds decides. A rule that forces none, hide
 *    or person, or moves the person to DM for the AI employee, needs no model.
 * 3. Otherwise services/ai decides (/internal/comment-judge, at most JUDGE_TIMEOUT_MS): a failure is none, decidedBy
 *    "error", never a reply and never a hand-over.
 * 4. Meta's window: a comment older than 7 days takes no private reply, so a DM outcome falls back (public_dm to
 *    public, dm to person).
 * hide is only ever proposed, in both modes: the walker never hides a comment.
 */
import { prisma, getInternalServiceKey } from "@chatcenter/shared";
import { firstRule, intentsOf, type JudgeOutcome, JUDGE_OUTCOMES } from "./comment-judge-rules";

const AI_SERVICE_URL = process.env.AI_SERVICE_URL || "http://ai:4006";
export const JUDGE_TIMEOUT_MS = 8000;
export const PRIVATE_REPLY_DAYS = 7;

export type DecidedBy = "rule" | "model" | "error" | "own_comment";

export interface JudgeDecision {
  outcome: JudgeOutcome;
  publicText: string | null;
  dmText: string | null;
  decidedBy: DecidedBy;
  ruleId?: string;
  reason: string;
  mode: "watch" | "live";
  /** Set when a rule moves the person to DM and hands the conversation to this AI employee. */
  aiAgentId?: string;
  /** Logged only, nothing sent: watch mode, or hide in either mode. */
  proposedOnly: boolean;
  intents: string[];
  policy?: string[];
  /** What a later approval needs to act (phase 2): the comment and where it came from. */
  source: { channel: string; channelAccountId: string; comment: JudgeComment & { fromUsername?: string; postPermalink?: string } };
  /** Approval (phase 2): who and when, set when a person approved or rejected the proposal. */
  approvedBy?: string;
  approvedAt?: string;
  rejectedBy?: string;
  rejectedAt?: string;
}

export interface JudgeComment { commentId: string; postId: string; text: string; fromUserId: string; timestamp?: string }

export interface JudgeDeps {
  db?: any;
  fetch?: typeof fetch;
  now?: () => number;
  timeZone?: string;
}

function hourIn(at: number, timeZone: string): number {
  try {
    return Number(new Intl.DateTimeFormat("en-GB", { hour: "2-digit", hourCycle: "h23", timeZone }).format(new Date(at)));
  } catch {
    return new Date(at).getUTCHours();
  }
}

async function facts(tenantId: string, channelAccountId: string, c: JudgeComment, db: any) {
  const convs = await db.conversation.findMany({
    where: { tenantId, channelAccountId, customerExternalId: c.fromUserId },
    select: { status: true },
    take: 5,
  }).catch(() => []);
  const content = await db.instagramContent.findFirst({
    where: { tenantId, mediaId: c.postId },
    select: { caption: true, matches: { where: { status: { in: ["confirmed", "proposed"] } }, select: { title: true }, take: 5 } },
  }).catch(() => null);
  return {
    knownCustomer: convs.length > 0,
    openDm: convs.some((x: any) => String(x.status) !== "CLOSED"),
    products: (content?.matches ?? []).map((m: any) => String(m.title ?? "")).filter(Boolean),
    savedCaption: content?.caption ?? null,
  };
}

async function askModel(tenantId: string, body: Record<string, unknown>, deps: JudgeDeps): Promise<any> {
  const res = await (deps.fetch ?? fetch)(`${AI_SERVICE_URL.replace(/\/$/, "")}/internal/comment-judge`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Internal-Key": getInternalServiceKey(), "x-tenant-id": tenantId },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(JUDGE_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`judge ${res.status}`);
  return res.json();
}

/** The decision for one comment. Never throws. */
export async function decideComment(
  args: { tenantId: string; channel?: string; channelAccountId: string; accountExternalId: string; comment: JudgeComment & { fromUsername?: string; postPermalink?: string }; postCaption: string | null; node: { data?: any } },
  deps: JudgeDeps = {},
): Promise<JudgeDecision> {
  const data = args.node.data ?? {};
  const mode: "watch" | "live" = data.mode === "live" ? "live" : "watch";
  const noPricesInPublic = data.noPricesInPublic !== false;
  const now = (deps.now ?? Date.now)();
  const intents = intentsOf(args.comment.text);
  const c = args.comment;
  const source = {
    channel: String(args.channel ?? ""), channelAccountId: args.channelAccountId,
    comment: { commentId: c.commentId, postId: c.postId, text: c.text, fromUserId: c.fromUserId, ...(c.fromUsername ? { fromUsername: c.fromUsername } : {}), ...(c.postPermalink ? { postPermalink: c.postPermalink } : {}), ...(c.timestamp ? { timestamp: c.timestamp } : {}) },
  };
  const done = (d: Omit<JudgeDecision, "mode" | "proposedOnly" | "intents" | "source">): JudgeDecision => ({ ...d, mode, intents, proposedOnly: mode === "watch" || d.outcome === "hide", source });

  if (args.comment.fromUserId && args.comment.fromUserId === args.accountExternalId) {
    return done({ outcome: "none", publicText: null, dmText: null, decidedBy: "own_comment", reason: "our own comment" });
  }
  try {
    const db = deps.db ?? prisma;
    const f = await facts(args.tenantId, args.channelAccountId, args.comment, db);
    const rule = firstRule(data.rules, { text: args.comment.text, postId: args.comment.postId, knownCustomer: f.knownCustomer, openDm: f.openDm, hour: hourIn(now, deps.timeZone ?? data.timeZone ?? "Asia/Jerusalem") });

    let d: Omit<JudgeDecision, "mode" | "proposedOnly" | "intents" | "source">;
    if (rule?.action === "person" || (rule?.outcome && ["none", "hide", "person"].includes(rule.outcome))) {
      d = { outcome: rule.action === "person" ? "person" : rule.outcome!, publicText: null, dmText: null, decidedBy: "rule", ruleId: rule.ruleId, reason: "rule" };
    } else if (rule?.action === "dm_to_ai") {
      const aiAgentId = String(data.aiAgentId ?? "").trim();
      d = aiAgentId
        ? { outcome: "dm", publicText: null, dmText: null, decidedBy: "rule", ruleId: rule.ruleId, reason: "rule: to the AI employee in DM", aiAgentId }
        : { outcome: "person", publicText: null, dmText: null, decidedBy: "rule", ruleId: rule.ruleId, reason: "rule: to the AI employee, but the step names none" };
    } else {
      let r: any;
      try {
        r = await askModel(args.tenantId, {
          comment: args.comment.text,
          postCaption: args.postCaption ?? f.savedCaption,
          products: f.products,
          knownCustomer: f.knownCustomer,
          openDm: f.openDm,
          policy: { noPricesInPublic },
          instruction: typeof data.instruction === "string" ? data.instruction : null,
          forcedOutcome: rule?.outcome ?? null,
        }, deps);
      } catch (err: any) {
        return done({ outcome: "none", publicText: null, dmText: null, decidedBy: "error", reason: `judge failed: ${String(err?.message ?? err).slice(0, 80)}` });
      }
      if (r?.error || !JUDGE_OUTCOMES.includes(r?.outcome)) {
        return done({ outcome: "none", publicText: null, dmText: null, decidedBy: "error", reason: String(r?.reason ?? "judge_unavailable") });
      }
      d = {
        outcome: r.outcome, publicText: r.publicText ?? null, dmText: r.dmText ?? null,
        decidedBy: rule ? "rule" : "model", ...(rule ? { ruleId: rule.ruleId } : {}), reason: String(r.reason ?? "model").slice(0, 200),
        ...(Array.isArray(r.policy) ? { policy: r.policy } : {}),
      };
      if (rule?.action === "never_public" && (d.outcome === "public" || d.outcome === "public_dm")) {
        d = { ...d, outcome: d.dmText || d.publicText ? "dm" : "person", dmText: d.dmText || d.publicText, publicText: null, policy: [...(d.policy ?? []), "rule_never_public"] };
      }
    }
    // Meta: a private reply only within 7 days of the comment.
    const at = Date.parse(String(args.comment.timestamp ?? ""));
    // Unknown time (Backend-Team nit): not silently skipped; Meta's own refusal then marks the send failed.
    if (!Number.isFinite(at) && (d.outcome === "dm" || d.outcome === "public_dm")) {
      console.warn(`[comment-judge] tenant=${args.tenantId} comment=${args.comment.commentId}: no readable comment time, the 7-day window is unchecked`);
      d = { ...d, policy: [...(d.policy ?? []), "comment_time_unknown"] };
    }
    if (Number.isFinite(at) && now - at > PRIVATE_REPLY_DAYS * 24 * 3600 * 1000 && (d.outcome === "dm" || d.outcome === "public_dm")) {
      d = d.outcome === "public_dm" && d.publicText
        ? { ...d, outcome: "public", dmText: null, aiAgentId: undefined, policy: [...(d.policy ?? []), "older_than_7_days"] }
        : { ...d, outcome: "person", publicText: null, dmText: null, aiAgentId: undefined, policy: [...(d.policy ?? []), "older_than_7_days"] };
      if (!d.aiAgentId) delete d.aiAgentId;
    }
    return done(d);
  } catch (err: any) {
    return done({ outcome: "none", publicText: null, dmText: null, decidedBy: "error", reason: `judge failed: ${String(err?.message ?? err).slice(0, 80)}` });
  }
}
