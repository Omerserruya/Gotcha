/**
 * "What happened after the conversation" (Omer, 2026-12-13): per conversation, its summary's state and the
 * actions taken, after the close (the post-conversation pipeline) and during it (the AI's live tool calls).
 *
 * One source for both: tool_execution_requests. Live calls land there through the action orchestrator; the
 * post-conversation pipeline writes its actions there too, with proposedBy.mode "post-chat" | "post-call" and a
 * short, display-safe `args` ({ kind, integration, detail }) - see services/ai post-conversation-actions.service.
 * A live row's args and result are never read here: they hold customer data.
 *
 * The summary: CallAnalysis (finalSummary, and the post-chat claim in meta), or for a call its
 * VoiceCallPostProcessing stage.
 */
import { activityLabelKey } from "@chatcenter/shared/src/lib/ai-activity-labels";

export type ActionPhase = "after" | "live";
export type ActionStatus = "done" | "failed" | "awaiting_approval" | "skipped" | "running" | "denied";

export interface ConversationAction {
  id: string;
  phase: ActionPhase;
  kind: string;
  status: ActionStatus;
  integration: string;
  labelKey: string;
  tool: string;
  detail: {
    fields?: Array<{ key: string; label?: string }>;
    title?: string;
    dueAt?: string;
    scheduledAt?: string;
    statusTo?: string;
    /** team_question: the question the AI asked the team. */
    question?: string;
    /** handover: who drives now ("human" | "ai_agent" | "flow"), and the person's name when a person took it. */
    handoverTo?: string;
    toName?: string | null;
    /** tag_added: the tag's name, and who added it (null when the AI did). */
    tag?: string;
    byName?: string | null;
  };
  reason?: string;
  approvalId?: string;
  /** A decided tool request: the name of the person who approved or denied it (2026-12-15, Frontend contract). */
  decidedByName?: string | null;
  at: string;
}

export interface ConversationSummaryState {
  status: "running" | "done" | "failed";
  text?: string;
  reason?: string;
  at: string;
}

const AFTER_MODES = new Set(["post-chat", "post-call"]);

/** Live label → kind. Lookups are kind "lookup" so the card can fold them. */
const KIND_BY_LABEL: Record<string, string> = {
  saving_customer: "crm_update",
  tagging_customer: "tag_added",
  adding_note: "note",
  creating_task: "task",
  scheduling_followup: "followup_scheduled",
  booking_meeting: "meeting_scheduled",
  handing_to_team: "handover",
  processing_refund: "order_action",
  cancelling_order: "order_action",
  handling_return: "order_action",
  updating_order: "order_action",
  sending_payment_link: "order_action",
  sending_order_email: "order_action",
  creating_discount: "order_action",
  looking_up_order: "lookup",
  checking_products: "lookup",
  checking_delivery: "lookup",
  checking_payment: "lookup",
  checking_calendar: "lookup",
  checking_discount: "lookup",
  checking_refund: "lookup",
  identifying_customer: "lookup",
};

export function kindForLabel(labelKey: string): string {
  return KIND_BY_LABEL[labelKey] ?? "tool";
}

const STATUS: Record<string, ActionStatus> = {
  completed: "done",
  failed: "failed",
  proposed: "awaiting_approval",
  skipped: "skipped",
  running: "running",
  approved: "running",
  denied: "denied",
};

/** "shopify.order_lookup" → "shopify"; "integration_x" or a bare internal tool → "internal". */
export function integrationOfTool(tool: string): string {
  const t = String(tool ?? "");
  if (!t.includes(".")) return "internal";
  const head = t.slice(0, t.indexOf(".")).toLowerCase();
  return /^[a-z0-9_-]{1,40}$/.test(head) ? head : "internal";
}

const ISO = (d: unknown): string | undefined => {
  if (!d) return undefined;
  const dt = new Date(d as any);
  return Number.isNaN(dt.getTime()) ? undefined : dt.toISOString();
};

const REASON_CODE = /^[a-z][a-z0-9_]{0,40}$/;

const TEXT_MAX = 300;
const clip = (t: unknown) => { const s = String(t ?? "").trim(); return s.length > TEXT_MAX ? `${s.slice(0, TEXT_MAX - 1).trimEnd()}…` : s; };

export interface RequestRow {
  id: string;
  conversationId: string;
  tool: string;
  status: string;
  error?: string | null;
  args?: any;
  proposedBy?: any;
  proposedAt: Date | string;
  startedAt?: Date | string | null;
  completedAt?: Date | string | null;
}

/**
 * One request row as a card line, or null when it is a lookup and lookups were not asked for.
 * `fieldLabels`: the tenant's field key → label. `approvals`: pending approval ids by conversation + bare tool.
 */
