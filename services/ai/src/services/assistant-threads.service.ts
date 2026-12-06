/**
 * Home chat threads (docs/api/assistant-threads-v1.md, stage 1).
 *
 * One engine: every answer is a run of the existing assistant runtime
 * (runAgent) with sessionId = the thread id, so the model's own memory (tool
 * calls included) stays in system_agent_messages; AssistantThread /
 * AssistantMessage hold what the screen shows.
 *
 * A run is detached from the request that started it: its events go to a
 * short-lived Redis list, and every stream (the first one, a reconnect, a
 * reload) tails that list. Closing the tab therefore never stops an answer;
 * only the cancel route does (a Redis flag the run polls, which aborts the
 * model call in flight).
 */
import crypto from "crypto";
import { prisma, getRedis, type Viewer } from "@chatcenter/shared";
import { runAgent, type AgentRuntimeEvent } from "./agent-runtime.service";
import { generateResponse, getMicroModel } from "./ai.service";
import { withoutWideDashes } from "../lib/wide-dash";
import { whenText, PLAN_ACTIONS, channelNamesList } from "./system-tools.service";
import { questionLanguage } from "../lib/reader-locale";
import { planSummaryFor, stepSummaryFor } from "../lib/plan-summary";
import { readableApproval } from "./assistant-approval-read.service";
import { publicBlock, publicBlocks, type StoredActionBlock, type ActionBlock } from "./command-center/action-registry";
import { settleConnectBlocks } from "./command-center/connect-sweep";

// ─── Scope ──────────────────────────────────────────────────

export type ScopeRange = "this_week" | "last_7" | "last_30" | { custom: { from: string; to: string } };
export interface ThreadScope { range: ScopeRange; channels: "all" | string[] }

