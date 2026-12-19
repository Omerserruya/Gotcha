/**
 * Reply engine v4: the output and trace contract (spec V4_SPEC_FOR_RND.md, Omer 12-19).
 *
 * A v4 turn = context + agent loop + ONE structured output + 4 guards + ONE hand-over policy. Every turn writes one
 * V4Trace (auditLog action "ai.v4.turn"), whatever its outcome: there is no untraced path.
 *
 * This file is the contract the eval harness reads. Change it only with a traceVersion bump.
 */

export const V4_TRACE_VERSION = 3 as const;
// 3 (12-19, the escalation audit): silentReason (agent_paused), failure (the model failed twice: an honest line + owner question).
// 2 (12-19, the eval harness): sent[] (what goes on the wire, in order), inbound[] (the customer's words this turn
// answered, masked), context.now always with the IL offset (never Z).

/** ENGINE_V4: off (default) | shadow (compute + store, never send) | on (v4 answers). Per-tenant allowlist beside it. */
export type V4Mode = "off" | "shadow" | "on";

export type V4Status = "continue" | "resolved" | "handoff";

/**
 * The closed list of hand-over reasons (the policy table's rows that hand over).
 * - asked_for_person: the customer asked for a person or a call.
 * - callback .. special_quote: a needed human action; ALWAYS handed over, never dropped.
 * - complaint: anger, a complaint or churn ("הפסדתם אותי"): apology, then hand over.
 * - owner_rule: an owner's written rule says hand over.
 * - no_staff_webchat: web chat with no staff to take it: contact captured, owner alerted on WhatsApp, an ETA given.
 */
export const V4_HANDOFF_REASONS = [
  "asked_for_person",
  "callback",
  "order_change",
  "order_cancel",
  "refund",
  "damage",
  "reservation",
  "special_quote",
  "complaint",
  "owner_rule",
  "no_staff_webchat",
] as const;
export type V4HandoffReason = (typeof V4_HANDOFF_REASONS)[number];

/** The reasons that are a needed human action (the policy never drops these). */
export const V4_HUMAN_ACTIONS: ReadonlySet<V4HandoffReason> = new Set([
  "callback", "order_change", "order_cancel", "refund", "damage", "reservation", "special_quote",
]);

/** What a claim states; facts of these kinds must come from a tool result or a doc (guard a). */
export type V4ClaimKind = "price" | "stock" | "order_status" | "datetime" | "link" | "product_name" | "policy" | "not_carried" | "other";

export interface V4Claim {
  kind: V4ClaimKind;
  /** The words of the reply that state it. */
  value: string;
  /** The source the model cites: a tool call id ("tool:<n>") or a knowledge/procedure id ("doc:<id>"). Null = none. */
  sourceId: string | null;
}

export type V4CommitmentKind = "reservation" | "booking" | "callback" | "follow_up" | "price_hold" | "other";

export interface V4Commitment {
  kind: V4CommitmentKind;
  /** The words of the reply that promise it. */
  text: string;
  /** When it is due, if the reply says (ISO, Asia/Jerusalem offset). */
  dueAt: string | null;
  /** What backs it (guard b): an executed action ("tool:<n>"), "handoff" or "owner_question". Null = unbacked. */
  backedBy: string | null;
}

/** The model's ONE structured output per turn (the final round of the agent loop). */
export interface V4ModelOutput {
  /** The customer-facing reply. "" only with status handoff and a policy line, or a reaction-only turn. */
  reply: string;
  status: V4Status;
  handoff_reason: V4HandoffReason | null;
  /** The details collected for the person taking over (name, order, what is needed); null when no hand-over. */
  handoff_details: string | null;
  /** An async question to the owner (WhatsApp); the AI keeps the conversation. */
  owner_question: string | null;
  commitments: V4Commitment[];
  claims: V4Claim[];
  /** The reply asks the customer something and waits for the answer (the only case idle reminders may run). */
  awaiting_customer: boolean;
}

export type V4GuardName = "facts" | "commitments" | "blocked_topics" | "privacy";

export interface V4GuardResult {
  guard: V4GuardName;
  pass: boolean;
  /** Short machine reasons, e.g. "price:unsourced:149", "commitment:unbacked:callback". */
  reasons: string[];
}

/** The policy table's rows (one deterministic module, policy.ts). */
export type V4PolicyRule =
  | "small_talk"         // greeting, emoji, thanks, story mention, spam: answer or react, never hand over
  | "missing_fact"       // search first; answer the rest + "checking, will get back" + owner_question
  | "asked_for_person"   // hand over, human line, real ETA from the hours in IL time
  | "needs_human_action" // ALWAYS hand over, with details
  | "complaint"          // apology, then hand over
  | "owner_rule"         // as written
  | "webchat_no_staff"   // capture contact, alert owner, ETA
  | "model";             // none of the above: the model's own status stands

export interface V4PolicyDecision {
  rule: V4PolicyRule;
  action: "answer" | "react" | "handoff" | "owner_question";
  handoffReason: V4HandoffReason | null;
  /** Set when the policy changed what the model said (e.g. the model answered a needed human action). */
  overrodeModel: boolean;
  /** Where the decision came from: the edge shortcut (before any model call) or after the model's output. */
  stage: "edge" | "after_model";
  /** A real ETA line source for a hand-over: the next opening in IL time, or "now" when open. */
  eta: { openNow: boolean; nextOpeningIso: string | null } | null;
}

