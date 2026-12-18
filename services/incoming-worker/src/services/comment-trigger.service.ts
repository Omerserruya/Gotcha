
/**
 * Comment-trigger pipeline.
 *
 * Public comments on FB / IG don't fit the conversation+message model the
 * rest of the engine is built around. They fan out 0..N flow runs, each one
 * scoped to a single comment, and the bot's first reply must use the
 * Private Reply API (recipient.comment_id) - Meta's only path to DM a
 * commenter who hasn't messaged us first.
 *
 * Lifecycle:
 *   webhook → incomingMessageQueue.add("process-comment", IncomingCommentJob)
 *           → this service.processCommentTrigger(job)
 *           → for each flow whose comment_trigger node targets this post,
 *             walk its graph; first send_message_* uses sendPrivateReply,
 *             subsequent sends use the PSID Meta returned.
 */

import { Job } from "bullmq";
import {
  prisma,
  decryptCredentials,
  getOutboundAdapter,
  flowResumeQueue,
  publishEvent,
  type IncomingCommentJob,
  type ChannelCredentials,
} from "@chatcenter/shared";
import { generateOneShotReply } from "./ai-bot.service";
import { decideComment, PRIVATE_REPLY_DAYS, type JudgeDecision } from "./comment-judge";
import { hasButtonBranches } from "./button-branches";
import { rememberOwnSend, rememberOwnActivity } from "./own-sends";

interface GraphNode {
  id: string;
  type: string;
  data: Record<string, any>;
}
interface GraphEdge {
  id: string;
  source: string;
  target: string;
  sourceHandle?: string | null;
}

interface CommentSendCtx {
  channel: "INSTAGRAM" | "MESSENGER";
  channelAccountId: string;
  channelAccountExternalId: string;
  credentials: ChannelCredentials;
  commentId: string;
  // Captured from the Private Reply response on the first send. Once set,
  // subsequent send_message_* nodes go through the regular DM endpoint.
  recipientPsid: string | null;
  /** The texts this walk sent the commenter by DM, in order (the thread's rows, the AI's context). */
  sent?: string[];
  /** The tenant, for the "we just wrote to this customer" mark the Instagram echo check reads. */
  tenantId?: string;
}

export async function processCommentTrigger(job: Job<IncomingCommentJob>): Promise<void> {
  const { tenantId, channel, channelAccountId, comment } = job.data;

  // Tenant gate - skip work for non-active tenants (mirrors message worker).
  const tenant = await prisma.tenant.findUnique({
    where: { id: tenantId },
    select: { status: true },
  });
  if (!tenant || tenant.status !== "ACTIVE") {
    console.log(`[comment-trigger] Skipping for non-active tenant ${tenantId} (${tenant?.status})`);
    return;
  }

  // Resolve outbound credentials once.
  const channelAccount = await prisma.channelAccount.findUnique({
    where: { id: channelAccountId },
  });
  if (!channelAccount || !channelAccount.isActive) {
    console.warn(`[comment-trigger] Inactive/missing channel account ${channelAccountId}`);
    return;
  }
  const rawCreds = (channelAccount as any).credentials;
  const credentials =
    typeof rawCreds === "string" ? decryptCredentials(rawCreds) : ((rawCreds as any) || {});

  // The same commenter on the same post, while a walk for them waits for their DM reply: nothing is sent again.
  const waiting = await commentWalkWaiting(tenantId, channelAccountId, comment);
  if (waiting) {
    console.log(`[comment-trigger] a walk for this commenter on this post is waiting (conversation=${waiting}); not sending the DM again`);
    return;
  }

  // Automations (trigger comment_received) first. When one ran - or this
  // exact comment already ran one (a Meta retry) - the comment is answered,
  // and the playbook's comment_trigger nodes do not answer it again.
  if (await runCommentAutomations({ tenantId, channel, channelAccountId, comment, channelAccount, credentials: credentials as ChannelCredentials })) {
    return;
  }

  // Comment triggers can live in two places:
  //   1) FlowCanvas - the Main Playbook (one canvas per tenant). This is where
  //      the CommentTriggerBody UI in node-registry.tsx writes.
  //   2) ChatbotFlow - sub-flows that opted into comment_trigger via the
  //      unified-graph set in chatbot-engine.service.ts. Less common but
  //      supported. We pull from both and merge.
  type FlowSource = { id: string; nodes: GraphNode[]; edges: GraphEdge[] };
  const sources: FlowSource[] = [];

  const canvas = await prisma.flowCanvas.findUnique({ where: { tenantId } });
  if (canvas) {
    sources.push({
      id: `canvas:${tenantId}`,
      nodes: (canvas.nodes as unknown as GraphNode[]) || [],
      edges: (canvas.edges as unknown as GraphEdge[]) || [],
    });
  }
  const subFlows = await prisma.chatbotFlow.findMany({
    where: { tenantId, isActive: true },
  });
  for (const f of subFlows) {
    sources.push({
      id: f.id,
      nodes: (f.nodes as unknown as GraphNode[]) || [],
      edges: (f.edges as unknown as GraphEdge[]) || [],
    });
  }

  // Find every candidate trigger across all sources and score by specificity.
  // Priority (higher wins):
  //   3 - keyword match AND specific postId
  //   2 - keyword match (any post)  OR  specific postId (any keywords)
  //   1 - any comment (no keyword filter, any post)
  // Ties are broken by source order (canvas before sub-flows) then trigger id.
  type Candidate = {
    src: { id: string; nodes: GraphNode[]; edges: GraphEdge[] };
    trig: GraphNode;
    score: number;
  };
  const candidates: Candidate[] = [];
  for (let i = 0; i < sources.length; i++) {
    const src = sources[i];
    if (!src) continue;
    for (const trig of src.nodes.filter((n) => n.type === "comment_trigger")) {
      const score = scoreTriggerMatch(trig, channel, channelAccountId, comment);
      if (score > 0) candidates.push({ src, trig, score });
    }
  }

  let matched = 0;
  if (candidates.length > 0) {
    candidates.sort((a, b) => {
      if (a.score !== b.score) return b.score - a.score;
      const ai = sources.indexOf(a.src);
      const bi = sources.indexOf(b.src);
      if (ai !== bi) return ai - bi;
      return a.trig.id.localeCompare(b.trig.id);
    });
    const winner = candidates[0]!;
    matched = 1;
    console.log(
      `[comment-trigger] Match (score=${winner.score}): source=${winner.src.id} `
      + `trigger=${winner.trig.id} post=${comment.postId} `
      + `commenter=${comment.fromUsername || comment.fromUserId} `
      + `(${candidates.length - 1} lower-priority candidate(s) skipped)`,
    );
    try {
      await runCommentFlow({
        tenantId,
        nodes: winner.src.nodes,
        edges: winner.src.edges,
        startNodeId: firstOutgoingTarget(winner.src.edges, winner.trig.id),
        comment,
        sourceChatbotFlowId: winner.src.id.startsWith("canvas:") ? null : winner.src.id,
        send: {
          channel,
          channelAccountId,
          channelAccountExternalId: channelAccount.externalId,
          credentials: credentials as ChannelCredentials,
          commentId: comment.commentId,
          recipientPsid: null,
        },
      });
    } catch (err) {
      console.error(`[comment-trigger] Flow ${winner.src.id} failed:`, (err as Error).message);
    }
  }

  if (matched === 0) {
    // Help authors debug: dump every comment_trigger we *did* see and why
    // it didn't match. Keeps the diagnostic in the worker log instead of
    // forcing a DB dump.
    const seen: Array<{ source: string; channelId: string; postId: string }> = [];
    for (const src of sources) {
      for (const t of src.nodes.filter((n) => n.type === "comment_trigger")) {
        seen.push({
          source: src.id,
          channelId: String(t.data?.channelId || ""),
          postId: String(t.data?.postId || ""),
        });
      }
    }
    console.log(
      `[comment-trigger] No match for inbound channelAccountId=${channelAccountId} post=${comment.postId}. ` +
        `Seen triggers: ${seen.length === 0 ? "(none - playbook has no comment_trigger nodes)" : JSON.stringify(seen)}`,
    );
  }
}