export function projectAction(
  r: RequestRow,
  opts: { includeLookups: boolean; fieldLabels: Map<string, string>; approvalFor: (conversationId: string, tool: string) => string | undefined },
): ConversationAction | null {
  const after = AFTER_MODES.has(String(r.proposedBy?.mode ?? ""));
  const labelKey = activityLabelKey(r.tool);
  const status = STATUS[r.status] ?? "running";
  const at = ISO(r.completedAt) ?? ISO(r.startedAt) ?? ISO(r.proposedAt) ?? new Date(0).toISOString();

  if (after) {
    const a = (r.args && typeof r.args === "object" ? r.args : {}) as Record<string, any>;
    const d = (a.detail && typeof a.detail === "object" ? a.detail : {}) as Record<string, any>;
    const detail: ConversationAction["detail"] = {};
    if (Array.isArray(d.fields) && d.fields.length) {
      detail.fields = d.fields.map(String).slice(0, 40).map((key: string) => {
        const label = opts.fieldLabels.get(key);
        return label ? { key, label } : { key };
      });
    }
    if (typeof d.title === "string" && d.title) detail.title = d.title.slice(0, 140);
    for (const k of ["dueAt", "scheduledAt"] as const) { const v = ISO(d[k]); if (v) detail[k] = v; }
    if (typeof d.statusTo === "string" && d.statusTo) detail.statusTo = d.statusTo.slice(0, 80);
    const reason = status !== "done" && typeof r.error === "string" && REASON_CODE.test(r.error) ? r.error : undefined;
    return {
      id: r.id,
      phase: "after",
      kind: typeof a.kind === "string" && a.kind ? a.kind : kindForLabel(labelKey),
      status,
      integration: typeof a.integration === "string" && a.integration ? a.integration : integrationOfTool(r.tool),
      labelKey,
      tool: r.tool,
      detail,
      ...(reason ? { reason } : {}),
      at,
    };
  }

  // A tag taken off is no tag added (remove_tag shares the tagging label).
  const kind = labelKey === "tagging_customer" && /(^|[._])remove/.test(String(r.tool)) ? "crm_update" : kindForLabel(labelKey);
  if (kind === "lookup" && !opts.includeLookups) return null;
  // The AI's tag tools tag the store or CRM customer, not GOTCHA's tag tables: the tag is the tool's own "tag" argument
  // (a label, never customer data; nothing else of a live row's args is read).
  const liveDetail: ConversationAction["detail"] = {};
  if (kind === "tag_added" && typeof r.args?.tag === "string" && r.args.tag.trim()) liveDetail.tag = clip(r.args.tag);
  // A live row's error is the provider's text (it can quote the customer): only a fixed code goes out.
  const reason = status === "failed" ? "failed" : status === "denied" ? "denied" : status === "awaiting_approval" ? "requires_approval" : undefined;
  const approvalId = status === "awaiting_approval" ? opts.approvalFor(r.conversationId, r.tool) : undefined;
  return {
    id: r.id,
    phase: "live",
    kind,
    status,
    integration: integrationOfTool(r.tool),
    labelKey,
    tool: r.tool,
    detail: liveDetail,
    ...(reason ? { reason } : {}),
    ...(approvalId ? { approvalId } : {}),
    at,
  };
}

// ─── Lines from other records (2026-12-15, Frontend contract): all live and done ──────────────


/** The AI asked the team a question (the systemEvent=team_question message). */
export function teamQuestionAction(m: { id: string; createdAt: Date | string; metadata?: any }): ConversationAction | null {
  const q = clip(m.metadata?.teamQuestion);
  if (!q) return null;
  return { id: `tq_${m.id}`, phase: "live", kind: "team_question", status: "done", integration: "internal", labelKey: "team_question", tool: "team_question", detail: { question: q }, at: ISO(m.createdAt) ?? new Date(0).toISOString() };
}

const HANDLERS = new Set(["human", "ai_agent", "flow"]);
/**
 * The reasons whose actor is the person who now drives: they claimed it, or they replied. The table has no target
 * column; on any other reason (an escalation, "AI stopped") the actor is not known to be the target: toName null.
 */
const ACTOR_IS_TARGET = new Set(["takeover", "human_replied"]);
/** A change of who drives the conversation (conversation_handovers). */
export function handoverAction(h: { id: string; toHandler: string; actorUserId?: string | null; reason?: string | null; at: Date | string }, nameOf: (userId: string) => string | null): ConversationAction | null {
  if (!HANDLERS.has(String(h.toHandler))) return null;
  const detail: ConversationAction["detail"] = { handoverTo: h.toHandler };
  if (h.toHandler === "human") detail.toName = h.actorUserId && ACTOR_IS_TARGET.has(String(h.reason ?? "")) ? nameOf(h.actorUserId) : null;
  return { id: `ho_${h.id}`, phase: "live", kind: "handover", status: "done", integration: "internal", labelKey: "handing_to_team", tool: "handover", detail, at: ISO(h.at) ?? new Date(0).toISOString() };
}