export const DEFAULT_SCOPE: ThreadScope = { range: "last_7", channels: "all" };
const RANGES = new Set(["this_week", "last_7", "last_30"]);
const CHANNELS = new Set(["WHATSAPP", "INSTAGRAM", "MESSENGER", "EMAIL", "GMAIL", "OUTLOOK", "SLACK", "VOICE", "WEBCHAT", "SHOPIFY_LIVE_CHAT", "SMS", "TELEGRAM"]);
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** A valid scope, the default for `undefined`, or null when invalid (400 INVALID_SCOPE). */
export function normalizeScope(raw: unknown): ThreadScope | null {
  if (raw === undefined || raw === null) return { ...DEFAULT_SCOPE };
  if (typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, any>;
  let range: ScopeRange;
  if (r.range === undefined) range = DEFAULT_SCOPE.range;
  else if (typeof r.range === "string" && RANGES.has(r.range)) range = r.range as ScopeRange;
  else if (r.range && typeof r.range === "object" && r.range.custom && DAY.test(String(r.range.custom.from)) && DAY.test(String(r.range.custom.to))
    && !isNaN(Date.parse(r.range.custom.from)) && !isNaN(Date.parse(r.range.custom.to)) && r.range.custom.from <= r.range.custom.to) {
    range = { custom: { from: r.range.custom.from, to: r.range.custom.to } };
  } else return null;
  let channels: ThreadScope["channels"];
  if (r.channels === undefined || r.channels === "all") channels = "all";
  else if (Array.isArray(r.channels) && r.channels.length > 0 && r.channels.every((c: unknown) => typeof c === "string" && CHANNELS.has(c))) {
    channels = Array.from(new Set(r.channels as string[]));
  } else return null;
  return { range, channels };
}

/** The scope's dates, absolute (UTC days). */
export function scopeDates(scope: ThreadScope, now = new Date()): { from: string; to: string } {
  const day = (d: Date) => d.toISOString().slice(0, 10);
  const to = day(now);
  if (typeof scope.range === "object") return { from: scope.range.custom.from, to: scope.range.custom.to };
  if (scope.range === "this_week") {
    // The week starts on Sunday (the product's markets).
    const d = new Date(now); d.setUTCDate(d.getUTCDate() - d.getUTCDay());
    return { from: day(d), to };
  }
  const n = scope.range === "last_30" ? 30 : 7;
  const d = new Date(now); d.setUTCDate(d.getUTCDate() - (n - 1));
  return { from: day(d), to };
}

/** The system line that tells the model what this thread is about. */
export function scopeLine(scope: ThreadScope, now = new Date(), locale: "he" | "en" = "en"): string {
  const { from, to } = scopeDates(scope, now);
  const ch = scope.channels === "all" ? "all channels" : `only these channels: ${scope.channels.join(", ")}`;
  const say = (d: string) => whenText(new Date(`${d}T00:00:00.000Z`), locale, "UTC", false);
  return [
    `Scope of this conversation: ${from} to ${to} (inclusive), ${ch}. When you mention the period, say it as "${say(from)} - ${say(to)}" (never the ISO dates).`,
    `Use the period for questions about activity over time (new conversations, messages, what was closed, trends): sinceISO=${from}T00:00:00.000Z.`,
    `Never apply the period to the current state: "how many are open", "what is waiting for us" are about now, whenever the conversation started; omit sinceISO for them, and use now: true (with the status) in system_query_conversations, also for a split of them ("how many of them are on WhatsApp").`,
    scope.channels === "all" ? "" : "Apply the channel filter to every count and search.",
    "If the user asks about another period or channel explicitly, answer that and say which one you used.",
  ].filter(Boolean).join(" ");
}

// ─── Threads ────────────────────────────────────────────────

export interface Owner { tenantId: string; userId: string }

/** What a thread is about, beyond its period: one approval request (design 03). Kept inside the scope column. */
export interface ThreadContext { approvalId: string }
export const contextOf = (scope: unknown): ThreadContext | null => {
  const c = (scope as any)?.context;
  return c && typeof c.approvalId === "string" && c.approvalId ? { approvalId: c.approvalId } : null;
};

const threadOut = (t: any) => ({
  id: t.id, title: t.title ?? null, scope: normalizeScope(t.scope) ?? DEFAULT_SCOPE,
  context: contextOf(t.scope),
  // The scope as the dates the assistant uses today, for the chip ("1 Oct to 7 Oct").
  scopeDates: scopeDates(normalizeScope(t.scope) ?? DEFAULT_SCOPE),
  createdAt: t.createdAt, updatedAt: t.updatedAt,
  lastMessageAt: t.lastMessageAt ?? null, archivedAt: t.archivedAt ?? null,
});

/** The owner's thread, or null (another user's thread is exactly as missing). */
export async function ownThread(o: Owner, id: string) {
  if (!id || typeof id !== "string") return null;
  return prisma.assistantThread.findFirst({ where: { id, tenantId: o.tenantId, userId: o.userId } });
}

export async function createThread(o: Owner, scope: ThreadScope, context: ThreadContext | null = null, title: string | null = null) {
  const t = await prisma.assistantThread.create({
    data: { tenantId: o.tenantId, userId: o.userId, scope: { ...scope, ...(context ? { context } : {}) } as any, ...(title ? { title, titleSource: "auto" } : {}) },
  });
  return threadOut(t);
}

export async function listThreads(o: Owner, opts: { limit?: number; cursor?: string; archived?: boolean }) {
  const limit = Math.min(50, Math.max(1, Number(opts.limit) || 20));
  const base: any = { tenantId: o.tenantId, userId: o.userId, archivedAt: opts.archived ? { not: null } : null };
  let where = base;
  if (opts.cursor) {
    const c = await prisma.assistantThread.findFirst({ where: { id: opts.cursor, tenantId: o.tenantId, userId: o.userId }, select: { id: true, updatedAt: true } });
    if (c) where = { AND: [base, { OR: [{ updatedAt: { lt: c.updatedAt } }, { updatedAt: c.updatedAt, id: { lt: c.id } }] }] };
  }
  const rows = await prisma.assistantThread.findMany({
    where, orderBy: [{ updatedAt: "desc" }, { id: "desc" }], take: limit + 1,
    select: { id: true, title: true, updatedAt: true, lastMessageAt: true, scope: true },
  });
  // What each thread is about rides along (an "About: <request>" line), not its raw scope.
  const page = rows.slice(0, limit).map(({ scope, ...t }) => ({ ...t, context: contextOf(scope) }));
  return { data: page, nextCursor: rows.length > limit ? page[page.length - 1]!.id : null };
}

export async function patchThread(o: Owner, id: string, patch: { title?: string; scope?: ThreadScope; archived?: boolean }) {
  const t = await ownThread(o, id);
  if (!t) return null;
  const data: any = {};
  if (patch.title !== undefined) { data.title = withoutWideDashes(patch.title); data.titleSource = "user"; }
  // A new period keeps what the thread is about.
  if (patch.scope !== undefined) { const ctx = contextOf(t.scope); data.scope = { ...patch.scope, ...(ctx ? { context: ctx } : {}) }; }
  if (patch.archived !== undefined) data.archivedAt = patch.archived ? (t.archivedAt ?? new Date()) : null;
  return threadOut(await prisma.assistantThread.update({ where: { id: t.id }, data }));
}

export async function deleteThread(o: Owner, id: string): Promise<boolean> {
  const t = await ownThread(o, id);
  if (!t) return false;
  const active = await activeRunOf(t.id);
  if (active) await requestCancel(active.runId);
  await (prisma as any).systemAgentMessage.deleteMany({ where: { tenantId: o.tenantId, userId: o.userId, sessionId: t.id } });
  await prisma.assistantThread.delete({ where: { id: t.id } });
  return true;
}

// ─── The run store (Redis) ──────────────────────────────────

const RUN_TTL_LIVE = 60 * 60; // a running answer never outlives an hour
export const RUN_TTL_DONE = 15 * 60; // resumable for 15 minutes after it ended
const kEvents = (runId: string) => `assistant:run:${runId}:events`;
const kMeta = (runId: string) => `assistant:run:${runId}:meta`;
const kCancel = (runId: string) => `assistant:run:${runId}:cancel`;
const kActive = (threadId: string) => `assistant:thread:${threadId}:active`;

export interface StoredEvent { seq: number; event: string; data: unknown }

async function appendEvent(runId: string, event: string, data: unknown): Promise<number> {
  const r = getRedis();
  // The list length after the push IS the event's sequence number (atomic).
  const len = await r.rpush(kEvents(runId), JSON.stringify({ event, data }));
  return len;
}

export async function readEvents(runId: string, after: number): Promise<StoredEvent[]> {
  const raw = await getRedis().lrange(kEvents(runId), after, -1);
  return raw.map((s, i) => ({ seq: after + i + 1, ...(JSON.parse(s) as { event: string; data: unknown }) }));
}

export async function runMeta(runId: string): Promise<Record<string, string> | null> {
  const m = await getRedis().hgetall(kMeta(runId));
  return m && Object.keys(m).length ? m : null;
}

export async function activeRunOf(threadId: string): Promise<{ runId: string; messageId: string; lastEventId: string } | null> {
  const r = getRedis();
  const runId = await r.get(kActive(threadId));
  if (!runId) return null;
  const meta = await runMeta(runId);
  if (!meta) return null;
  const len = await r.llen(kEvents(runId));
  return { runId, messageId: meta.messageId!, lastEventId: `${runId}:${len}` };
}

/**
 * A run for an action that goes on after its confirm (learn_from_replies): it
 * lives in the same run store as an answer, so GET /threads/:id/runs/:runId/events
 * streams it. It never claims the thread (the chat stays usable).
 */
export async function openActionRun(a: { runId: string; owner: Owner; threadId: string; messageId: string }): Promise<void> {
  const r = getRedis();
  await r.hset(kMeta(a.runId), { threadId: a.threadId, messageId: a.messageId, userId: a.owner.userId, tenantId: a.owner.tenantId, status: "running", kind: "action" });
  await r.expire(kMeta(a.runId), RUN_TTL_LIVE);
  await appendEvent(a.runId, "run.start", { runId: a.runId, messageId: a.messageId });
  await r.expire(kEvents(a.runId), RUN_TTL_LIVE);
}

/** The action's end on its run: an "action" event with the block, then the run closes. */
export async function emitActionRunEvent(runId: string, messageId: string, block: ActionBlock): Promise<void> {
  const r = getRedis();
  if (!(await runMeta(runId))) return; // expired: the block is saved anyway
  await appendEvent(runId, "action", { block });
  await appendEvent(runId, "message.done", { messageId, status: "done" });
  await r.hset(kMeta(runId), "status", "done").catch(() => undefined);
  await Promise.all([r.expire(kEvents(runId), RUN_TTL_DONE), r.expire(kMeta(runId), RUN_TTL_DONE)]).catch(() => undefined);
}

export async function requestCancel(runId: string): Promise<void> {
  await getRedis().set(kCancel(runId), "1", "EX", RUN_TTL_LIVE);
}

// ─── Suggestions ride the answer (no extra model call) ──────

export const SUGGESTIONS_MARKER = "[[suggestions]]";

/**
 * Splits the streamed answer from its trailing suggestions block. Text is
 * released as soon as it cannot be the start of the marker, so the answer
 * still streams token by token; nothing after the marker is ever shown.
 */
export class SuggestionsSplitter {
  private buf = "";
  private tail: string | null = null;
  push(delta: string): string {
    if (this.tail !== null) { this.tail += delta; return ""; }
    this.buf += delta;
    const at = this.buf.indexOf(SUGGESTIONS_MARKER);
    if (at >= 0) {
      const out = this.buf.slice(0, at);
      this.tail = this.buf.slice(at + SUGGESTIONS_MARKER.length);
      this.buf = "";
      return out;
    }
    let keep = 0;
    for (let n = Math.min(SUGGESTIONS_MARKER.length - 1, this.buf.length); n > 0; n--) {
      if (SUGGESTIONS_MARKER.startsWith(this.buf.slice(-n))) { keep = n; break; }
    }
    const out = this.buf.slice(0, this.buf.length - keep);
    this.buf = this.buf.slice(this.buf.length - keep);
    return out;
  }
  /**
   * The held-back text (a false alarm) and the suggestions, when the answer
   * ends. With `allowed`, a suggestion survives only when it names a tool of
   * this answer that can answer it ({ text, tool }), and not one that needs a
   * selection the screen does not have: the buttons offered "List the 17
   * open conversations" when no tool could list (2026-10-08).
   */
  end(allowed?: { tools: Set<string>; noSelection?: boolean; noPlan?: boolean }): { rest: string; suggestions: string[] } {
    const rest = this.buf;
    this.buf = "";
    if (this.tail === null) return { rest, suggestions: [] };
    const m = this.tail.match(/\[[\s\S]*\]/);
    let items: unknown = [];
    try { items = m ? JSON.parse(m[0]) : []; } catch { items = []; }
    const suggestions = (Array.isArray(items) ? items : [])
      .map((x: any): string | null => {
        if (!allowed) return typeof x === "string" ? x : typeof x?.text === "string" ? x.text : null;
        const tool = typeof x?.tool === "string" ? x.tool : "";
        if (typeof x?.text !== "string" || !allowed.tools.has(tool)) return null;
        if (allowed.noSelection && NEEDS_SELECTION.has(tool)) return null;
        // An action is proposed only when it can run: "transfer it to a
        // colleague" was offered with no assign action (2026-10-08).
        if (tool === "propose_plan" && !(PLAN_ACTIONS as readonly string[]).includes(String(x?.action ?? ""))) return null;
        // A thread about an approval request never offers to propose it again:
        // it offered "propose a plan to assign it to me" beside the pending one.
        if (tool === "propose_plan" && allowed.noPlan) return null;
        return x.text;
      })
      .filter((x): x is string => typeof x === "string" && !!x.trim())
      .map((x) => withoutWideDashes(x.trim()).slice(0, 160))
      .slice(0, 3);
    return { rest, suggestions };
  }
}

const LANG_NAME = { he: "Hebrew", en: "English" } as const;

/** Tools that act on the conversation selected on screen: a Home thread has none. */
const NEEDS_SELECTION = new Set(["system_summarize_conversation"]);

/** A citation marker and the space before it: `[^s1]`, or the model's own `[^free text]`. */
const CITATION = /[ \t]*\[\^([^\]\n]*)\]/g;
const isCitationOf = (ids: Set<string>, id: string) => /^[a-z]\d+$/.test(id) && ids.has(id);