// ─── Automations: trigger comment_received ──────────────────

/**
 * Runs the first live comment automation that accepts this comment (in the
 * order they went live). One run per comment (eventKey comment:<id>): a
 * redelivered comment finds its run and does nothing. Returns true when the
 * comment belongs to an automation (ran now, or already ran).
 */
export async function runCommentAutomations(opts: {
  tenantId: string;
  channel: "INSTAGRAM" | "MESSENGER";
  channelAccountId: string;
  comment: IncomingCommentJob["comment"];
  channelAccount: { externalId: string };
  credentials: ChannelCredentials;
}): Promise<boolean> {
  const { triggerMatches, stepsFromTrace } = await import("./automation-runner.service");
  const flows = await prisma.chatbotFlow.findMany({
    where: { tenantId: opts.tenantId, isActive: true, triggerType: "comment_received" },
    orderBy: { activatedAt: "asc" },
    select: { id: true, triggerType: true, triggerConfig: true, nodes: true, edges: true },
  });
  const flow = (flows as any[]).find((f) =>
    triggerMatches(f, { type: "comment_received", channel: opts.channel, message: opts.comment.text, postId: opts.comment.postId, channelAccountId: opts.channelAccountId }),
  );
  if (!flow) return false;

  const eventKey = `comment:${opts.comment.commentId}`;
  let runId: string;
  try {
    const row = await prisma.automationRun.create({
      data: { tenantId: opts.tenantId, flowId: flow.id, triggerType: "comment_received", eventKey, status: "running" },
      select: { id: true },
    });
    runId = row.id;
  } catch (err: any) {
    if (err?.code === "P2002") return true; // this comment already ran it
    throw err;
  }
  const nodes = (flow.nodes as GraphNode[]) || [];
  const edges = (flow.edges as GraphEdge[]) || [];
  const trig = nodes.find((n) => n.type === "automation_trigger");
  const run: CommentRunCtx = { id: runId, flowId: flow.id, trace: [], status: "completed", conversationId: null };
  let error: string | null = null;
  try {
    await runCommentFlow({
      tenantId: opts.tenantId, nodes, edges,
      startNodeId: trig ? firstOutgoingTarget(edges, trig.id) : null,
      comment: opts.comment,
      sourceChatbotFlowId: flow.id,
      send: {
        channel: opts.channel, channelAccountId: opts.channelAccountId,
        channelAccountExternalId: opts.channelAccount.externalId, credentials: opts.credentials,
        commentId: opts.comment.commentId, recipientPsid: null,
      },
      run,
    });
  } catch (err: any) {
    run.status = "failed";
    error = `failed: ${String(err?.message ?? err).slice(0, 300)}`;
  }
  const steps = stepsFromTrace(run.trace);
  if (steps.length) {
    await prisma.automationRunStep.createMany({ data: steps.map((st) => ({ tenantId: opts.tenantId, runId, ...st })) }).catch(() => undefined);
  }
  const ended = run.status !== "waiting";
  await prisma.automationRun.update({
    where: { id: runId },
    data: {
      status: run.status,
      conversationId: run.conversationId,
      // A comment automation answers the comment by what it sends.
      answeredInbound: steps.some((x) => x.status === "ok" && /^send_/.test(x.nodeType)),
      ...(error ? { error } : {}),
      ...(ended ? { endedAt: new Date() } : { currentNodeId: steps[steps.length - 1]?.nodeId ?? null }),
    },
  });
  return true;
}

// ─── Trigger matching + specificity scoring ──────────────────

/**
 * Returns a positive score when the trigger matches the inbound comment,
 * higher = more specific. Returns 0 when the trigger doesn't match at all.
 *
 *   3 - keyword match AND specific postId
 *   2 - keyword match (any post)  OR  specific postId (any keywords)
 *   1 - any-comment trigger (no keyword filter, no postId)
 *   0 - channel mismatch / channelAccount mismatch / keyword filter missed
 */
function scoreTriggerMatch(
  trig: GraphNode,
  channel: "INSTAGRAM" | "MESSENGER",
  channelAccountId: string,
  comment: { postId: string; text: string },
): number {
  if (channel !== "INSTAGRAM" && channel !== "MESSENGER") return 0;

  const trigChannelId = String(trig.data?.channelId || "").trim();
  if (!trigChannelId) return 0;
  if (trigChannelId !== channelAccountId) return 0;

  const trigPostId = String(trig.data?.postId || "").trim();
  const postSpecific = trigPostId.length > 0;
  if (postSpecific && trigPostId !== comment.postId) return 0;

  const keywords: string[] = Array.isArray(trig.data?.keywords)
    ? (trig.data.keywords as unknown[]).filter((k): k is string => typeof k === "string" && k.trim().length > 0)
    : [];
  const caseSensitive = !!trig.data?.caseSensitive;
  const haystack = caseSensitive ? comment.text || "" : (comment.text || "").toLowerCase();
  const matchType = String(trig.data?.matchType || "any");
  const keywordsConfigured = keywords.length > 0;
  let keywordHit = false;
  if (keywordsConfigured) {
    const needles = keywords.map((k) => (caseSensitive ? k : k.toLowerCase()));
    keywordHit =
      matchType === "exact"
        ? needles.some((n) => haystack.trim() === n.trim())
        : matchType === "all"
        ? needles.every((n) => haystack.includes(n))
        : needles.some((n) => haystack.includes(n));
    if (!keywordHit) return 0; // configured filter that didn't match → reject
  }

  if (keywordsConfigured && postSpecific) return 3;
  if (keywordsConfigured || postSpecific) return 2;
  return 1;
}

function firstOutgoingTarget(edges: GraphEdge[], fromId: string): string | null {
  return edges.find((e) => e.source === fromId)?.target || null;
}

// ─── Walker (subset-of-flow-executor specialised for comments) ───────────────

interface WalkArgs {
  tenantId: string;
  nodes: GraphNode[];
  edges: GraphEdge[];
  startNodeId: string | null;
  comment: IncomingCommentJob["comment"];
  send: CommentSendCtx;
  // Set when the trigger lives in a ChatbotFlow row (sub-flow). Null for
  // FlowCanvas (Main Playbook) - the resume path then keys off
  // conversation.chatbotNodeId without a flowId.
  sourceChatbotFlowId: string | null;
  /** Set when this walk is an automation run (trigger comment_received). */
  run?: CommentRunCtx;
  /** What this walk said and where (the comment, our public reply, our DMs): kept on the conversation it creates. */
  story?: CommentStory;
  /** An approved comment judge proposal (phase 2): the step it was made at and the decision to act on. */
  judged?: { nodeId: string; decision: JudgeDecision };
}

/**
 * How a DM conversation with a commenter began (2026-12-01, Omer: an AI employee continuing it needs the comment in
 * view): stored as flowVariables.__commentContext; the AI's turn reads it, and the DMs become the thread's rows.
 */
export interface CommentStory { commentText: string; postCaption: string | null; publicReply: string | null; dms: string[] }
export const COMMENT_CONTEXT_VAR = "__commentContext";
export const COMMENT_FROM_VAR = "__commentFrom";
export const COMMENT_POST_VAR = "__commentPost";

