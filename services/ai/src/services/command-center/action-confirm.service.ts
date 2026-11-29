/**
 * Deciding a Command Center action block (item 6): the user's confirm or
 * decline in the chat, the only approval these actions have.
 *
 * Idempotent through a compare-and-set on the message's `blocks` JSON: a
 * write lands only when the blocks are still exactly what was read, so two
 * confirms at once can never both move a block from "proposed" (the loser
 * re-reads and answers the block as it now is). Nothing else writes a decided
 * message's blocks except this file.
 */
import { prisma, type PermissionPrincipal, type Viewer } from "@chatcenter/shared";
import { logUserAction } from "../audit.service";
import { ownThread, openActionRun, emitActionRunEvent, type Owner } from "../assistant-threads.service";
import {
  actionKind,
  isActionBlock,
  mayDecide,
  publicBlock,
  PROPOSAL_TTL_MS,
  type ActionResult,
  type StoredActionBlock,
} from "./action-registry";
import "./action-kinds";
import { MAX_REPLY } from "./action-kinds";
import { casBlock } from "./block-cas";
export { casBlock };

export interface DecideInput {
  owner: Owner;
  principal: PermissionPrincipal;
  viewer?: Viewer;
  /** The caller's own bearer token, forwarded to the services that act as them. */
  authToken?: string;
  locale: "he" | "en";
  threadId: string;
  messageId: string;
  actionId: string;
  body: { decision?: unknown; text?: unknown; confirmText?: unknown };
  now?: () => Date;
}
export interface DecideOutcome { status: number; body: Record<string, unknown> }

const out = (b: StoredActionBlock) => publicBlock(b);

async function audit(i: DecideInput, block: StoredActionBlock) {
  const r = block.result as any;
  await logUserAction(
    i.owner.tenantId,
    i.owner.userId,
    `assistant.action.${block.kind}`,
    r?.targetId ? { type: String(r.targetType), id: String(r.targetId) } : undefined,
    { actionId: block.actionId, threadId: i.threadId, messageId: i.messageId, state: block.state, ...(r?.reason ? { reason: r.reason } : {}), ...(block.runId ? { runId: block.runId } : {}) },
  );
}

/** Settle a running block (sync result or an async run's end). */
async function settle(i: DecideInput, state: "done" | "failed", result: ActionResult, details?: unknown): Promise<StoredActionBlock | null> {
  const r = await casBlock(i.messageId, i.actionId, (b) => (b.state === "running" ? { ...b, state, result, ...(details !== undefined ? { details } : {}) } : null));
  if (r.ok && r.block) await audit(i, r.block);
  return r.block;
}