/**
 * `[^s3]` stays only when s3 is a source of this answer; anything else in
 * `[^...]` goes, with the space before it (the model cited a metric by its
 * words: "[^שיחות פתוחות...]" showed on screen, 2026-10-08).
 */
export function withValidCitations(text: string, ids: Set<string>): string {
  return text.replace(CITATION, (m, id) => (isCitationOf(ids, id) ? m : ""));
}

/**
 * The same rule while the answer streams: text that may be a marker (a "[",
 * a "[^..." not closed yet, or the space before them) is held until it is
 * known, so a dropped marker never flashes on screen. `ids` is read live: a
 * source arrives before the text that cites it.
 */
export class CitationFilter {
  private buf = "";
  constructor(private ids: () => Set<string>) {}
  push(delta: string): string {
    this.buf += delta;
    const ids = this.ids();
    let out = "";
    let m: RegExpExecArray | null;
    const re = new RegExp(CITATION.source);
    while ((m = re.exec(this.buf))) {
      out += this.buf.slice(0, m.index) + (isCitationOf(ids, m[1]!) ? m[0] : "");
      this.buf = this.buf.slice(m.index + m[0].length);
    }
    // Hold a possible start ("[", "[^שיחות" with no "]" yet, at most 120
    // characters) and any trailing space that may precede one.
    const open = this.buf.search(/[ \t]*\[(\^[^\]\n]{0,120})?$/);
    const cut = open >= 0 ? open : this.buf.search(/[ \t]+$/);
    if (cut < 0) { out += this.buf; this.buf = ""; }
    else { out += this.buf.slice(0, cut); this.buf = this.buf.slice(cut); }
    return out;
  }
  /** The held-back text, when the answer ends. */
  end(): string {
    const rest = this.buf;
    this.buf = "";
    return rest;
  }
}