// ─── Approving a comment judge proposal (P4 phase 2, Backend-Team agreed 12-14) ────────────────────────────────
//
// The chatbot service's route (OWNER/ADMIN) only enqueues COMMENT_JUDGE_APPROVE_JOB with jobId approve:<run>:<node>,
// so a double click is one job. Here, at approval time: the step is claimed atomically (still "proposed"), then the
// checks the judge made are made again (Meta's 7-day private reply window, no private reply sent yet for this comment,
// the account still on), and the walk re-enters at the judge step with the stored decision, acted on now. A send Meta
// refuses (the comment gone, "not found") is a failed step; the job is never retried. hide, none and person send
// nothing: hide is never done by us, the person hides it in the app. Who approved and when go in the step's output.

export const COMMENT_JUDGE_APPROVE_JOB = "comment-judge-approve";
export type JudgeApproval = "approved" | "not_proposed" | "not_found" | "too_old" | "already_dm" | "no_account" | "send_failed";

export async function resumeJudgedComment(opts: { tenantId: string; runId: string; nodeId: string; by: string }): Promise<JudgeApproval> {
  const { tenantId, runId, nodeId } = opts;
  const step: any = await prisma.automationRunStep.findFirst({ where: { tenantId, runId, nodeId, nodeType: "ai_comment_judge" } });
  if (!step) return "not_found";
  const out = (step.output ?? {}) as JudgeDecision & { action?: string };
  const claimed = await prisma.automationRunStep.updateMany({
    where: { id: step.id, tenantId, output: { path: ["action"], equals: "proposed" } } as any,
    data: { output: { ...out, action: "approving" } as any },
  });
  if (!claimed.count) return "not_proposed";
  const settle = async (result: JudgeApproval, status: "ok" | "failed", extra: Record<string, unknown> = {}) => {
    await prisma.automationRunStep.update({
      where: { id: step.id },
      data: { status, output: { ...out, ...extra, action: result === "approved" ? "approved" : `approve_${result}`, approvedBy: opts.by, approvedAt: new Date().toISOString() } as any },
    });
    console.log(`[comment-judge] approve run=${runId} node=${nodeId} outcome=${out.outcome} -> ${result}`);
    return result;
  };

  // Anything that throws after the claim settles the step as failed (Backend-Team): never left "approving".
  try {
    return await actOnApproval();
  } catch (err: any) {
    console.warn(`[comment-judge] approve run=${runId} node=${nodeId} threw: ${String(err?.message ?? err).slice(0, 160)}`);
    return settle("send_failed", "failed", { error: String(err?.message ?? err).slice(0, 300) }).catch(() => "send_failed" as const);
  }

  async function actOnApproval(): Promise<JudgeApproval> {
  const dm = out.outcome === "dm" || out.outcome === "public_dm" || !!out.aiAgentId;
  const sends = dm || out.outcome === "public";
  if (!sends) return settle("approved", "ok");
  const run: any = await prisma.automationRun.findFirst({ where: { id: runId, tenantId } });
  const flow: any = run ? await prisma.chatbotFlow.findFirst({ where: { id: run.flowId, tenantId } }) : null;
  const src = out.source;
  if (!run || !flow || !src?.comment?.commentId) return settle("not_found", "failed");
  const at = Date.parse(String(src.comment.timestamp ?? ""));
  if (dm && Number.isFinite(at) && Date.now() - at > PRIVATE_REPLY_DAYS * 24 * 3600 * 1000) return settle("too_old", "failed");
  if (dm && run.conversationId) return settle("already_dm", "failed");
  const account: any = await prisma.channelAccount.findFirst({ where: { id: src.channelAccountId, tenantId } });
  if (!account || account.isActive === false) return settle("no_account", "failed");
  const raw = account.credentials;
  const credentials = (typeof raw === "string" ? decryptCredentials(raw) : raw || {}) as ChannelCredentials;

  const ctx: CommentRunCtx = { id: runId, flowId: flow.id, trace: [], status: "completed", conversationId: null };
  await runCommentFlow({
    tenantId, nodes: (flow.nodes as GraphNode[]) || [], edges: (flow.edges as GraphEdge[]) || [],
    startNodeId: nodeId,
    comment: { ...src.comment, timestamp: src.comment.timestamp ?? null } as unknown as IncomingCommentJob["comment"],
    sourceChatbotFlowId: flow.id,
    send: { channel: (src.channel || account.channel) as any, channelAccountId: account.id, channelAccountExternalId: account.externalId, credentials, commentId: src.comment.commentId, recipientPsid: null },
    run: ctx,
    judged: { nodeId, decision: out },
  }).catch((err: any) => { ctx.status = "failed"; console.warn(`[comment-judge] approve run=${runId}: ${err?.message ?? err}`); });
  const { stepsFromTrace } = await import("./automation-runner.service");
  const later = stepsFromTrace(ctx.trace).filter((x) => x.nodeId !== nodeId);
  if (later.length) await prisma.automationRunStep.createMany({ data: later.map((x) => ({ tenantId, runId, ...x })) }).catch(() => undefined);
  if (ctx.conversationId) await prisma.automationRun.update({ where: { id: runId }, data: { conversationId: ctx.conversationId } }).catch(() => undefined);
  const judgeEntry = ctx.trace.find((t) => t.nodeId === nodeId);
  const failed = ctx.status === "failed" || judgeEntry?.action === "send_failed" || later.some((x) => x.status === "failed");
  return failed ? settle("send_failed", "failed") : settle("approved", "ok");
  }
}

/**
 * A walk for this commenter on this post is already waiting for their DM reply (2026-12-01, prod shani-social: she
 * commented again while the first walk waited, and the same DM went out twice). Within Meta's 24 h bridge only.
 */
export async function commentWalkWaiting(tenantId: string, channelAccountId: string, comment: { fromUserId?: string | null; postId?: string | null }): Promise<string | null> {
  const from = String(comment.fromUserId ?? "").trim();
  const post = String(comment.postId ?? "").trim();
  if (!from || !post) return null;
  const row = await prisma.conversation.findFirst({
    where: {
      tenantId, channelAccountId, chatbotNodeId: { not: null }, status: { not: "CLOSED" as any }, flowExpiresAt: { gt: new Date() },
      AND: [{ flowVariables: { path: [COMMENT_FROM_VAR], equals: from } }, { flowVariables: { path: [COMMENT_POST_VAR], equals: post } }],
    } as any,
    select: { id: true },
  }).catch(() => null);
  return row?.id ?? null;
}
function storyOf(args: WalkArgs): CommentStory {
  args.send.sent ??= [];
  return (args.story ??= { commentText: String(args.comment.text ?? ""), postCaption: commentPostCaption(args.nodes) || null, publicReply: null, dms: args.send.sent });
}

export interface CommentRunCtx {
  id: string;
  flowId: string;
  trace: Array<{ nodeId: string; type: string; action: string; detail?: any }>;
  status: "completed" | "waiting" | "failed";
  conversationId: string | null;
}