export async function decideAction(i: DecideInput): Promise<DecideOutcome> {
  const now = i.now ?? (() => new Date());
  const thread = await ownThread(i.owner, i.threadId);
  if (!thread) return { status: 404, body: { error: "Thread not found", code: "THREAD_NOT_FOUND" } };
  const msg = await prisma.assistantMessage.findFirst({ where: { id: i.messageId, threadId: thread.id }, select: { id: true, status: true, createdAt: true, blocks: true } });
  if (!msg) return { status: 404, body: { error: "Message not found", code: "MESSAGE_NOT_FOUND" } };
  const found = (Array.isArray(msg.blocks) ? (msg.blocks as unknown[]) : []).find((b) => isActionBlock(b) && b.actionId === i.actionId) as StoredActionBlock | undefined;
  if (!found) {
    // The answer is still being written: its blocks are saved when it ends.
    if (msg.status === "streaming") return { status: 409, body: { error: "The answer is still being written", code: "RUN_IN_PROGRESS" } };
    return { status: 404, body: { error: "Action not found", code: "ACTION_NOT_FOUND" } };
  }
  const def = actionKind(found.kind);
  if (!def) return { status: 409, body: { error: "This action can no longer be carried out", code: "action_unavailable", block: out(found) } };
  if (!def.permission || !def.execute) return { status: 400, body: { error: "This action has nothing to confirm", code: "action_not_decidable", block: out(found) } };
  if (!(await mayDecide(i.principal, def.permission))) {
    return { status: 403, body: { error: "Permission denied", code: "PERMISSION_DENIED", permissions: def.permission.permission ? [def.permission.permission] : [], ...(def.permission.permission ? {} : { roles: def.permission.roles }) } };
  }

  const decision = i.body?.decision;
  if (decision !== "confirm" && decision !== "decline") return { status: 400, body: { error: "decision must be confirm or decline", code: "INVALID_DECISION" } };
  let editedText: string | undefined;
  if (decision === "confirm" && i.body.text !== undefined && def.presentation === "reply") {
    const t = typeof i.body.text === "string" ? i.body.text.trim() : "";
    if (!t) return { status: 400, body: { error: "Text required", code: "TEXT_REQUIRED" } };
    if (t.length > MAX_REPLY) return { status: 400, body: { error: "Text too long", code: "TEXT_TOO_LONG", max: MAX_REPLY } };
    editedText = t;
  }

  const decided = (b: StoredActionBlock): DecideOutcome | null => {
    if (b.state === "proposed") return null;
    if (b.state === "expired") return { status: 410, body: { error: "This proposal has expired", code: "action_expired", block: out(b) } };
    const confirmed = b.state === "running" || b.state === "done" || b.state === "failed";
    // The same decision again is answered with the block as it is now.
    if ((decision === "confirm" && confirmed) || (decision === "decline" && b.state === "declined")) return { status: 200, body: { block: out(b) } };
    return { status: 409, body: { error: "This action was already decided", code: "action_decided", block: out(b) } };
  };

  const early = decided(found);
  if (early) return early;

  // Past 24 hours a proposal is no longer actionable: saved expired.
  if (now().getTime() - new Date(msg.createdAt).getTime() > PROPOSAL_TTL_MS) {
    const r = await casBlock(i.messageId, i.actionId, (b) => (b.state === "proposed" ? { ...b, state: "expired" } : null));
    if (!r.ok && r.block) return decided(r.block) ?? { status: 410, body: { error: "This proposal has expired", code: "action_expired", block: out(r.block) } };
    return { status: 410, body: { error: "This proposal has expired", code: "action_expired", block: out(r.block ?? found) } };
  }

  const stamp = { decidedBy: i.owner.userId, decidedAt: now().toISOString() };
  if (decision === "decline") {
    const r = await casBlock(i.messageId, i.actionId, (b) => (b.state === "proposed" ? { ...b, state: "declined", ...stamp } : null));
    if (!r.ok) return r.block ? decided(r.block) ?? { status: 200, body: { block: out(r.block) } } : { status: 404, body: { error: "Action not found", code: "ACTION_NOT_FOUND" } };
    return { status: 200, body: { block: out(r.block!) } };
  }

  // A destructive action is confirmed by typing its word.
  if (def.presentation === "destructive" && (typeof i.body.confirmText !== "string" || i.body.confirmText !== found.confirmWord)) {
    return { status: 422, body: { error: "The confirmation does not match", code: "confirm_mismatch", block: out(found) } };
  }

  const ctx = {
    tenantId: i.owner.tenantId, userId: i.owner.userId, viewer: i.viewer, authToken: i.authToken, locale: i.locale,
    input: found.input, block: found, edit: editedText !== undefined ? { text: editedText } : {}, threadId: thread.id, messageId: msg.id,
  };
  if (def.precheck) {
    const refused = await def.precheck(ctx);
    if (refused) return refused;
  }

  // The claim: only one confirm moves it out of "proposed"; every other gets the block as it is.
  const claim = await casBlock(i.messageId, i.actionId, (b) => (b.state === "proposed" ? { ...b, state: "running", ...stamp } : null));
  if (!claim.ok) return claim.block ? decided(claim.block) ?? { status: 200, body: { block: out(claim.block) } } : { status: 404, body: { error: "Action not found", code: "ACTION_NOT_FOUND" } };

  let outcome;
  try {
    outcome = await def.execute({ ...ctx, block: claim.block! });
  } catch (err: any) {
    console.error(`[cc-actions] ${found.kind} ${found.actionId} failed:`, err?.message);
    outcome = { state: "failed" as const, reason: "error" };
  }

  if (outcome.state === "running") {
    const runId = outcome.runId;
    const running = await casBlock(i.messageId, i.actionId, (b) => (b.state === "running" ? { ...b, runId } : null));
    await openActionRun({ runId, owner: i.owner, threadId: thread.id, messageId: msg.id }).catch((err) => console.warn("[cc-actions] run store:", err?.message));
    void outcome.done
      .catch(() => ({ state: "failed" as const, result: { reason: "learning_failed" } as ActionResult }))
      .then(async (end) => {
        const b = await settle(i, end.state, end.result);
        if (b) await emitActionRunEvent(runId, msg.id, out(b));
      })
      .catch((err) => console.error("[cc-actions] async settle failed:", err?.message));
    return { status: 202, body: { block: out(running.block ?? claim.block!), runId } };
  }

  const result: ActionResult = outcome.state === "done" ? outcome.result : { reason: outcome.reason };
  const b = await settle(i, outcome.state, result, outcome.details);
  const block = out(b ?? claim.block!);
  if (outcome.state === "failed" && outcome.http) {
    // The owning service refused this user: the existing permission-denied shape, with the block.
    if (outcome.http.status === 403) {
      return { status: 403, body: { error: "Permission denied", code: "PERMISSION_DENIED", permissions: outcome.http.permissions ?? [], reason: outcome.reason, block } };
    }
    return { status: outcome.http.status, body: { error: "The action could not be carried out", code: outcome.http.code, reason: outcome.reason, block } };
  }
  return { status: 200, body: { block } };
}