export function threadSystemLines(scope: ThreadScope, locale: "he" | "en", now = new Date()): string[] {
  return [
    scopeLine(scope, now, locale),
    "Numbers come from the query tools and are shown as cards with your answer (a tool's `cards` says which): refer to them without describing where they appear on the screen, and never say you lack a breakdown a card shows. Write money exactly as a tool's text gives it (\"₪10,539.69\"), never a number with a currency code. Cite the source id a tool returns right after the claim it supports, as [^s1]. Never state a number no tool returned.",
    "Offer only what your tools can do. Never offer an export, a CSV or other file, a sync, or an action you have no tool for; when something is not available, say so and stop.",
    "Never describe the screen, a card or a button (no \"the card shows\", \"in the list below\", \"click show all\"): say what the data means. The one exception is an action card a propose_ tool offered: point at its button by the name the tool returns.",
    "When you offered an action card, never answer that you cannot do it or are unable to: the card is how it is done. Never say a screen opened or something changed before the user pressed the card's button.",
    "No screen is attached to this conversation: you see nothing of what the user has open. Never mention their screen, a selected conversation or \"context\" as a reason; find what they mean with your tools, and if no tool can answer, say which information you cannot reach, and stop.",
    `Name a channel as it is called in ${LANG_NAME[locale]}, in the answer AND in every follow-up question, never by its code or another language's name: ${channelNamesList(locale)}.`,
    `Follow-up questions go ONLY in the ${SUGGESTIONS_MARKER} line (they appear as buttons). Never list them, or any \"want me to...\" menu of next steps, in the answer text.`,
    `Answer format for this screen: markdown limited to bold, italics, bullet and numbered lists, inline code and links (http(s) or in-app paths starting with /). No tables, images or HTML. After the answer, on its own last line, write ${SUGGESTIONS_MARKER} followed by a JSON array of 2 or 3 follow-ups the user may ask next, each {"text": a short question written in ${LANG_NAME[locale]}, "tool": the name of the ONE tool of yours that would answer it}, e.g. [{"text": "...", "tool": "system_list_conversations"}]. An action goes through propose_plan and also names it: {"text": ..., "tool": "propose_plan", "action": one of ${PLAN_ACTIONS.join(", ")}}; nothing else can be proposed. Suggest only what one of your tools can do; a follow-up without such a tool is not shown. Write nothing after that array.`,
  ];
}

// ─── A proposed plan, as a block ────────────────────────────