async function runCommentFlow(args: WalkArgs): Promise<void> {
  args.send.tenantId ??= args.tenantId;
  // Variables exposed to {{...}} interpolation for any send_message_* / set_variable
  // / condition_group nodes downstream of the trigger. Mirrors what flow
  // authors expect to be available on a comment trigger.
  const vars: Record<string, any> = {
    "comment.text": args.comment.text,
    "comment.id": args.comment.commentId,
    "comment.postId": args.comment.postId,
    "comment.postPermalink": args.comment.postPermalink || "",
    "comment.from.id": args.comment.fromUserId,
    "comment.from.username": args.comment.fromUsername || "",
  };
  // An automation's variables. Not {{first_name}}: a comment carries only the
  // username, which is not a name (after the Wait for reply the DM walker
  // fills it from the customer's profile as usual). The comment is also kept
  // nested, because the DM walker reads {{comment.text}} as a path.
  if (args.run) {
    vars.comment = {
      text: args.comment.text, id: args.comment.commentId, postId: args.comment.postId,
      postPermalink: args.comment.postPermalink || "", from: { id: args.comment.fromUserId, username: args.comment.fromUsername || "" },
    };
    const tenant = await prisma.tenant.findUnique({ where: { id: args.tenantId }, select: { name: true } }).catch(() => null);
    if (tenant?.name) vars.business_name = tenant.name;
  }

  let currentId: string | null = args.startNodeId;
  const visited = new Set<string>();
  const MAX_STEPS = 50;
  let steps = 0;

  while (currentId && steps < MAX_STEPS) {
    steps++;
    if (visited.has(currentId)) {
      console.warn(`[comment-trigger] Loop guard hit at node ${currentId}`);
      return;
    }
    visited.add(currentId);

    const node = args.nodes.find((n) => n.id === currentId);
    if (!node) return;

    const outgoing = args.edges.filter((e) => e.source === currentId);
    let nextId: string | null = outgoing[0]?.target || null;
    if (node.type !== "wait_for_reply") args.run?.trace.push({ nodeId: node.id, type: node.type, action: "ok" });

    switch (node.type) {
      case "automation_trigger":
        break;

      // An automation's buttons: sent like a quick reply. When the next step
      // waits for the answer, the run moves into a real conversation (the
      // PSID the private reply returned) parked on Wait for reply - from
      // there the DM path and its timer resume it like any automation run.
      case "send_buttons": {
        const body = interpolate(String(node.data?.text || ""), vars);
        const all = (Array.isArray(node.data?.buttons) ? node.data.buttons : []).slice(0, 3);
        // Reply buttons as quick replies; a URL button (A7) is a link, never a quick reply.
        const buttons = all
          .filter((b: any) => b?.type !== "url")
          .map((b: any) => ({ id: String(b?.id ?? "").slice(0, 256), title: interpolate(String(b?.title ?? ""), vars).slice(0, 20) }))
          .filter((b: any) => b.id && b.title);
        const links = all
          .filter((b: any) => b?.type === "url" && typeof b?.url === "string" && /^https:\/\//i.test(b.url))
          .map((b: any) => ({ title: interpolate(String(b?.title ?? ""), vars).slice(0, 20), url: String(b.url) }));
        const ok = await sendOutboundWithButtons(args.send, body, buttons, links);
        if (!ok) { sendFailed(args); return; }
        // A branch per button on the step itself (A5, 2026-12-01: Omer's comment flow sent its next message before he
        // answered, Meta refused it, and his "yes!" resumed nothing): it waits here, as flow-executor's buttons step
        // does; the reply resumes it there (buttonBranch: the tapped button, or its title typed).
        if (hasButtonBranches(node.id, args.edges)) {
          await parkForReply(args, node, vars);
          return;
        }
        const next = args.nodes.find((n) => n.id === nextId);
        if (next?.type === "wait_for_reply") {
          await parkForReply(args, next, vars);
          return;
        }
        break;
      }

      case "wait_for_reply": {
        await parkForReply(args, node, vars);
        return;
      }

      // Trigger entry already consumed by caller; if we ever land on one,
      // treat it as a passthrough.
      case "comment_trigger":
        break;

      case "set_variable": {
        const name = String(node.data?.variable || "").trim();
        if (name) vars[name] = interpolate(String(node.data?.value ?? ""), vars);
        break;
      }

      case "condition_group": {
        const matched = evaluateConditionGroup(node, vars);
        const handle = matched ? "true" : "false";
        nextId = outgoing.find((e) => e.sourceHandle === handle)?.target || null;
        break;
      }

      case "send_message_text": {
        const text = interpolate(String(node.data?.text || ""), vars);
        if (text.trim() && !(await sendOutbound(args.send, text)) && sendFailed(args)) return;
        // "Wait for the reply" on the message itself is a Wait for reply here
        // too: the run parks in the DM and the normal walker resumes it.
        if (node.data?.waitForReply) {
          await parkForReply(args, node, vars);
          return;
        }
        break;
      }

      case "send_message_interactive": {
        // Same fallback shape as flow-executor: append URL/label as text.
        const body = interpolate(String(node.data?.text || ""), vars).trim();
        const url = interpolate(String(node.data?.buttonUrl || ""), vars).trim();
        const label = interpolate(String(node.data?.buttonLabel || ""), vars).trim();
        const composed = url
          ? label
            ? `${body}\n\n${label}: ${url}`
            : `${body}\n\n${url}`
          : body;
        if (composed && !(await sendOutbound(args.send, composed)) && sendFailed(args)) return;
        break;
      }

      case "send_message_image": {
        const url = interpolate(String(node.data?.url || ""), vars);
        const caption = node.data?.caption != null
          ? interpolate(String(node.data.caption), vars)
          : undefined;
        if (url.trim() && !(await sendOutboundMedia(args.send, url, "image", caption, undefined)) && sendFailed(args)) return;
        break;
      }

      case "send_message_file": {
        const url = interpolate(String(node.data?.url || ""), vars);
        const caption = node.data?.caption != null
          ? interpolate(String(node.data.caption), vars)
          : undefined;
        // v2 writes fileName, the older editors filename: both are the name.
        const rawName = node.data?.filename ?? node.data?.fileName;
        const filename = rawName != null
          ? interpolate(String(rawName), vars)
          : undefined;
        if (url.trim() && !(await sendOutboundMedia(args.send, url, "document", caption, filename)) && sendFailed(args)) return;
        break;
      }

      case "send_comment_reply": {
        // A reply to the comment (2026-12-01, Omer: where it goes and the AI's instructions for it).
        //   replyIn: "public" (default, as before) - a reply under the post, seen by everyone;
        //            "dm" - Meta's Private Reply to the comment (the run's first DM; captures the PSID);
        //            "both" - the public reply, then the DM. A failed public reply never stops the DM.
        //   mode "text": data.text is the public reply, data.dmText the DM.
        //   mode "ai":   data.agentId writes each one, with data.instructions for this reply only (they add to the
        //                employee's rules and never override them) and the target; data.fallbackText when the
        //                generation fails or is empty.
        const mode = String(node.data?.mode || "text").toLowerCase();
        const replyIn = ["public", "dm", "both"].includes(String(node.data?.replyIn)) ? String(node.data.replyIn) : "public";
        const targets: Array<"public" | "dm"> = replyIn === "both" ? ["public", "dm"] : [replyIn as "public" | "dm"];
        const agentId = String(node.data?.agentId || "").trim();
        if (mode === "ai" && !agentId) {
          console.warn(`[comment-trigger] send_comment_reply ${node.id} mode=ai but no agentId set; skipping`);
          break;
        }
        const caption = commentPostCaption(args.nodes);
        const output: Record<string, any> = { generated: mode === "ai", usedFallback: false };
        let anySent = false;
        for (const target of targets) {
          let body = "";
          if (mode === "ai") {
            const generated = await generateOneShotReply(args.tenantId, agentId, args.comment.text || "", {
              feature: target === "dm" ? "comment_private_reply" : "comment_reply",
              comment: { target, instructions: typeof node.data?.instructions === "string" ? node.data.instructions : undefined, postCaption: caption || undefined },
            });
            body = (generated || "").trim();
            if (!body) {
              body = interpolate(String(node.data?.fallbackText || ""), vars).trim();
              if (body) output.usedFallback = true;
            }
          } else {
            body = interpolate(target === "dm" ? String(node.data?.dmText || "") : pickPublicText(node.data), vars).trim();
          }
          if (!body) { console.warn(`[comment-trigger] send_comment_reply ${node.id}: nothing to send (${target}); skipping it`); continue; }
          const ok = target === "dm" ? await sendOutbound(args.send, body) : await sendCommentReplyOutbound(args.send, body);
          output[target] = { text: body, ok };
          if (ok && target === "public") storyOf(args).publicReply = body;
          if (ok) anySent = true;
        }
        const entry = args.run?.trace[args.run.trace.length - 1];
        if (entry && entry.nodeId === node.id) entry.detail = { ...(entry.detail ?? {}), ...output };
        if (!anySent && Object.keys(output).some((k) => k === "public" || k === "dm") && sendFailed(args)) return;
        break;
      }

      case "hand_to_ai": {
        // The AI employee takes the DM with the comment in view (2026-12-01, Omer). Meta allows one DM before the
        // customer answers: with none sent yet, the employee writes it (Meta's private reply); with one sent, it
        // answers the customer's next message. Either way the conversation is its own from here, and the run ends.
        const aiAgentId = String(node.data?.aiAgentId || "").trim();
        if (!aiAgentId) { console.warn(`[comment-trigger] hand_to_ai ${node.id} has no AI employee; stopping`); return; }
        const story = storyOf(args);
        if (!args.send.recipientPsid) {
          const first = (await generateOneShotReply(args.tenantId, aiAgentId, args.comment.text || "", {
            feature: "comment_private_reply",
            comment: { target: "dm", postCaption: story.postCaption ?? undefined, ...(story.publicReply ? { instructions: `You already replied publicly under the post: "${story.publicReply.slice(0, 300)}". Do not repeat it; continue from it.` } : {}) },
          }) || "").trim();
          if (!first) { console.warn(`[comment-trigger] hand_to_ai ${node.id}: the AI wrote no first DM; stopping`); if (sendFailed(args)) return; return; }
          if (!(await sendOutbound(args.send, first))) { if (sendFailed(args)) return; return; }
        }
        await handToAi(args, aiAgentId, vars, node.id);
        const entry = args.run?.trace[args.run.trace.length - 1];
        if (entry && entry.nodeId === node.id) { entry.action = "handed_to_ai"; entry.detail = { aiAgentId }; }
        return;
      }

      case "ai_comment_judge": {
        // "AI decides on the comment" (Instagram plan P4, Backend-Team agreed 12-14; comment-judge.ts decides, never
        // throws). Watch mode (the default) and hide: logged as a proposal, nothing sent, nothing hidden. Live: a rule
        // that moves the person to DM hands the conversation to the AI employee; otherwise the outcome's branch.
        // An approved proposal (phase 2) re-enters here with its stored decision, acted on now.
        const d = args.judged && args.judged.nodeId === node.id
          ? { ...args.judged.decision, mode: "live" as const, proposedOnly: args.judged.decision.outcome === "hide" }
          : await decideComment({
            tenantId: args.tenantId, channel: args.send.channel, channelAccountId: args.send.channelAccountId, accountExternalId: args.send.channelAccountExternalId,
            comment: args.comment, postCaption: commentPostCaption(args.nodes) || null, node,
          });
        const judge = { outcome: d.outcome, publicText: d.publicText ?? "", dmText: d.dmText ?? "" };
        vars.judge = judge;
        vars["judge.outcome"] = judge.outcome; vars["judge.publicText"] = judge.publicText; vars["judge.dmText"] = judge.dmText;
        const entry = args.run?.trace[args.run.trace.length - 1];
        if (entry && entry.nodeId === node.id) {
          entry.action = d.proposedOnly ? "proposed" : "decided";
          entry.detail = { branch: d.outcome, ...d };
        }
        if (d.proposedOnly) return;
        if (d.aiAgentId) {
          if (!args.send.recipientPsid) {
            const first = (await generateOneShotReply(args.tenantId, d.aiAgentId, args.comment.text || "", {
              feature: "comment_private_reply",
              comment: { target: "dm", postCaption: storyOf(args).postCaption ?? undefined },
            }) || "").trim();
            if (!first || !(await sendOutbound(args.send, first))) { sendFailed(args); return; }
          }
          await handToAi(args, d.aiAgentId, vars, node.id);
          return;
        }
        nextId = outgoing.find((e) => e.sourceHandle === d.outcome)?.target || null;
        break;
      }

      case "end":
      case "route_target":
      case "default_fallback": {
        // Comment-triggered runs are ephemeral - there's no Conversation row
        // to flip into HUMAN/WAITING, no session to close. Stop walking.
        console.log(`[comment-trigger] Reached terminal/route node (${node.type}); stopping`);
        return;
      }

      // Pause-y nodes - promote the comment-triggered run into a real
      // Conversation. Send the message via Private Reply (which captures
      // the PSID Meta returns), then create/find a Conversation keyed on
      // that PSID and persist the paused state. The next inbound DM from
      // this commenter resumes the flow via the normal incoming-worker
      // path (see incoming.worker.ts).
      case "send_message_quick_reply": {
        const body = interpolate(String(node.data?.text || ""), vars);
        const replies = Array.isArray(node.data?.replies) ? node.data.replies : [];
        const buttons = replies
          .slice(0, 13)
          .map((r: any) => ({
            id: String(r.payload || r.id || r.label || "").slice(0, 256),
            title: interpolate(String(r.label || r.payload || ""), vars).slice(0, 20),
          }))
          .filter((b: any) => b.title);
        const ok = await sendOutboundWithButtons(args.send, body, buttons);
        if (!ok) return;
        await promoteToConversation(args, node.id, vars);
        console.log(`[comment-trigger] Paused at quick_reply ${node.id}; conversation promoted (psid=${args.send.recipientPsid})`);
        return;
      }

      case "collect_input": {
        const prompt = interpolate(String(node.data?.prompt || ""), vars);
        if (prompt.trim()) {
          const ok = await sendOutbound(args.send, prompt);
          if (!ok) return;
        }
        await promoteToConversation(args, node.id, vars);
        console.log(`[comment-trigger] Paused at collect_input ${node.id}; conversation promoted (psid=${args.send.recipientPsid})`);
        return;
      }

      // Still unsupported in the comment context - these need infrastructure
      // we don't replicate inline (HTTP timer, AI usage, contact mutations,
      // delayed resume queue). Bail with a clear log.
      case "wait":
      case "http_request":
      case "ai_generate":
      case "update_customer":
      case "bring_user_data":
        console.warn(
          `[comment-trigger] Node type "${node.type}" not supported in comment-trigger flows; stopping at ${node.id}`,
        );
        return;

      default:
        // Unknown node - walk past it like the main executor does for safety.
        break;
    }

    currentId = nextId;
  }
}

// ─── Promote a comment run into a real Conversation ──────────────────────────
//
// Called when the walker hits a pause-y node. After the Private Reply has
// landed (so we have a PSID), create or find a Conversation keyed on that
// PSID and persist the paused state. From here the run is indistinguishable
// from a DM-initiated flow - next inbound DM is picked up by
// incoming.worker.ts which resumes via executeMainFlow / executeSubFlow with
// resumeNodeId = conversation.chatbotNodeId.
async function promoteToConversation(
  args: WalkArgs,
  pausedNodeId: string,
  vars: Record<string, any>,
): Promise<void> {
  const psid = args.send.recipientPsid;
  if (!psid) {
    console.warn("[comment-trigger] Cannot promote: no PSID captured (Private Reply must have failed)");
    return;
  }
  const channel = args.send.channel; // "INSTAGRAM" | "MESSENGER" - matches enum
  // findFirst keyed on (tenantId, channel, customerExternalId) and not CLOSED
  // - same lookup the message worker does. We can't use a unique index
  // because Conversation has no compound unique on (tenant, channel, psid).
  // With two pages/accounts on the channel, the DM belongs to the account that sent it.
  const { conversationAccountScope } = await import("@chatcenter/shared/src/lib/channel-account-reattach");
  const accountScope = await conversationAccountScope(prisma as any, { tenantId: args.tenantId, channel, channelAccountId: args.send.channelAccountId });
  let conv = await prisma.conversation.findFirst({
    where: {
      tenantId: args.tenantId,
      channel: channel as any,
      customerExternalId: psid,
      ...accountScope,
      status: { not: "CLOSED" },
    },
    orderBy: { createdAt: "desc" },
  });
  // Meta only allows one DM per comment; the user has 24h to reply before the
  // bridge expires and we lose the right to message in that thread. Persist
  // the deadline so the inbound resume path can hard-stop after expiry.
  const flowExpiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
  // An automation run claims the conversation for its reply and remembers
  // the owner it found, like a run parked from a DM.
  // Who commented on which post: a second comment while this waits does not send the DM again (commentWalkWaiting).
  vars = { ...vars, [COMMENT_FROM_VAR]: String(args.comment.fromUserId ?? ""), [COMMENT_POST_VAR]: String(args.comment.postId ?? "") };
  // How the DM began, for whoever answers it next (the AI employee's turn reads it).
  storyOf(args);
  if (args.story) vars = { ...vars, [COMMENT_CONTEXT_VAR]: args.story };
  const automation = args.run
    ? {
        automationRunId: args.run.id,
        handledBy: "flow",
        chatbotFlowId: args.run.flowId,
        flowVariables: { ...vars, __automationRunId: args.run.id, __automationPrevOwner: (conv as any)?.handledBy ?? null } as any,
      }
    : {};
  if (!conv) {
    conv = await prisma.conversation.create({
      data: {
        tenantId: args.tenantId,
        channel: channel as any,
        channelAccountId: args.send.channelAccountId,
        customerExternalId: psid,
        customerName: args.comment.fromUsername || null,
        status: "OPEN",
        chatbotFlowId: args.sourceChatbotFlowId,
        chatbotNodeId: pausedNodeId,
        flowVariables: vars as any,
        flowExpiresAt,
        ...automation,
      },
    });
  } else {
    await prisma.conversation.update({
      where: { id: conv.id },
      data: {
        chatbotFlowId: args.sourceChatbotFlowId,
        chatbotNodeId: pausedNodeId,
        flowVariables: vars as any,
        flowExpiresAt,
        ...automation,
      },
    });
  }
  if (args.run) args.run.conversationId = conv.id;
  await writeSentDms(args, conv.id);
}

/** The walk's DMs as the thread's OUTBOUND rows (the inbox and the AI see what the customer got), once each. */
async function writeSentDms(args: WalkArgs, conversationId: string): Promise<void> {
  const story = args.story;
  if (!story) return;
  const written = (story as any).__written ?? 0;
  for (const body of story.dms.slice(written)) {
    await prisma.message.create({
      data: { tenantId: args.tenantId, conversationId, channel: args.send.channel as any, direction: "OUTBOUND", body, messageType: "text", senderName: "Automation", status: "SENT", metadata: { source: "comment_automation" } as any },
    }).catch((e: any) => console.warn(`[comment-trigger] DM row not written: ${e?.message ?? e}`));
  }
  Object.defineProperty(story, "__written", { value: story.dms.length, enumerable: false, writable: true, configurable: true });
}

/**
 * The DM conversation to the AI employee: created (or found) by the PSID, owned by the employee, no automation cursor,
 * the comment's story kept for its turn. Its next turn is the customer's next message (Meta: nothing before it).
 */
async function handToAi(args: WalkArgs, aiAgentId: string, vars: Record<string, any>, nodeId: string): Promise<void> {
  storyOf(args);
  const psid = args.send.recipientPsid;
  if (!psid) return;
  const { conversationAccountScope } = await import("@chatcenter/shared/src/lib/channel-account-reattach");
  const accountScope = await conversationAccountScope(prisma as any, { tenantId: args.tenantId, channel: args.send.channel, channelAccountId: args.send.channelAccountId });
  const found = await prisma.conversation.findFirst({ where: { tenantId: args.tenantId, channel: args.send.channel as any, customerExternalId: psid, ...accountScope, status: { not: "CLOSED" } }, orderBy: { createdAt: "desc" } });
  const flowVariables = { ...vars, ...(args.story ? { [COMMENT_CONTEXT_VAR]: args.story } : {}), ...(args.run ? { __handedBy: { flowId: args.run.flowId, nodeId, aiAgentId } } : {}) } as any;
  const data = { assignedAiAgentId: aiAgentId, handledBy: "ai_agent", chatbotFlowId: null, chatbotNodeId: null, automationRunId: null, flowVariables, flowExpiresAt: null };
  const conv = found
    ? await prisma.conversation.update({ where: { id: found.id }, data: data as any })
    : await prisma.conversation.create({ data: { tenantId: args.tenantId, channel: args.send.channel as any, channelAccountId: args.send.channelAccountId, customerExternalId: psid, customerName: args.comment.fromUsername || null, status: "OPEN", ...data } as any });
  if (args.run) args.run.conversationId = conv.id;
  await writeSentDms(args, conv.id);
  void Promise.resolve().then(() => publishEvent({ event: "conversation:updated", tenantId: args.tenantId, data: { id: conv.id, assignedAiAgentId: aiAgentId, handledBy: "ai_agent" } })).catch(() => {});
}

/**
 * An automation run stops at a send Meta refused, and the run log shows that
 * step as failed. (The playbook's comment_trigger walk keeps going, as before.)
 */
function sendFailed(args: WalkArgs): boolean {
  if (!args.run) return false;
  const last = args.run.trace[args.run.trace.length - 1];
  if (last) last.action = "send_failed";
  args.run.status = "failed";
  return true;
}

/**
 * Meta's comment-to-DM bridge lasts 24 h (flowExpiresAt; the idle sweep then
 * closes the conversation). A Wait for reply on it times out inside that, so
 * its timeout branch runs before the sweep.
 */
export const COMMENT_BRIDGE_WAIT_MAX_MS = 24 * 60 * 60_000 - 10 * 60_000;

/** Park an automation run at Wait for reply, with its timeout timer. */
async function parkForReply(args: WalkArgs, waitNode: GraphNode, vars: Record<string, any>): Promise<void> {
  // A playbook comment walk (a comment_trigger node, no automation run) parks too (2026-12-01, prod shani-social: Buttons
  // then Wait for reply never parked, so the customer's "שלחי לי" resumed nothing and the guide link never went):
  // the DM conversation holds the flow and the waiting node, and the customer's reply resumes it (incoming.worker:
  // chatbotFlowId + chatbotNodeId -> executeSubFlow; the main canvas -> executeMainFlow).
  if (!args.run) {
    await promoteToConversation(args, waitNode.id, vars);
    console.log(`[comment-trigger] playbook walk parked on ${waitNode.type} ${waitNode.id} (flow=${args.sourceChatbotFlowId ?? "main"})`);
    return;
  }
  await promoteToConversation(args, waitNode.id, vars);
  if (!args.run.conversationId) { args.run.status = "failed"; return; }
  args.run.status = "waiting";
  args.run.trace.push({ nodeId: waitNode.id, type: waitNode.type, action: "paused_for_reply" });
  // A buttons step waits only as long as its own timeoutMinutes (no timeout set: no timer, as in flow-executor).
  const isButtons = waitNode.type === "send_buttons";
  const minutes = Number(waitNode.data?.timeoutMinutes);
  if (isButtons && !(minutes > 0)) return;
  const asked = isButtons ? minutes * 60_000 : Number(waitNode.data?.timeoutMs) > 0 ? Number(waitNode.data.timeoutMs) : 30 * 60_000;
  const timeoutMs = Math.min(asked, COMMENT_BRIDGE_WAIT_MAX_MS);
  await flowResumeQueue.add(
    "resume",
    {
      tenantId: args.tenantId, conversationId: args.run.conversationId, flowKind: "sub", flowId: args.run.flowId,
      resumeNodeId: waitNode.id, channel: String(args.send.channel).toLowerCase(), message: "", timeout: true, automationRunId: args.run.id,
    },
    { delay: timeoutMs, removeOnComplete: true, removeOnFail: 100 },
  );
}

/** The post's caption a comment automation's trigger saved with its post (the post picker), for the AI's reply. */
export function commentPostCaption(nodes: GraphNode[]): string {
  for (const n of nodes ?? []) {
    const c = n?.data?.postCaption ?? n?.data?.post?.caption;
    if (typeof c === "string" && c.trim()) return c.trim().slice(0, 600);
  }
  return "";
}

// ─── Outbound: Private Reply, then DM by PSID ──────────────────────────────
//
// Three send shapes, all using the same first-send-is-Private-Reply rule:
//   sendOutbound            - plain text
//   sendOutboundWithButtons - quick-reply / buttons (IG+Messenger render as
//                             quick_replies; Meta supports them on the very
//                             first private reply)
//   sendOutboundMedia       - image / document. Private Reply doesn't accept
//                             media payloads, so we prime the PSID with a
//                             text private reply (caption / filename / URL)
//                             and emit the media via the regular DM endpoint.
//
// All three return boolean so the walker can bail when Private Reply fails
// (no PSID = no chance of resuming).

/** One of our sends went out: its mid, and "we just wrote to this customer" (the echo check reads both). */
async function rememberSend(send: CommentSendCtx, mid: string | null | undefined): Promise<void> {
  if (!mid) return;
  await rememberOwnSend(mid);
  await rememberOwnActivity(send.tenantId ?? "", send.recipientPsid);
}

async function sendOutbound(send: CommentSendCtx, text: string): Promise<boolean> {
  const adapter = getOutboundAdapter(send.channel);
  if (!adapter) {
    console.warn(`[comment-trigger] No outbound adapter for ${send.channel}`);
    return false;
  }

  // First send in this run: Private Reply on the comment. Captures the PSID.
  if (!send.recipientPsid) {
    if (!adapter.sendPrivateReply) {
      console.warn(`[comment-trigger] Adapter ${send.channel} lacks sendPrivateReply`);
      return false;
    }
    const result = await adapter.sendPrivateReply(
      send.credentials,
      send.channelAccountExternalId,
      send.commentId,
      text,
    );
    if (!result) {
      console.error(`[comment-trigger] Private reply failed (${send.channel}, comment=${send.commentId})`);
      return false;
    }
    send.recipientPsid = result.recipientPsid;
    (send.sent ??= []).push(text);
    await rememberSend(send, result.messageId);
    console.log(
      `[comment-trigger] Private reply sent (${send.channel}, message=${result.messageId}, psid=${result.recipientPsid || "<none>"})`,
    );
    return true;
  }

  // Subsequent sends: regular DM by PSID. The 24-hour standard messaging
  // window is open from the moment the private reply landed.
  const extId = await adapter.sendTextMessage(
    send.credentials,
    send.channelAccountExternalId,
    send.recipientPsid,
    text,
  );
  console.log(
    `[comment-trigger] Follow-up DM sent (${send.channel}, message=${extId || "<failed>"})`,
  );
  if (extId) (send.sent ??= []).push(text);
  await rememberSend(send, extId);
  return Boolean(extId);
}

/**
 * The generic template's card for a message (title and subtitle, 80 characters each, split at a word): null when the
 * message is longer than the two hold (it goes as text then, never cut).
 */
export function templateCard(body: string): { title: string; subtitle?: string } | null {
  const t = String(body ?? "").replace(/\s+/g, " ").trim();
  if (!t) return null;
  if (t.length <= 80) return { title: t };
  const cut = t.lastIndexOf(" ", 80);
  const at = cut > 20 ? cut : 80;
  const title = t.slice(0, at).trim(), subtitle = t.slice(at).trim();
  return subtitle.length <= 80 ? { title, subtitle } : null;
}

/** The templates to try for a private reply's text, in order: the generic card when it fits, the button template (640). */
export function templateShapes(body: string): Array<{ kind: "generic" | "button"; card: { title: string; subtitle?: string } | { text: string } }> {
  const out: Array<{ kind: "generic" | "button"; card: { title: string; subtitle?: string } | { text: string } }> = [];
  const card = templateCard(body);
  if (card) out.push({ kind: "generic", card });
  const text = String(body ?? "").trim();
  if (text && text.length <= 640) out.push({ kind: "button", card: { text } });
  return out;
}

/**
 * The public reply's wording (2026-12-15, Omer): one of data.text and data.textVariants, picked uniformly at random
 * among the non-empty ones, so a post's replies do not all read the same. No variants: data.text, as before.
 */
export function pickPublicText(data: any, random: () => number = Math.random): string {
  const all = [data?.text, ...(Array.isArray(data?.textVariants) ? data.textVariants : [])]
    .filter((t: unknown): t is string => typeof t === "string" && t.trim().length > 0);
  if (!all.length) return "";
  return all[Math.min(all.length - 1, Math.floor(random() * all.length))];
}

/** Instagram's text-only private reply: the message, then each reply button's title on its own line. */
export function privateReplyText(body: string, buttons: Array<{ title: string }>): string {
  const titles = buttons.map((b) => String(b.title ?? "").trim()).filter(Boolean);
  return titles.length ? `${body}\n\n${titles.join("\n")}` : body;
}

async function sendOutboundWithButtons(
  send: CommentSendCtx,
  bodyText: string,
  buttons: Array<{ id: string; title: string }>,
  links: Array<{ title: string; url: string }> = [],
): Promise<boolean> {
  if (!bodyText.trim()) return false;
  // Instagram's first message to a commenter (the private reply): a generic template with real buttons (2026-12-01,
  // probed on prod: Meta drops quick replies there but takes a generic template; a tap arrives as a postback whose
  // payload is the button id, and the parked flow resumes on it). Postback buttons for the answers, web_url for the
  // links, three at most. When Meta refuses every template (nothing is sent), or the text is longer than 640: the
  // text with the buttons' titles as lines, so a typed title still takes its branch.
  if (!send.recipientPsid && send.channel === "INSTAGRAM" && (buttons.length || links.length)) {
    const adapter = getOutboundAdapter(send.channel);
    if (adapter?.sendPrivateReplyTemplate) {
      const tplButtons = [
        ...buttons.map((b) => ({ type: "postback" as const, id: b.id, title: b.title })),
        ...links.map((l) => ({ type: "web_url" as const, url: l.url, title: l.title })),
      ].slice(0, 3);
      // Up to 160 characters: the generic card (proven on prod), then the button template; longer (up to 640): the
      // button template (2026-12-01: shani-social's message is ~250 characters). Each refusal sends nothing.
      for (const shape of templateShapes(bodyText)) {
        const r = await adapter.sendPrivateReplyTemplate(send.credentials, send.channelAccountExternalId, send.commentId, shape.card, tplButtons);
        if (r) {
          send.recipientPsid = r.recipientPsid;
          await rememberSend(send, r.messageId);
          (send.sent ??= []).push(privateReplyText(bodyText, tplButtons));
          console.log(`[comment-trigger] Private reply (${shape.kind} template, ${tplButtons.length} button(s)) sent (${send.channel}, message=${r.messageId}, psid=${r.recipientPsid || "<none>"})`);
          return true;
        }
        console.warn(`[comment-trigger] Private reply ${shape.kind} template refused (${send.channel}, comment=${send.commentId})`);
      }
      console.warn(`[comment-trigger] No template taken; sending the text with the buttons as lines (${send.channel}, comment=${send.commentId})`);
    }
    const withLinksText = links.length ? `${bodyText}\n\n${links.map((l) => `${l.title} ${l.url}`).join("\n")}` : bodyText;
    return sendOutbound(send, privateReplyText(withLinksText, buttons));
  }
  // A later DM with links (2026-12-15): the channel's button template, as a flow's DM sends it (answer buttons as
  // postbacks, three at most). Refused or not there: the links go in the text below.
  if (send.recipientPsid && links.length) {
    const adapter = getOutboundAdapter(send.channel);
    if (adapter?.sendButtonsWithLinks) {
      const mixed = [
        ...buttons.map((b) => ({ id: b.id, title: b.title, type: "reply" as const })),
        ...links.map((l, i) => ({ id: `link_${i}`, title: l.title, type: "url" as const, url: l.url })),
      ].slice(0, 3);
      try {
        const extId = await adapter.sendButtonsWithLinks(send.credentials, send.channelAccountExternalId, send.recipientPsid, bodyText, mixed);
        if (extId) {
          await rememberSend(send, extId);
          (send.sent ??= []).push(privateReplyText(bodyText, mixed));
          console.log(`[comment-trigger] Follow-up with link buttons sent (${send.channel}, message=${extId})`);
          return true;
        }
      } catch (err: any) {
        console.warn(`[comment-trigger] Follow-up link buttons refused (${send.channel}): ${String(err?.message ?? err).slice(0, 160)}; sending the links as text`);
      }
    }
  }
  // Links go in the text: a quick reply cannot open a page.
  const withLinks = links.length ? `${bodyText}\n\n${links.map((l) => `${l.title} ${l.url}`).join("\n")}` : bodyText;
  if (buttons.length === 0) return sendOutbound(send, withLinks);
  bodyText = withLinks;

  const adapter = getOutboundAdapter(send.channel);
  if (!adapter) {
    console.warn(`[comment-trigger] No outbound adapter for ${send.channel}`);
    return false;
  }

  // First send: Private Reply with quick_replies attached. IG and Messenger
  // adapters both pass a `quickReplies` arg straight through to Meta - buttons
  // land on the very first private reply.
  if (!send.recipientPsid) {
    if (!adapter.sendPrivateReply) {
      console.warn(`[comment-trigger] Adapter ${send.channel} lacks sendPrivateReply`);
      return false;
    }
    const result = await adapter.sendPrivateReply(
      send.credentials,
      send.channelAccountExternalId,
      send.commentId,
      bodyText,
      buttons,
    );
    if (!result) {
      console.error(`[comment-trigger] Private reply with buttons failed (${send.channel}, comment=${send.commentId})`);
      return false;
    }
    send.recipientPsid = result.recipientPsid;
    (send.sent ??= []).push(bodyText);
    await rememberSend(send, result.messageId);
    console.log(
      `[comment-trigger] Private reply (with buttons) sent (${send.channel}, message=${result.messageId}, psid=${result.recipientPsid || "<none>"})`,
    );
    return true;
  }

  // Subsequent: regular interactive DM by PSID.
  const extId = await adapter.sendInteractiveMessage(
    send.credentials,
    send.channelAccountExternalId,
    send.recipientPsid,
    bodyText,
    buttons,
  );
  console.log(
    `[comment-trigger] Follow-up interactive sent (${send.channel}, message=${extId || "<failed>"})`,
  );
  if (extId) (send.sent ??= []).push(bodyText);
  await rememberSend(send, extId);
  return Boolean(extId);
}

async function sendOutboundMedia(
  send: CommentSendCtx,
  mediaUrl: string,
  mediaType: "image" | "document",
  caption: string | undefined,
  filename: string | undefined,
): Promise<boolean> {
  if (!mediaUrl.trim()) return false;
  const adapter = getOutboundAdapter(send.channel);
  if (!adapter) {
    console.warn(`[comment-trigger] No outbound adapter for ${send.channel}`);
    return false;
  }

  // Prime the PSID via a text Private Reply, since Meta's Private Reply API
  // only accepts text + quick_replies - never an attachment payload. Caption
  // (when present) doubles as the priming message; otherwise filename, then
  // the URL itself, so the user always sees coherent content.
  if (!send.recipientPsid) {
    const priming =
      (caption && caption.trim()) ||
      (filename && filename.trim()) ||
      mediaUrl;
    const ok = await sendOutbound(send, priming);
    if (!ok) return false;
    // Caption already shown by the priming send - don't echo it on the media.
    caption = undefined;
  }

  if (!send.recipientPsid) {
    console.warn(`[comment-trigger] No PSID after priming send; cannot deliver ${mediaType}`);
    return false;
  }

  if (!adapter.sendMediaMessage) {
    // No native media support on this adapter - degrade to a text DM with the
    // URL so the user at least sees the link.
    const fallback = caption ? `${caption}\n${mediaUrl}` : mediaUrl;
    return sendOutbound(send, fallback);
  }

  const extId = await adapter.sendMediaMessage(
    send.credentials,
    send.channelAccountExternalId,
    send.recipientPsid,
    mediaUrl,
    mediaType,
    filename,
    caption,
  );
  console.log(
    `[comment-trigger] ${mediaType} sent (${send.channel}, message=${extId || "<failed>"})`,
  );
  await rememberSend(send, extId);
  return Boolean(extId);
}

// Public-comment reply (NOT a DM). IG: POST /{ig-comment-id}/replies.
// Messenger: POST /{comment-id}/comments. The walker continues regardless of
// outcome - the run is allowed to drop into a private DM afterwards.
async function sendCommentReplyOutbound(send: CommentSendCtx, text: string): Promise<boolean> {
  const adapter = getOutboundAdapter(send.channel);
  if (!adapter) {
    console.warn(`[comment-trigger] No outbound adapter for ${send.channel}`);
    return false;
  }
  if (!adapter.sendCommentReply) {
    console.warn(`[comment-trigger] Adapter ${send.channel} lacks sendCommentReply`);
    return false;
  }
  const newCommentId = await adapter.sendCommentReply(
    send.credentials,
    send.channelAccountExternalId,
    send.commentId,
    text,
  );
  console.log(
    `[comment-trigger] Public comment reply sent (${send.channel}, parent=${send.commentId}, new=${newCommentId || "<failed>"})`,
  );
  return Boolean(newCommentId);
}

// ─── Local helpers (kept inline so we don't import private flow-executor utils) ──

function interpolate(text: string, vars: Record<string, any>): string {
  if (!text) return "";
  return text.replace(/\{\{\s*([a-zA-Z0-9_.[\]]+)\s*\}\}/g, (_m, path: string) => {
    const v = vars[path] ?? getByPath(vars, path);
    if (v == null) return "";
    if (typeof v === "string") return v;
    if (typeof v === "number" || typeof v === "boolean") return String(v);
    try { return JSON.stringify(v); } catch { return ""; }
  });
}

function getByPath(obj: any, path: string): any {
  if (obj == null || !path) return undefined;
  const parts = path.replace(/\[(\w+)\]/g, ".$1").split(".").filter(Boolean);
  let cur: any = obj;
  for (const p of parts) {
    if (cur == null) return undefined;
    cur = cur[p];
  }
  return cur;
}

// Minimal condition_group evaluator. Mirrors the canvas semantics: ALL/ANY of
// rules; each rule is { variable, operator, value } against `vars`.
function evaluateConditionGroup(node: GraphNode, vars: Record<string, any>): boolean {
  const rules: Array<{ variable: string; operator: string; value: string }> =
    Array.isArray(node.data?.rules) ? node.data.rules : [];
  if (rules.length === 0) return true;
  const mode = String(node.data?.match || "all").toLowerCase();
  const results = rules.map((r) => {
    const left = String(vars[r.variable] ?? getByPath(vars, r.variable) ?? "");
    const right = String(r.value ?? "");
    switch (r.operator) {
      case "equals":              return left === right;
      case "not_equals":          return left !== right;
      case "contains":            return left.toLowerCase().includes(right.toLowerCase());
      case "not_contains":        return !left.toLowerCase().includes(right.toLowerCase());
      case "starts_with":         return left.toLowerCase().startsWith(right.toLowerCase());
      case "ends_with":           return left.toLowerCase().endsWith(right.toLowerCase());
      case "is_empty":            return left.trim() === "";
      case "is_not_empty":        return left.trim() !== "";
      default:                    return false;
    }
  });
  return mode === "any" ? results.some(Boolean) : results.every(Boolean);
}