/**
 * A tag put on the conversation or on its customer (conversation_tags, contact_tags). addedBy "ai_agent" (the AI
 * employee's tag, 2026-12-15), "ai" or none is the AI.
 */
export function tagAction(t: { key: string; tagName: string; addedBy?: string | null; addedAt: Date | string }, nameOf: (userId: string) => string | null): ConversationAction {
  const byAi = !t.addedBy || t.addedBy === "ai" || t.addedBy === "ai_agent";
  return { id: `tag_${t.key}`, phase: "live", kind: "tag_added", status: "done", integration: "internal", labelKey: "tagging_customer", tool: "tag", detail: { tag: clip(t.tagName), byName: byAi ? null : nameOf(String(t.addedBy)) }, at: ISO(t.addedAt) ?? new Date(0).toISOString() };
}

/** A product card that went out (its own OUTBOUND row, written after the reply by the outbox). */
export function cardAction(m: { id: string; messageType: string; createdAt: Date | string }): ConversationAction {
  return { id: `card_${m.id}`, phase: "live", kind: "card_sent", status: "done", integration: "internal", labelKey: "sending_card", tool: String(m.messageType), detail: {}, at: ISO(m.createdAt) ?? new Date(0).toISOString() };
}

export const HANDOVER_DEDUPE_MS = 60_000;
/**
 * One hand-over, one line (Supervisor 2026-12-15): the AI's own handing_to_team tool call and the hand-over table's
 * row are the same event. When a table row is within 60 s of the tool line, the table row stays (it names the person).
 */
export function dedupeHandovers(actions: ConversationAction[]): ConversationAction[] {
  const table = actions.filter((a) => a.kind === "handover" && a.tool === "handover").map((a) => new Date(a.at).getTime());
  if (!table.length) return actions;
  return actions.filter((a) => {
    if (a.kind !== "handover" || a.tool === "handover" || a.phase !== "live") return true;
    const t = new Date(a.at).getTime();
    return !table.some((x) => Math.abs(x - t) <= HANDOVER_DEDUPE_MS);
  });
}

/** The bare tool name, for matching an approval to its request ("integration.hubspot.create_deal" → "create_deal"). */
export function bareTool(tool: string): string {
  const s = String(tool ?? "");
  return (s.includes(".") ? s.slice(s.lastIndexOf(".") + 1) : s).replace(/^integration_/, "");
}

/** A post-chat run that holds its claim this long without a summary has died. */
export const SUMMARY_STALE_MS = 10 * 60 * 1000;
const SUMMARY_TEXT_MAX = 1500;

/**
 * The summary's state. `analysis`: the CallAnalysis row (or null); `postCall`: a call's post-processing row.
 * null: no summary was ever started.
 */
export function summaryState(
  analysis: { status?: string | null; finalSummary?: string | null; meta?: any; startedAt?: Date | string | null; completedAt?: Date | string | null } | null,
  postCall: { stage: string; lastError?: string | null; startedAt?: Date | string | null; finishedAt?: Date | string | null } | null,
  now: number = Date.now(),
): ConversationSummaryState | null {
  const text = typeof analysis?.finalSummary === "string" ? analysis.finalSummary.trim() : "";
  if (text) {
    return {
      status: "done",
      text: text.length > SUMMARY_TEXT_MAX ? `${text.slice(0, SUMMARY_TEXT_MAX - 1).trimEnd()}…` : text,
      at: ISO(analysis?.completedAt) ?? ISO(postCall?.finishedAt) ?? ISO(analysis?.startedAt) ?? new Date(now).toISOString(),
    };
  }
  if (postCall) {
    if (postCall.stage === "FAILED") return { status: "failed", reason: "pipeline_failed", at: ISO(postCall.finishedAt) ?? ISO(postCall.startedAt) ?? new Date(now).toISOString() };
    if (postCall.stage === "FINALIZED") return { status: "failed", reason: "no_summary", at: ISO(postCall.finishedAt) ?? new Date(now).toISOString() };
    return { status: "running", at: ISO(postCall.startedAt) ?? new Date(now).toISOString() };
  }
  const claim = analysis?.meta && typeof analysis.meta === "object" ? ISO((analysis.meta as any).postChatClaimAt) : undefined;
  if (claim) {
    return now - new Date(claim).getTime() < SUMMARY_STALE_MS
      ? { status: "running", at: claim }
      : { status: "failed", reason: "no_summary", at: claim };
  }
  return null;
}

/** Every reason code a line can carry, for the screen's copy table. Keep in step with services/ai POST_ACTION_REASON_CODES. */
export const ACTION_REASON_CODES = [
  "no_crm_link", "no_crm_connected", "not_supported_by_crm", "requires_approval", "already_scheduled", "no_contact",
  "no_active_channel", "blocked_by_policy", "already_recorded", "timeout", "crm_auth_failed", "rate_limited", "failed", "denied",
] as const;

export const SUMMARY_REASON_CODES = ["pipeline_failed", "no_summary"] as const;