/**
 * A plan this answer proposed (2026-10-09, G5): the text only said a request
 * waits, so the screen could not show the request or what became of it.
 * Saved in `blocks`, streamed as the `proposal` event:
 *   { type: "proposal", approvalRequestId, summary, steps: [{ summary, target }], state }
 * summary and steps[].summary: lib/plan-summary, for the thread's owner.
 * target: the step's stored target (ids only), null when it names none.
 * state: saved "pending"; on every thread read it is the approval's own, since
 * the decision and the expiry happen outside ai and never call back here.
 */
export type ProposalState = "pending" | "approved" | "rejected" | "expired" | "executed";
export interface ProposalTarget { conversationId?: string; customerId?: string; assigneeId?: string; questionId?: string }
export interface ProposalBlock {
  type: "proposal";
  approvalRequestId: string;
  summary: string;
  steps: Array<{ summary: string; target: ProposalTarget | null }>;
  state: ProposalState;
}

const TARGET_KEYS = ["conversationId", "customerId", "assigneeId", "questionId"] as const;
function stepTarget(step: unknown): ProposalTarget | null {
  const t = (step as any)?.target;
  const out: ProposalTarget = {};
  for (const k of TARGET_KEYS) if (typeof t?.[k] === "string" && t[k]) out[k] = t[k];
  return Object.keys(out).length ? out : null;
}

export function proposalBlock(approvalRequestId: string, steps: unknown, fallbackSummary: string, ownerId: string): ProposalBlock {
  const list = Array.isArray(steps) ? steps : [];
  return {
    type: "proposal",
    approvalRequestId,
    summary: planSummaryFor(list, ownerId) ?? fallbackSummary,
    steps: list.map((st) => ({ summary: stepSummaryFor(st ?? {}, ownerId), target: stepTarget(st) })),
    state: "pending",
  };
}

/** The block's state from the approval row; null keeps the saved one. */
export function proposalStateOf(a: { status?: unknown; executionState?: unknown; expiresAt?: unknown }, now = new Date()): ProposalState | null {
  switch (a.status) {
    // Past its expiry it is no longer actionable, as Home and the Approvals list count it (the sweeper runs on its own schedule).
    case "PENDING": return a.expiresAt && new Date(a.expiresAt as any).getTime() <= now.getTime() ? "expired" : "pending";
    // Approved is a decision; executed is the action having happened.
    case "APPROVED": return a.executionState === "SUCCEEDED" ? "executed" : "approved";
    case "REJECTED": return "rejected";
    case "EXPIRED": return "expired";
    default: return null; // CANCELLED: nothing writes it today
  }
}

/** Each proposal's current state, by approval id, read as the Approvals screen lets this viewer read it. */
async function proposalStates(o: Owner, viewer: Viewer | undefined, rows: any[]): Promise<Map<string, ProposalState>> {
  const ids = new Set<string>();
  for (const m of rows) for (const b of (Array.isArray(m.blocks) ? m.blocks : [])) if (b?.type === "proposal" && typeof b.approvalRequestId === "string") ids.add(b.approvalRequestId);
  const out = new Map<string, ProposalState>();
  if (!ids.size || !viewer) return out;
  await Promise.all([...ids].map(async (id) => {
    const r = await readableApproval({ tenantId: o.tenantId, viewer }, id).catch(() => null);
    const st = r ? proposalStateOf(r.approval as any) : null;
    if (st) out.set(id, st);
  }));
  return out;
}

const withProposalStates = (blocks: unknown, states: Map<string, ProposalState>) =>
  (Array.isArray(blocks) ? blocks : []).map((b: any) => (b?.type === "proposal" && states.has(b.approvalRequestId) ? { ...b, state: states.get(b.approvalRequestId) } : b));

// ─── Running an answer ──────────────────────────────────────

export interface StartRunInput {
  owner: Owner;
  thread: { id: string; scope: unknown; title: string | null; titleSource: string | null };
  text: string;
  locale: "he" | "en";
  operator: { userName?: string; userEmail?: string; userRole?: string; tenantName?: string; viewer?: Viewer; canReadCommerce?: boolean; canReadContacts?: boolean; canReadKnowledge?: boolean; actionKinds?: string[] };
  authToken?: string;
}

export const RUN_TOKEN_BUDGET = () => Math.max(2000, Number(process.env.ASSISTANT_RUN_TOKEN_BUDGET) || 60_000);
const CANCEL_POLL_MS = 400;

/**
 * Claim the thread (one answer at a time), write the two messages and start
 * the run in the background. Null when an answer is already running.
 */