export interface V4ToolCall {
  /** "tool:<n>", the id claims and commitments cite. */
  id: string;
  tool: string;
  ok: boolean;
  /** True when the first attempt failed and it was tried once more. */
  retried: boolean;
  ms: number;
  /** For searches: how many results came back (0 = an empty search; null = the call failed). */
  results: number | null;
  /** A failure's short reason (timeout, http_500, not_connected...). */
  error: string | null;
  /** Writes: the action ran (backs a commitment). */
  action: boolean;
  /** A store search: hit (a product named like the query), miss (results, none named so), empty, unknown (failed). */
  searchState?: "hit" | "miss" | "empty" | "unknown" | null;
}

export interface V4ModelCall { round: number; model: string; ms: number; input: number; output: number; cached: number; tools: string[] }

export interface V4Context {
  /** Now, as an ISO string with the Asia/Jerusalem offset (+02:00 / +03:00), never "Z". */
  now: string;
  timeZone: "Asia/Jerusalem";
  /** Today's hours as text ("09:30-19:00"), null when the business has none saved; openNow null then too. */
  todayHours: string | null;
  openNow: boolean | null;
  nextOpeningIso: string | null;
  channel: string;
  procedures: number;
  knowledgeIds: string[];
  openCommitments: number;
  customerIdentified: boolean;
  orders: number;
  /** What the customer is looking at: the widget page's product, an IG post or ad. */
  looking: { kind: "product" | "page" | "ig_post" | "ig_ad" | "ig_story"; ref: string } | null;
  blockedTopics: number;
}

export type V4Outcome =
  | "answered"        // a reply, status continue or resolved
  | "handoff"         // the policy handed over
  | "owner_question"  // answered what it could + asked the owner
  | "safe_answer"     // a guard failed twice: the safe answer + owner_question
  | "react"           // small talk answered by a reaction or a short line
  | "silent"          // nothing to say (an echo, a duplicate)
  | "aborted"         // a newer customer message took over
  | "error";          // the turn threw; the trace says where

export interface V4SentItem {
  kind: "text" | "card" | "carousel" | "reaction";
  /** For text: the message as sent. */
  text?: string;
  /** For cards and carousels: the products shown. */
  productIds?: string[];
  /** ISO with the IL offset: when it went (on) or when the turn finished (shadow). */
  at: string;
}

export interface V4Trace {
  engine: "v4";
  traceVersion: typeof V4_TRACE_VERSION;
  mode: Exclude<V4Mode, "off">;
  tenantId: string;
  conversationId: string;
  turnId: string | null;
  /** The customer message ids this turn answered. */
  inboundIds: string[];
  /** The customer's words this turn answered, in order, phones and emails masked (a voice note: its transcript). */
  inbound: Array<{ id: string; text: string; type: string }>;
  startedAt: string;
  ms: number;
  model: string;
  context: V4Context;
  /** The edge shortcut's decision (before any model call), when it took the turn. */
  edge: V4PolicyDecision | null;
  calls: V4ModelCall[];
  tools: V4ToolCall[];
  /** The first guard pass, and the second after the one targeted retry (absent when the first passed). */
  guards: V4GuardResult[];
  guardsRetry: V4GuardResult[] | null;
  /** The model's last structured output, as it gave it (before the policy). */
  output: V4ModelOutput | null;
  policy: V4PolicyDecision;
  /** What the turn sends (on) or would send (shadow). */
  final: {
    reply: string | null;
    status: V4Status;
    handoffReason: V4HandoffReason | null;
    ownerQuestion: string | null;
    awaitingCustomer: boolean;
    /** resolved: the quiet close runs after this many minutes unless the customer writes again. */
    closeAfterMinutes: number | null;
  };
  /** What the turn puts on the wire (on) or would (shadow), in order. One text item per message sent. */
  sent: V4SentItem[];
  outcome: V4Outcome;
  /** Shadow only: what v3 sent for the same turn, for the daily comparison (null when v3 sent nothing). */
  v3?: { reply: string | null; handoffWhy: string | null; outcome: string } | null;
  /**
   * A replay of a past turn (2026-12-19): the clock is the turn's own time and the history is cut there, but the
   * catalogue, knowledge, state and the employee's settings are today's. replayRanAt is when the replay ran.
   */
  replay?: true;
  replayRanAt?: string;
  error: string | null;
  /** Why the turn sent nothing (outcome "silent"): "agent_paused" (the employee is not ACTIVE), "no_text"... */
  silentReason: string | null;
  /** The model failed twice (ai_service_failure): the turn sent the honest line + an owner question; error kept. */
  failure: { stage: "model"; attempts: number; error: string } | null;
}

/** What /api/ai-bot/v4/turn returns, and what "on" mode maps onto the worker's v3 result. */
export interface V4TurnResult {
  reply: string | null;
  status: V4Status;
  handoff: { reason: V4HandoffReason; details: string | null; eta: V4PolicyDecision["eta"] } | null;
  ownerQuestion: string | null;
  commitments: V4Commitment[];
  claims: V4Claim[];
  awaitingCustomer: boolean;
  closeAfterMinutes: number | null;
  sideEffect: boolean;
  auditId: string | null;
  trace: V4Trace;
}
