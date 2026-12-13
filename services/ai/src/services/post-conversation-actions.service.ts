/**
 * A durable record of what the post-conversation pipeline DID, one row per
 * action, for the customer card's "what happened after the conversation"
 * timeline.
 *
 * Reuses tool_execution_requests, where every live tool call already lands
 * through the ActionOrchestrator. A post-conversation row differs only in
 * `proposedBy.mode` ("post-chat" | "post-call"), so one reader serves both the
 * live calls and the after-close actions, and no schema change is needed.
 *
 * Row shape (read by the conversation service's conversation-actions route):
 *   tool       `<integration>.<verb>`, e.g. "hubspot.create_task",
 *              "internal.schedule_followup". The prefix keeps these rows out
 *              of analytics' bare-tool usage count (it reads `NOT contains "."`)
 *              and the verb keeps the shared label map working.
 *   args       { kind, integration, detail } - SHORT and safe to show a
 *              teammate: field NAMES (never values), a task title, times.
 *   status     completed | failed | proposed (needs approval) | skipped
 *   error      a short machine reason code for skipped/failed/proposed.
 *
 * Idempotent: the id is derived from (conversation, kind, key), so a voice
 * stage retried by BullMQ or a redelivered close overwrites its own row
 * instead of adding a second line to the timeline.
 *
 * Never throws: recording is bookkeeping and must not fail the pipeline.
 */
import { createHash } from "crypto";
import { prisma } from "@chatcenter/shared";

export type PostConversationPhase = "post-chat" | "post-call";

export type PostConversationActionKind =
  | "crm_update"
  | "note"
  | "task"
  | "followup_scheduled"
  | "status_change";

export type PostConversationActionStatus = "completed" | "failed" | "proposed" | "skipped";

export interface PostConversationActionDetail {
  fields?: string[];
  title?: string;
  dueAt?: string;
  scheduledAt?: string;
  statusTo?: string;
}

export interface PostConversationActionInput {
  tenantId: string;
  conversationId: string;
  phase: PostConversationPhase;
  kind: PostConversationActionKind;
  /** Distinguishes several actions of one kind in one conversation (a task title). */
  key?: string;
  /** Bare verb, e.g. "update_contact", "create_task", "create_note", "schedule_followup". */
  verb: string;
  /** Lowercase vendor slug, or "internal" when GOTCHA did it itself. */
  integration: string;
  status: PostConversationActionStatus;
  detail?: PostConversationActionDetail;
  /** Raw reason from the step; normalised by reasonCode(). */
  reason?: string | null;
  rationale?: string | null;
  /** Small, non-PII result ids (a scheduled message id, a vendor task id). */
  result?: Record<string, string | number | boolean | null>;
}

const TITLE_MAX = 140;

export function postActionId(conversationId: string, kind: string, key: string): string {
  const h = createHash("sha1").update(`${conversationId}|${kind}|${key}`).digest("hex").slice(0, 24);
  return `pca_${h}`;
}

/**
 * The step's free-text reason as a short snake_case code the screen can
 * translate. Known reasons map to stable codes; anything else is collapsed so
 * a provider message (which may carry customer data) is never stored here.
 */
export function reasonCode(reason: string | null | undefined): string | undefined {
  if (!reason) return undefined;
  const r = String(reason).toLowerCase();
  if (r.includes("no-crm-link") || r.includes("no_crm_link")) return "no_crm_link";
  if (r.includes("no-crm-adapter") || r.includes("no_crm_configured") || r.includes("no crm connector")) return "no_crm_connected";
  if (r.includes("no-adapter-task") || r.includes("no-create-note") || r.includes("notes-unsupported")) return "not_supported_by_crm";
  if (r.includes("approval")) return "requires_approval";
  if (r.includes("duplicate")) return "already_scheduled";
  if (r.includes("no-contact") || r.includes("contact not found")) return "no_contact";
  if (r.includes("channelaccount")) return "no_active_channel";
  if (r.includes("deny") || r.includes("denied") || r.includes("policy")) return "blocked_by_policy";
  if (r.includes("already_synced")) return "already_recorded";
  if (r.includes("timeout") || r.includes("timed out")) return "timeout";
  if (/\b(401|unauthori[sz]ed|token)\b/.test(r)) return "crm_auth_failed";
  if (/\b429\b|rate/.test(r)) return "rate_limited";
  return "failed";
}

/** Every reason code reasonCode() can return, for the screen's copy table. */
export const POST_ACTION_REASON_CODES = [
  "no_crm_link",
  "no_crm_connected",
  "not_supported_by_crm",
  "requires_approval",
  "already_scheduled",
  "no_contact",
  "no_active_channel",
  "blocked_by_policy",
  "already_recorded",
  "timeout",
  "crm_auth_failed",
  "rate_limited",
  "failed",
] as const;

function cleanDetail(d: PostConversationActionDetail | undefined): PostConversationActionDetail {
  const out: PostConversationActionDetail = {};
  if (!d) return out;
  if (Array.isArray(d.fields) && d.fields.length) out.fields = d.fields.map(String).slice(0, 40);
  if (d.title) {
    const t = String(d.title).trim();
    out.title = t.length > TITLE_MAX ? `${t.slice(0, TITLE_MAX - 1).trimEnd()}…` : t;
  }
  for (const k of ["dueAt", "scheduledAt"] as const) {
    const v = d[k];
    if (v) {
      const dt = new Date(v);
      if (!Number.isNaN(dt.getTime())) out[k] = dt.toISOString();
    }
  }
  if (d.statusTo) out.statusTo = String(d.statusTo).slice(0, 80);
  return out;
}