export async function startRun(input: StartRunInput): Promise<{ runId: string; userMessageId: string; messageId: string } | null> {
  const r = getRedis();
  const runId = `run_${crypto.randomBytes(12).toString("hex")}`;
  const claimed = await r.set(kActive(input.thread.id), runId, "EX", RUN_TTL_LIVE, "NX");
  if (claimed !== "OK") return null;
  try {
    const scope = normalizeScope(input.thread.scope) ?? { ...DEFAULT_SCOPE };
    const now = new Date();
    const user = await prisma.assistantMessage.create({
      data: { threadId: input.thread.id, tenantId: input.owner.tenantId, role: "user", text: input.text, status: "done", createdAt: now },
    });
    const msg = await prisma.assistantMessage.create({
      data: { threadId: input.thread.id, tenantId: input.owner.tenantId, role: "assistant", text: "", status: "streaming", scope: scope as any, runId, createdAt: new Date(now.getTime() + 1) },
    });
    await prisma.assistantThread.update({ where: { id: input.thread.id }, data: { lastMessageAt: now } });
    await r.hset(kMeta(runId), { threadId: input.thread.id, messageId: msg.id, userId: input.owner.userId, tenantId: input.owner.tenantId, status: "running" });
    await r.expire(kMeta(runId), RUN_TTL_LIVE);
    // The turn's language, for the answer's own chrome (step status, "N in all").
    await appendEvent(runId, "run.start", { runId, userMessageId: user.id, messageId: msg.id, lang: input.locale });
    await r.expire(kEvents(runId), RUN_TTL_LIVE);
    void executeRun(input, { runId, messageId: msg.id, scope }).catch((err) => console.error("[assistant-threads] run crashed:", err?.message));
    return { runId, userMessageId: user.id, messageId: msg.id };
  } catch (err) {
    await r.del(kActive(input.thread.id));
    throw err;
  }
}

interface Step { id: string; text: string; status: "running" | "done" | "failed" | "waiting_approval"; durationMs?: number; approvalRequestId?: string; startedAt: number }

async function executeRun(input: StartRunInput, run: { runId: string; messageId: string; scope: ThreadScope }) {
  const r = getRedis();
  const ac = new AbortController();
  const poll = setInterval(() => {
    r.get(kCancel(run.runId)).then((v) => { if (v) ac.abort(); }).catch(() => undefined);
  }, CANCEL_POLL_MS);

  const splitter = new SuggestionsSplitter();
  let toolNames = new Set<string>();
  const steps = new Map<string, Step>();
  const blocks: unknown[] = [];
  const sources: Array<{ id: string }> = [];
  const cites = new CitationFilter(() => new Set(sources.map((x) => x.id)));
  let pendingApproval: string | null = null;
  // What this answer proposed (server-written summaries): after a proposal the
  // model's prose is not shown, it claimed the action was done (2026-10-08).
  const proposed: string[] = [];
  let text = "";
  let status: "done" | "cancelled" | "failed" = "done";
  let usage: any = null;

  const emit = (event: string, data: unknown) => appendEvent(run.runId, event, data);
  const emitText = async (t: string) => { if (t) { text += t; await emit("text.delta", { text: t }); } };

  try {
    await runAgent({
      operator: { tenantId: input.owner.tenantId, userId: input.owner.userId, ...input.operator, locale: input.locale },
      client: null,
      message: input.text,
      sessionId: input.thread.id,
      ephemeral: false,
      aiAgentId: null,
      authToken: input.authToken,
      signal: ac.signal,
      tokenBudget: RUN_TOKEN_BUDGET(),
      extraSystem: [
        ...threadSystemLines(run.scope, input.locale),
        ...(contextOf(input.thread.scope) ? ["This conversation is about one approval request. Read it with system_read_approval (it knows which) before answering. You can explain it; you cannot approve or reject it: that is done on the Approvals screen."] : []),
      ],
      defaultPeriod: scopeDates(run.scope),
      onTools: (names) => { toolNames = new Set(names); },
      contextApprovalId: contextOf(input.thread.scope)?.approvalId,
      surface: "home",
    }, async (ev: AgentRuntimeEvent) => {
      switch (ev.type) {
        case "token": {
          const out = cites.push(splitter.push(ev.text));
          if (!proposed.length) await emitText(out);
          break;
        }
        case "tool_start":
          steps.set(ev.toolCallId, { id: ev.toolCallId, text: ev.label, status: "running", startedAt: Date.now() });
          await emit("step.start", { stepId: ev.toolCallId, text: ev.label });
          break;
        case "plan_proposed": {
          proposed.push(ev.summary);
          pendingApproval = ev.approvalRequestId;
          // The plan as data too; the text below stays for clients that only read text.
          const b = proposalBlock(ev.approvalRequestId, ev.steps, ev.summary, input.owner.userId);
          blocks.push(b);
          await emit("proposal", { block: b });
          break;
        }
        case "awaiting_approval":
          pendingApproval = ev.approvalRequestId;
          break;
        case "action_proposed": {
          // A live action (item 6): saved with what it runs on, shown without it.
          const b = ev.block as StoredActionBlock;
          blocks.push(b);
          await emit("action", { block: publicBlock(b) });
          break;
        }
        case "tool_end": {
          const s = steps.get(ev.toolCallId) ?? { id: ev.toolCallId, text: ev.label, status: "running" as const, startedAt: Date.now() };
          s.durationMs = Date.now() - s.startedAt;
          s.status = pendingApproval ? "waiting_approval" : ev.ok ? "done" : "failed";
          if (pendingApproval) s.approvalRequestId = pendingApproval;
          pendingApproval = null;
          steps.set(ev.toolCallId, s);
          await emit("step.done", { stepId: s.id, status: s.status, durationMs: s.durationMs, ...(s.approvalRequestId ? { approvalRequestId: s.approvalRequestId } : {}) });
          break;
        }
        case "round_end":
          // A round that called tools may have streamed a preamble: it is part of the answer.
          break;
        case "artifacts":
          // Computed by the query tool, shown exactly as computed.
          for (const b of ev.blocks) { blocks.push(b); await emit("block", { block: b }); }
          if (ev.source) sources.push(ev.source as { id: string });
          break;
        case "cancelled": status = "cancelled"; break;
        case "error":
          status = "failed";
          await emit("error", { code: ev.code ?? "AI_UNAVAILABLE", message: ev.message });
          break;
        case "done": usage = ev.usage; break;
      }
    });
  } catch (err: any) {
    status = ac.signal.aborted ? "cancelled" : "failed";
    if (status === "failed") await emit("error", { code: "AI_UNAVAILABLE", message: "the assistant is not available right now" }).catch(() => undefined);
  } finally {
    clearInterval(poll);
  }
  if (ac.signal.aborted) status = "cancelled";

  // Only follow-ups a tool of this answer can answer; a Home thread selects nothing.
  const { rest: unsplit, suggestions } = splitter.end({ tools: toolNames, noSelection: true, noPlan: !!contextOf(input.thread.scope) });
  const rest = cites.push(unsplit) + cites.end();
  if (proposed.length) {
    // Proposed, not done: the answer is the server's sentence, never the model's.
    if (status !== "cancelled") await emitText(`${text.trim() ? "\n\n" : ""}${proposalSentence(proposed, input.locale)}`);
  } else if (rest.trim() && status !== "cancelled") {
    // A held trailing space alone is not worth an event (the saved text is trimmed).
    await emitText(rest);
  } else if (rest) text += rest;
  if (suggestions.length && status === "done") await emit("suggestions", { items: suggestions });
  // A citation must point at a source of this answer; any other is dropped.
  text = withValidCitations(text, new Set(sources.map((x) => x.id)));
  if (sources.length) await emit("sources", { items: sources });

  // Defensive: a tool always reports before the run ends, so only a crash
  // mid-tool leaves a step running; saved, it did not finish.
  const stepList = [...steps.values()].map(({ startedAt: _s, ...s }) => (s.status === "running" ? { ...s, status: "failed" as const } : s));
  await prisma.assistantMessage.update({
    where: { id: run.messageId },
    data: { text: text.trim(), status, steps: stepList as any, suggestions: (status === "done" ? suggestions : []) as any, blocks: blocks as any, sources: sources as any, usage: usage ?? undefined },
  }).catch((err) => console.error("[assistant-threads] save failed:", err?.message));

  // The first answer names the thread, unless the user named it.
  if (status === "done" && !input.thread.title && input.thread.titleSource !== "user") {
    // A turn that only proposed is named by its request, never by a "done" verb.
    const title = proposed.length
      ? proposalTitle(proposed, input.locale)
      : await autoTitle(input.owner.tenantId, input.text, text, input.locale).catch(() => null);
    if (title) {
      const written = await prisma.assistantThread.updateMany({
        where: { id: input.thread.id, titleSource: null },
        data: { title, titleSource: "auto" },
      }).catch(() => ({ count: 0 }));
      if (written.count) await emit("thread.title", { title });
    }
  }
  await prisma.assistantThread.update({ where: { id: input.thread.id }, data: { lastMessageAt: new Date() } }).catch(() => undefined);

  await emit("message.done", { messageId: run.messageId, status, ...(usage ? { usage } : {}) });
  await r.hset(kMeta(run.runId), "status", status).catch(() => undefined);
  await Promise.all([
    r.expire(kEvents(run.runId), RUN_TTL_DONE),
    r.expire(kMeta(run.runId), RUN_TTL_DONE),
    r.del(kCancel(run.runId)),
  ]).catch(() => undefined);
  // Release the thread only if it is still ours.
  if ((await r.get(kActive(input.thread.id)).catch(() => null)) === run.runId) await r.del(kActive(input.thread.id)).catch(() => undefined);
}

/**
 * What a turn that proposed an action says: that a request is waiting, in
 * the turn's language. Built from the plan's own summaries (infinitives:
 * "לשייך אליך את השיחה של ..."), so it can never claim the action was done.
 */
export function proposalSentence(summaries: string[], locale: "he" | "en"): string {
  const lower = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);
  if (locale === "he") {
    return summaries.length === 1
      ? `הכנתי בקשה ${summaries[0]}. היא מחכה לאישור במסך האישורים.`
      : `הכנתי ${summaries.length} בקשות: ${summaries.join("; ")}. הן מחכות לאישור במסך האישורים.`;
  }
  return summaries.length === 1
    ? `I prepared a request to ${lower(summaries[0]!)}; it is waiting for approval on the Approvals screen.`
    : `I prepared ${summaries.length} requests: ${summaries.join("; ")}. They are waiting for approval on the Approvals screen.`;
}

/**
 * A thread about one approval request is named by the request, on the server
 * and with no model call: the model named one "אישור לשייכות שיחה פתוחה".
 */
export function approvalThreadTitle(summary: string, locale: "he" | "en"): string {
  return `${locale === "he" ? "על הבקשה" : "About the request"}: ${withoutWideDashes(summary ?? "").replace(/\s*\([^)]*\)\s*$/, "")}`.slice(0, 80);
}

/** The thread's title when its first answer only proposed: the request, as a request. */
export function proposalTitle(summaries: string[], locale: "he" | "en"): string {
  return `${locale === "he" ? "בקשה" : "Request"}: ${summaries[0]!.replace(/\s*\([^)]*\)\s*$/, "")}`.slice(0, 80);
}