export async function recordPostConversationAction(input: PostConversationActionInput): Promise<void> {
  try {
    const integration = (input.integration || "internal").toLowerCase();
    const id = postActionId(input.conversationId, input.kind, input.key ?? "");
    const now = new Date();
    const terminal = input.status === "completed" || input.status === "failed" || input.status === "skipped";
    const args = { kind: input.kind, integration, detail: cleanDetail(input.detail) };
    const error = input.status === "completed" ? null : reasonCode(input.reason) ?? null;
    const result = input.result ?? undefined;
    await (prisma as any).toolExecutionRequest.upsert({
      where: { id },
      create: {
        id,
        tenantId: input.tenantId,
        conversationId: input.conversationId,
        proposedBy: { mode: input.phase, system: "post-conversation" },
        actor: { agentId: "system:post-conversation" },
        tool: `${integration}.${input.verb}`,
        args,
        rationale: (input.rationale ?? "").slice(0, 500),
        status: input.status,
        result,
        error,
        attempts: 1,
        proposedAt: now,
        startedAt: input.status === "proposed" ? null : now,
        completedAt: terminal ? now : null,
      },
      update: {
        tool: `${integration}.${input.verb}`,
        args,
        status: input.status,
        result,
        error,
        attempts: { increment: 1 },
        completedAt: terminal ? now : null,
      },
    });
  } catch (err: any) {
    console.warn(`[post-conversation-actions] record failed conv=${input.conversationId} kind=${input.kind}: ${err?.message ?? err}`);
  }
}

/** The tenant's CRM vendor slug, or "internal" when none is connected. */
export async function crmIntegrationSlug(tenantId: string): Promise<string> {
  try {
    const { resolveCrmVendor } = await import("./connectors/crm-adapter-resolver");
    const v = await resolveCrmVendor(tenantId);
    return v ? String(v).toLowerCase() : "internal";
  } catch {
    return "internal";
  }
}

/**
 * Status for a step that ran through action-executor.executeAction: a gate
 * that wants approval is "proposed", a skip for another reason is "skipped".
 */
export function statusFromExecution(r: { ok: boolean; skipped?: boolean; skipReason?: string }): PostConversationActionStatus {
  if (r.ok) return "completed";
  if (r.skipped && /approval/i.test(r.skipReason ?? "")) return "proposed";
  if (r.skipped) return "skipped";
  return "failed";
}

/** Vendor-side skip reasons that mean "nowhere to put it", not a failure. */
export function isNowhereReason(reason: string | undefined): boolean {
  return !!reason && /no-crm-link|no-crm-adapter|no-adapter-task|no-create-note|notes-unsupported|no_crm_configured|no-fields/.test(reason);
}

/**
 * The close projected into the CRM as an activity (syncCloseToCrm: a Zoho or
 * HubSpot note, a Salesforce task). "skipped" outcomes (no CRM, already
 * synced) add no line; a real attempt does, done or failed.
 */
export async function recordCloseActivity(
  tenantId: string,
  conversationId: string,
  phase: PostConversationPhase,
  out: { status?: string; synced?: boolean; vendor?: string; reason?: string } | null | undefined,
): Promise<void> {
  if (!out || out.status !== "ok") return;
  await recordPostConversationAction({
    tenantId, conversationId, phase,
    kind: "note", key: "activity", verb: "create_activity_note",
    integration: out.vendor ? String(out.vendor) : "internal",
    status: out.synced ? "completed" : "failed",
    reason: out.reason,
  });
}

export type PostActionRecorder = (a: Omit<PostConversationActionInput, "tenantId" | "conversationId" | "phase">) => Promise<void>;

/**
 * The GOTCHA-side customer profile update (intelligence ingest). For a tenant
 * with no CRM this is the ONLY place the extracted fields land, so it is the
 * "lead updated" line on the timeline. Values queued for human review are a
 * separate line, awaiting approval.
 */
export async function recordIntelIngest(
  rec: PostActionRecorder,
  ing: { ok: boolean; written: number; reviewed: number; writtenKeys?: string[]; reviewedKeys?: string[] },
): Promise<void> {
  if (!ing.ok) return;
  if (ing.written > 0) {
    await rec({ kind: "crm_update", key: "internal", verb: "update_contact", integration: "internal", status: "completed", detail: { fields: ing.writtenKeys } });
  }
  if (ing.reviewed > 0) {
    await rec({ kind: "crm_update", key: "internal-review", verb: "update_contact", integration: "internal", status: "proposed", reason: "requires_approval", detail: { fields: ing.reviewedKeys } });
  }
}

/**
 * The vendor CRM field patch (and the status change riding on it). A tenant
 * with no CRM gets no vendor line: the internal line above already says what
 * was updated, and "skipped: no CRM" on every conversation would be noise.
 */
export async function recordVendorPatch(
  rec: PostActionRecorder,
  crmSlug: string,
  res: { ok: boolean; outcome: string; reason?: string },
  fields: Record<string, unknown>,
  statusChange: { to: string } | null | undefined,
): Promise<void> {
  if (!res.ok && isNowhereReason(res.reason)) return;
  const status = res.ok ? "completed" : "failed";
  const keys = Object.keys(fields).filter((k) => k !== "status" && k !== "stage");
  if (keys.length > 0) {
    await rec({
      // A patch the adapter could only write as a note is still the update.
      kind: "crm_update", key: "vendor", verb: res.outcome === "note" ? "create_note" : "update_contact",
      integration: crmSlug, status, reason: res.reason, detail: { fields: keys },
    });
  }
  if (statusChange?.to) {
    await rec({ kind: "status_change", key: "status", verb: "update_contact", integration: crmSlug, status, reason: res.reason, detail: { statusTo: statusChange.to } });
  }
}