/** One small model call (logged and charged like every call), in the interface language. */
export async function autoTitle(tenantId: string, question: string, answer: string, locale: "he" | "en"): Promise<string | null> {
  const res = await generateResponse({
    tenantId,
    model: getMicroModel(),
    reasoningEffort: "minimal",
    maxTokens: 40,
    metadata: { type: "assistant_thread_title" },
    messages: [
      { role: "system", content: `Write a short title (2 to 6 words) for this conversation, in ${LANG_NAME[locale]}, taken from the user's question where you can. Plain text only: no quotes, no markdown, no final punctuation.${locale === "he" ? " Plain modern Hebrew as people type it, without niqqud (vowel marks)." : ""}` },
      { role: "user", content: `Question: ${question.slice(0, 500)}\n\nAnswer: ${answer.slice(0, 800)}` },
    ],
  });
  return usableTitle(String(res.content ?? ""), question, locale);
}

// Niqqud and cantillation marks; the maqaf (U+05BE, a Hebrew hyphen) is kept as "-".
const NIQQUD = /[\u0591-\u05BD\u05BF-\u05C7]/g;
const HAS_NIQQUD = /[\u0591-\u05BD\u05BF-\u05C7]/;
const GREETING = /^(היי|הי|שלום|hi|hey|hello)[\s,!.]+/i;
const wordsOf = (t: string) => t.toLowerCase().match(/[a-z0-9\u05D0-\u05EA]{2,}/g) ?? [];
/** A word with a one-letter Hebrew prefix also counts without it ("מהשיחות" is "השיחות"). */
const formsOf = (w: string) => (/^[\u05D5\u05D1\u05DC\u05D4\u05DE\u05E9\u05DB]/.test(w) && w.length > 3 ? [w, w.slice(1)] : [w]);

/**
 * The thread's title as the model wrote it, cleaned; or the question's own
 * first words when the model's is not usable: empty, not in the turn's
 * language, or written with niqqud and mostly not from the question (the
 * small title model then invents words: "מָהָם שִׁיחות עִכשִיוֹת" for "היי, כמה
 * שיחות יש לנו ?", 2026-10-08). A paraphrase without niqqud is kept: good
 * titles often use other words than the question.
 */
export function usableTitle(raw: string, question: string, locale: "he" | "en"): string | null {
  const line = raw.split("\n")[0] ?? "";
  const vowelled = HAS_NIQQUD.test(line);
  const t = withoutWideDashes(line.replace(/\u05BE/g, "-").replace(NIQQUD, "").replace(/^["'\s*#]+|["'\s*.]+$/g, "").trim()).slice(0, 120);
  const asked = new Set(wordsOf(question.replace(NIQQUD, "")).flatMap(formsOf));
  const words = wordsOf(t);
  const fromQuestion = words.filter((w) => formsOf(w).some((f) => asked.has(f))).length;
  const usable = !!t && (locale !== "he" || /[\u05D0-\u05EA]/.test(t)) && (!vowelled || fromQuestion * 2 >= words.length);
  return usable ? t : titleFromQuestion(question);
}

/** The question's first words, as a title: no greeting, no final punctuation, at most 6 words. */
export function titleFromQuestion(question: string): string | null {
  const t = withoutWideDashes(question.replace(NIQQUD, "").replace(/\s+/g, " ").trim().replace(GREETING, "").replace(/[\s?!.,:;]+$/g, ""));
  const words = t.split(" ").filter(Boolean).slice(0, 6).join(" ").slice(0, 60).trim();
  return words || null;
}

/** The screen's view of a thread: messages, and the answer still being written. */
export async function threadView(o: Owner, id: string, viewer?: Viewer) {
  const t = await ownThread(o, id);
  if (!t) return null;
  const [read, activeRun] = await Promise.all([
    prisma.assistantMessage.findMany({ where: { threadId: t.id }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] }),
    activeRunOf(t.id),
  ]);
  // A connect block whose target got connected meanwhile reads (and is saved) done.
  const rows = await settleConnectBlocks(o.tenantId, read).catch(() => read);
  const states = await proposalStates(o, viewer, rows);
  // An answer's language is its question's. Not stored: a question without a
  // clear language (a number) has no `lang`, and the client keeps the UI's,
  // which is what that turn fell back to.
  let question = "";
  const messages = rows.map((m: any) => {
    if (m.role === "user") question = m.text ?? "";
    const lang = m.role === "assistant" ? questionLanguage(question) : null;
    return {
      id: m.id, threadId: m.threadId, role: m.role, text: m.text,
      // A "streaming" row whose run is gone (the process died) did not finish.
      status: m.status === "streaming" && activeRun?.messageId !== m.id ? "failed" : m.status,
      ...(m.role === "assistant" ? { steps: m.steps ?? [], scope: m.scope, suggestions: m.suggestions ?? [], blocks: publicBlocks(withProposalStates(m.blocks, states), m.createdAt), sources: m.sources ?? [], actions: [], runId: m.runId } : {}),
      ...(lang ? { lang } : {}),
      createdAt: m.createdAt,
    };
  });
  return { thread: threadOut(t), messages, activeRun };
}
