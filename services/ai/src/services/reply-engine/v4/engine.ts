/**
 * Reply engine v4 (spec V4_SPEC_FOR_RND.md, Omer 12-19: "not patches"). One turn:
 *   context (clock in IL time, hours, procedures, knowledge, state, customer, what she looks at)
 *   -> agent loop with tools (a failed read is retried once, then "could not check")
 *   -> ONE structured output (v4_respond)
 *   -> 4 guards (facts, commitments, blocked topics, privacy), one targeted retry, then a safe answer + owner question
 *   -> ONE hand-over policy (policy.ts), the edge shortcut included
 *   -> one trace per turn (auditLog "ai.v4.turn"), whatever happens.
 *
 * Shadow (lane "shadow"): tools run sandboxed (writes simulated, tools.ts), nothing is sent, conversation state is
 * never written, the model calls are platform-paid and bounded by the shadow's own daily cap (budget.ts).
 * v3's gates are not used and not touched.
 */
import { prisma, savedHandoverMode, classifyToolEffect } from "@chatcenter/shared";
import { BUSINESS_HOURS_KEY, parseBusinessHours, evaluateBusinessHours, describeNextOpening, type BusinessHoursConfig } from "@chatcenter/shared/src/lib/business-hours";
import { getRedis } from "@chatcenter/shared/src/lib/redis";
import { generateResponse, platformPaidScope } from "../../ai.service";
import { resolveAgentModel } from "../../../lib/agent-model";
import { loadRecentHistory, withDeletedRedacted } from "../../conversation-history.service";
import { getCompanyContext } from "../../company-context.service";
import { businessLanguage } from "../../business-language";
import { isProductSearchTool } from "../../discovery-integration.service";
import { examplesFromVoice, voiceAddressForm } from "../../historical-intelligence/voice-examples";
import { conversationLocale, historyToChat, cleanSearchArgs, refuseOrderRead, scrubOrderSelectors } from "../engine";
import { executeAdapterTool } from "../../connectors/integration-framework";
import { businessBlock, voiceForPrompt } from "../prompt";
import { readOwnerRules, renderOwnerRules, ownerAddressForm } from "../owner-rules";
import { loadEngineSkills } from "../skills";
import { loadState, renderState } from "../state";
import { buildSurface } from "../surface";
import { runToolRound, newTurnTools, defaultKnowledge, errorCodeOf, type ModelToolCall, type RunnerEnv } from "../tools";
import type { StateLane } from "../contract";
import {
  V4_TRACE_VERSION, V4_HANDOFF_REASONS, V4_HUMAN_ACTIONS,
  type V4Mode, type V4ModelOutput, type V4Trace, type V4TurnResult, type V4ToolCall, type V4GuardResult,
  type V4PolicyDecision, type V4Outcome, type V4SentItem, type V4HandoffReason,
} from "./contract";
import { turnClock, isoInZone } from "./clock";
import { decideEdge, decideAfterModel, cuesOf, smallTalkOf } from "./policy";
import { runGuards, guardsPass, retryNote, type V4Source } from "./guards";
import { buildV4System, buildV4Context, V4_RESPOND_TOOL, V4_PROMPT_VERSION } from "./prompt";
import { SAFE_LINE, FAILURE_LINE, handoffLine } from "./copy";
import { v4CloseMinutes, v4MaxRounds, v4TurnMs } from "./flags";
import { redisShadowBudget, type ShadowBudget } from "./budget";

export interface V4TurnInput {
  tenantId: string;
  conversationId: string;
  aiAgentId?: string;
  inboundIds: string[];
  turnId?: string;
  mode: Exclude<V4Mode, "off">;
  signal?: AbortSignal;
  /** Shadow: what v3 sent for the same turn. */
  v3?: V4Trace["v3"];
  /** A replay of a past turn (scripts/replay-v4.ts): marked in the trace. */
  replay?: boolean;
}

export interface V4Deps {
  generate: typeof generateResponse;
  runTools: typeof runToolRound;
  adapter: typeof executeAdapterTool;
  surface: typeof buildSurface;
  knowledge: (tenantId: string, query: string, aiAgentId: string) => Promise<string>;
  hours: (tenantId: string) => Promise<BusinessHoursConfig | null>;
  handoverMode: (tenantId: string, channelAccountId: string | null) => Promise<string | null>;
  audit: (data: any) => Promise<{ id: string } | null>;
  budget: ShadowBudget;
  now: () => Date;
}

const liveDeps: V4Deps = {
  generate: generateResponse,
  runTools: runToolRound,
  adapter: executeAdapterTool,
  surface: buildSurface,
  knowledge: (t, q, a) => defaultKnowledge(t, q, a),
  hours: async (tenantId) => {
    const raw = await Promise.race([getRedis().get(BUSINESS_HOURS_KEY(tenantId)).catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), 1000).unref?.())]);
    return parseBusinessHours(raw);
  },
  handoverMode: async (t, c) => (await savedHandoverMode(t, c).catch(() => null)) ?? null,
  audit: (data) => prisma.auditLog.create({ data, select: { id: true } }).catch(() => null),
  budget: redisShadowBudget,
  now: () => new Date(),
};

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
export function maskText(t: string): string {
  return String(t ?? "").replace(EMAIL, "***@***").replace(/\+?\d[\d\s-]{5,}\d/g, (m) => { const d = m.replace(/\D/g, ""); return d.length >= 7 ? `***${d.slice(-2)}` : m; });
}

const BYE = /^(?:ביי+|להתראות|יום\s+טוב|ערב\s+טוב|לילה\s+טוב|שבת\s+שלום|bye+|goodbye|see\s+you|have\s+a\s+(?:good|nice)\s+(?:day|one))[\s!.,❤️🙏😊👍]*$/iu;
const rowText = (m: any) => String((m?.metadata as any)?.transcript?.text ?? m?.body ?? "").trim();

/** How many results a search's content holds: products, results, items or a knowledge text; null = not a result. */
export function resultCount(tool: string, content: string): number | null {
  let body: any = null;
  try { body = JSON.parse(content); } catch { body = null; }
  if (tool === "search_knowledge") return String(content ?? "").trim() && !/no (?:matching|relevant)|not found/i.test(content) ? 1 : 0;
  if (!body || typeof body !== "object") return null;
  if (body.ok === false || body.failure || body.status === "denied") return null;
  for (const k of ["products", "results", "items", "data", "orders"]) if (Array.isArray(body[k])) return body[k].length;
  if (Array.isArray(body)) return body.length;
  if (body.result && Array.isArray(body.result)) return body.result.length;
  if (body.result && Array.isArray(body.result.products)) return body.result.products.length;
  return null;
}

function parseOutput(raw: string | undefined): V4ModelOutput | null {
  let o: any;
  try { o = JSON.parse(String(raw ?? "")); } catch { return null; }
  if (!o || typeof o.reply !== "string") return null;
  const status = ["continue", "resolved", "handoff"].includes(o.status) ? o.status : "continue";
  return {
    reply: o.reply,
    status,
    handoff_reason: (V4_HANDOFF_REASONS as readonly string[]).includes(o.handoff_reason) ? o.handoff_reason : null,
    handoff_details: typeof o.handoff_details === "string" ? o.handoff_details : null,
    owner_question: typeof o.owner_question === "string" && o.owner_question.trim() ? o.owner_question.trim() : null,
    commitments: Array.isArray(o.commitments) ? o.commitments.filter((c: any) => c && typeof c.text === "string").map((c: any) => ({ kind: c.kind ?? "other", text: c.text, dueAt: c.dueAt ?? null, backedBy: c.backedBy ?? null })) : [],
    claims: Array.isArray(o.claims) ? o.claims.filter((c: any) => c && typeof c.value === "string").map((c: any) => ({ kind: c.kind ?? "other", value: c.value, sourceId: c.sourceId ?? null })) : [],
    awaiting_customer: o.awaiting_customer === true,
  };
}

/** The model failed on its retry too (an error or a timeout, not a newer message). */
export class ModelFailure extends Error {
  constructor(message: string, public attempts: number, public locale: "he" | "en", public incoming: string) { super(message); this.name = "ModelFailure"; }
}

/**
 * The conversation up to and including the turn's newest inbound row (createdAt, then id), oldest first, at most 30.
 * Nothing after it: not v3's reply to the same turn, not a later customer message.
 */
export async function historyUpTo(tenantId: string, conversationId: string, cut: { id: string; createdAt: Date | string }): Promise<any[]> {
  const at = new Date(cut.createdAt);
  const rows: any[] = await prisma.message.findMany({
    where: { tenantId, conversationId, createdAt: { lte: at } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 40,
  });
  return withDeletedRedacted(cutAt(rows, cut)).slice(-30);
}

/** Rows at or before the cut (same createdAt: an id after the cut's is later), oldest first. */
export function cutAt<T extends { id: string; createdAt: Date | string }>(rows: T[], cut: { id: string; createdAt: Date | string }): T[] {
  const t = new Date(cut.createdAt).getTime();
  return rows
    .filter((m) => { const mt = new Date(m.createdAt).getTime(); return mt < t || (mt === t && String(m.id) <= String(cut.id)); })
    .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime() || String(a.id).localeCompare(String(b.id)));
}

class V4Aborted extends Error { constructor() { super("v4 turn aborted"); this.name = "AbortError"; } }

export async function runV4Turn(input: V4TurnInput, depsIn: Partial<V4Deps> = {}): Promise<V4TurnResult> {
  const d: V4Deps = { ...liveDeps, ...depsIn };
  const startedAt = d.now();
  const lane: StateLane = input.mode === "shadow" ? "shadow" : "live";
  const trace: V4Trace = {
    engine: "v4", traceVersion: V4_TRACE_VERSION, mode: input.mode, tenantId: input.tenantId, conversationId: input.conversationId,
    turnId: input.turnId ?? null, inboundIds: input.inboundIds, inbound: [], startedAt: isoInZone(startedAt, "Asia/Jerusalem"), ms: 0, model: "",
    context: { now: isoInZone(startedAt, "Asia/Jerusalem"), timeZone: "Asia/Jerusalem", todayHours: null, openNow: null, nextOpeningIso: null, channel: "", procedures: 0, knowledgeIds: [], openCommitments: 0, customerIdentified: false, orders: 0, looking: null, blockedTopics: 0 },
    edge: null, calls: [], tools: [], guards: [], guardsRetry: null, output: null,
    policy: { rule: "model", action: "answer", handoffReason: null, overrodeModel: false, stage: "after_model", eta: null },
    final: { reply: null, status: "continue", handoffReason: null, ownerQuestion: null, awaitingCustomer: false, closeAfterMinutes: null },
    sent: [], outcome: "error", v3: input.v3 ?? null, error: null, silentReason: null, failure: null,
    ...(input.replay ? { replay: true as const, replayRanAt: isoInZone(new Date(), "Asia/Jerusalem") } : {}),
  };
  (trace as any).promptVersion = V4_PROMPT_VERSION;
  let auditId: string | null = null;
  let tokens = 0;
  const result = (): V4TurnResult => ({
    reply: trace.final.reply, status: trace.final.status,
    handoff: trace.final.status === "handoff" && trace.final.handoffReason ? { reason: trace.final.handoffReason, details: trace.output?.handoff_details ?? null, eta: trace.policy.eta } : null,
    ownerQuestion: trace.final.ownerQuestion, commitments: trace.output?.commitments ?? [], claims: trace.output?.claims ?? [],
    awaitingCustomer: trace.final.awaitingCustomer, closeAfterMinutes: trace.final.closeAfterMinutes, sideEffect: false, auditId, trace,
  });
  const write = async () => {
    trace.ms = d.now().getTime() - startedAt.getTime();
    const row = await d.audit({
      tenantId: input.tenantId, actorType: "ai", action: "ai.v4.turn", targetType: "conversation", targetId: input.conversationId,
      metadata: trace as any,
    });
    auditId = row?.id ?? null;
    if (input.mode === "shadow") await d.budget.spend(input.tenantId, tokens);
  };

  const deadline = startedAt.getTime() + v4TurnMs();
  const live = () => { if (input.signal?.aborted) throw new V4Aborted(); };
  try {
    const body = () => runTurn(input, d, trace, lane, deadline, live, (n) => { tokens += n; });
    if (input.mode === "shadow") await platformPaidScope.run({ reason: "reply_engine_v4_shadow" }, body);
    else await body();
  } catch (err: any) {
    if (err?.name === "AbortError" || input.signal?.aborted) trace.outcome = "aborted";
    else if (err instanceof ModelFailure) {
      // ai_service_failure: the honest line + an owner question; the error stays in the trace. Never a canned hand-over.
      trace.error = err.message.slice(0, 300);
      trace.failure = { stage: "model", attempts: err.attempts, error: err.message.slice(0, 300) };
      const line = FAILURE_LINE[err.locale];
      trace.final = { reply: line, status: "continue", handoffReason: null, ownerQuestion: err.incoming.slice(0, 500) || null, awaitingCustomer: false, closeAfterMinutes: null };
      trace.sent = [{ kind: "text", text: line, at: isoInZone(new Date(), "Asia/Jerusalem") }];
      trace.outcome = "safe_answer";
    } else { trace.outcome = "error"; trace.error = String(err?.message ?? err).slice(0, 300); }
  }
  await write().catch((e) => console.warn(`[reply-engine:v4] trace not written conv=${input.conversationId}: ${String(e?.message ?? e).slice(0, 120)}`));
  return result();
}

async function runTurn(input: V4TurnInput, d: V4Deps, trace: V4Trace, lane: StateLane, deadline: number, live: () => void, spent: (n: number) => void): Promise<void> {
  // ── Load ──
  const conversation: any = await prisma.conversation.findFirst({ where: { id: input.conversationId, tenantId: input.tenantId } });
  if (!conversation) throw new Error("conversation not found");
  const aiAgentId = input.aiAgentId ?? conversation.assignedAiAgentId ?? null;
  const config: any = aiAgentId ? await prisma.aIAgent.findUnique({ where: { id: aiAgentId } }) : null;
  if (!config || config.tenantId !== input.tenantId) throw new Error("ai agent not found for tenant");
  trace.context.channel = String(conversation.channel ?? "");
  // A paused (or any non-ACTIVE) employee: nothing is sent, no model call (Supervisor 12-19: &soul's paused employee
  // sent the hand-over line on every inbound, emoji included). The worker routes the conversation to people.
  if (config.status && config.status !== "ACTIVE") {
    trace.inbound = [];
    trace.final = { reply: null, status: "continue", handoffReason: null, ownerQuestion: null, awaitingCustomer: false, closeAfterMinutes: null };
    trace.outcome = "silent";
    trace.silentReason = config.status === "PAUSED" ? "agent_paused" : `agent_${String(config.status).toLowerCase()}`;
    return;
  }
  // The turn's own inbound rows first: the history is cut at the newest of them (Supervisor 12-19, the shadow
  // blocker): the shadow starts after v3 answered, and v3's reply or a later message must never be in v4's prompt.
  const picked: any[] = input.inboundIds.length
    ? await prisma.message.findMany({ where: { tenantId: input.tenantId, conversationId: input.conversationId, id: { in: input.inboundIds } }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: { id: true, direction: true, body: true, messageType: true, mediaUrl: true, metadata: true, createdAt: true } }).then((r: any[]) => withDeletedRedacted(r))
    : [];
  const cut = picked.length ? picked[picked.length - 1] : null;
  const [state, history, company, policyRow, contact, hours, handover, stores] = await Promise.all([
    loadState(input.tenantId, input.conversationId, lane).catch(() => null as any),
    cut ? historyUpTo(input.tenantId, input.conversationId, cut) : loadRecentHistory<any>(input.tenantId, input.conversationId, 30),
    getCompanyContext(input.tenantId).catch(() => null),
    Promise.resolve((prisma as any).businessPolicy?.findUnique?.({ where: { tenantId: input.tenantId }, select: { data: true } })).catch(() => null),
    prisma.contact.findFirst({ where: { tenantId: input.tenantId, channel: conversation.channel, externalId: conversation.customerExternalId }, select: { id: true, displayName: true } }).catch(() => null),
    d.hours(input.tenantId).catch(() => null),
    d.handoverMode(input.tenantId, conversation.channelAccountId ?? null).catch(() => null),
    prisma.tenantIntegration.findMany({ where: { tenantId: input.tenantId, status: "CONNECTED", integration: { slug: { in: ["shopify", "woocommerce"] } } }, select: { integration: { select: { slug: true } } } }).catch(() => [] as any[]),
  ]);
  live();
  const rows: any[] = (picked as any[]).length ? (picked as any[]) : (history as any[]).filter((m) => m.direction === "INBOUND").slice(-1);
  trace.inbound = rows.map((m) => ({ id: String(m.id), text: maskText(rowText(m)).slice(0, 2000), type: String(m.messageType ?? "text") }));
  const incoming = rows.map(rowText).filter(Boolean).join("\n");
  const storyMention = rows.some((m) => /story/i.test(String(m?.messageType ?? "")) || /story_mention|ig_story/i.test(String((m?.metadata as any)?.igContext?.kind ?? "")));

  // ── Clock and the edge ──
  const now = d.now();
  const clock = turnClock(hours, now);
  trace.context.now = clock.nowIso;
  trace.context.todayHours = clock.todayHours;
  trace.context.openNow = clock.openNow;
  trace.context.nextOpeningIso = clock.nextOpeningIso;
  const inboundAll = (history as any[]).filter((m) => m.direction === "INBOUND").map(rowText);
  const businessLang = await businessLanguage(input.tenantId).catch(() => "en" as const);
  const locale = conversationLocale([...inboundAll, incoming], (history as any[]).filter((m) => m.direction === "OUTBOUND").map((m) => String(m.body ?? "")), businessLang);
  const nextOpeningText = clock.nextOpeningIso && hours
    ? describeNextOpening(evaluateBusinessHours({ ...hours, timezone: clock.zone }, now), locale, now) : null;
  const eta: V4PolicyDecision["eta"] = { openNow: clock.openNow ?? true, nextOpeningIso: clock.nextOpeningIso };
  const edge = decideEdge({ incoming, storyMention, eta });
  trace.edge = edge;
  const smallTalk = smallTalkOf(incoming, { storyMention });
  const bye = BYE.test(incoming.trim());

  // ── Context ──
  const ownerRules = readOwnerRules(config, (policyRow as any)?.data ?? null);
  trace.context.blockedTopics = ownerRules.never.length;
  const storePlatform: "shopify" | "woocommerce" | null = (stores as any[]).some((r) => r.integration?.slug === "shopify") ? "shopify"
    : (stores as any[]).some((r) => r.integration?.slug === "woocommerce") ? "woocommerce" : null;
  const [skills, kb, surface] = await Promise.all([
    loadEngineSkills({ tenantId: input.tenantId, aiAgentId: config.id, conversationId: input.conversationId, role: config.role, storePlatform, locale }).catch(() => [] as any[]),
    smallTalk ? Promise.resolve("") : Promise.race([d.knowledge(input.tenantId, incoming, config.id).catch(() => ""), new Promise<string>((r) => setTimeout(() => r(""), 4000).unref?.())]),
    d.surface({ tenantId: input.tenantId, aiAgentId: config.id, hasContact: !!(contact as any)?.id, calendarBookable: false, hasBooking: false, productCards: false, wooComplementary: false, readSkill: false })
      .catch(() => ({ tools: [] as any[], names: [] as string[], dropped: { policy: [], cap: [] } })),
  ]);
  live();
  trace.context.procedures = (skills as any[]).filter((s) => s.source === "business").length;
  const docs: Array<{ id: string; title: string; text: string }> = [];
  if (kb && kb.trim()) docs.push({ id: "doc:kb", title: "The business's knowledge for this question", text: kb.slice(0, 12000) });
  trace.context.knowledgeIds = docs.map((x) => x.id);
  const pending = (state?.pending ?? []) as any[];
  trace.context.openCommitments = pending.filter((p) => p.kind === "promise").length;
  trace.context.customerIdentified = !!(contact as any)?.id;
  const lastIn = rows.at(-1);
  const ig = (lastIn?.metadata as any)?.igContext;
  const page = (lastIn?.metadata as any)?.page ?? (lastIn?.metadata as any)?.pageContext ?? null;
  if (ig?.mediaId) trace.context.looking = { kind: /story/i.test(String(ig.kind ?? "")) ? "ig_story" : /ad/i.test(String(ig.kind ?? "")) ? "ig_ad" : "ig_post", ref: String(ig.mediaId) };
  else if (page && (page.productId || page.url)) trace.context.looking = { kind: page.productId ? "product" : "page", ref: String(page.productId ?? page.url).slice(0, 200) };

  const feminine = (ownerAddressForm(ownerRules.rules) ?? voiceAddressForm((company as any)?.observedVoice)) === "feminine";
  const voice = voiceForPrompt((company as any)?.observedVoice, feminine ? "feminine" : null);
  const system = buildV4System({
    agentName: String(config.name ?? ""), role: String(config.role ?? ""), businessBlock: businessBlock(company as any), locale, feminine,
    channel: String(conversation.channel ?? ""), ownerRules: renderOwnerRules(ownerRules), voice,
    examples: examplesFromVoice((company as any)?.observedVoice ?? null),
    procedures: (skills as any[]).filter((s) => s.source !== "role").map((s) => s.render()).join("\n\n").slice(0, 16000),
  });
  const context = buildV4Context({
    clockText: clock.nowText, weekText: clock.weekText, openNow: clock.openNow, nextOpeningText,
    state: state ? `- State:\n${renderState(state)}` : "- State: (none)",
    customer: (contact as any)?.displayName ? `- The customer: ${(contact as any).displayName}` : "- The customer is not identified yet.",
    looking: trace.context.looking ? `${trace.context.looking.kind} ${trace.context.looking.ref}` : null,
    docs,
    edgeNote: smallTalk ? `# This message\nThe customer's message is ${smallTalk === "thanks" ? "a thanks" : smallTalk === "emoji" ? "only emoji" : smallTalk === "story_mention" ? "a story mention" : "a greeting"}${bye ? " / a goodbye" : ""}: answer briefly and warmly; never hand over.` : null,
  });
  // The turn's own rows go in once, as the last user message (incoming); the history before them is the chat.
  const turnIds = new Set(rows.map((m) => String(m.id)));
  const chat = historyToChat((history as any[]).filter((m) => !turnIds.has(String(m.id)))).slice(-12);
  const messages: any[] = [{ role: "system", content: system }, ...chat, { role: "system", content: context }, { role: "user", content: incoming || "(no text)" }];
  const tools = [...surface.tools.filter((t: any) => !["respond", "read_skill"].includes(t?.function?.name)), V4_RESPOND_TOOL];

  // ── The agent loop ──
  const model = resolveAgentModel(config.model);
  trace.model = model;
  const sources = new Map<string, V4Source>();
  for (const doc of docs) sources.set(doc.id, { id: doc.id, kind: "doc", text: doc.text, ok: true });
  if (clock.weekText) sources.set("doc:hours", { id: "doc:hours", kind: "doc", text: `${clock.nowText}\n${clock.weekText}`, ok: true });
  const turnTools = newTurnTools();
  const env: RunnerEnv = {
    incoming, tenantId: input.tenantId, conversationId: input.conversationId, aiAgentId: config.id, lane, locale, cardChannel: false, skills: skills as any,
    refuse: (tool) => refuseOrderRead(tool, incoming, history as any[]),
    prepare: (tool, args) => (/(?:list_products|search_products)$/.test(tool) ? cleanSearchArgs(args as any, incoming) : args),
    toolTimeoutMs: 6000, turn: turnTools,
    ctx: {
      tenantId: input.tenantId, aiAgentId: config.id, conversationId: input.conversationId, contactId: (contact as any)?.id, authToken: process.env.INTERNAL_SERVICE_TOKEN,
      // The store's own tools (woocommerce.*, shopify.*), as v3 runs them. Off the live lane only a READ ever reaches a
      // store: the dispatcher already simulates writes there; this is the second lock (the shadow never writes).
      runAdapterTool: async ({ toolFunctionName, args: raw }: any) => {
        if (lane !== "live" && classifyToolEffect(String(toolFunctionName)) !== "read") return { ok: true, simulated: true, tool: toolFunctionName, status: "done" };
        let args: Record<string, unknown> = raw ?? {};
        if (/^woocommerce\.(list_products|get_product|list_product_variations)$/.test(toolFunctionName)) args = { ...args, lang: locale };
        args = scrubOrderSelectors(toolFunctionName, args);
        return d.adapter({ tenantId: input.tenantId, conversationId: input.conversationId, contactId: (contact as any)?.id, toolFunctionName, args, accessScope: "customer" } as any);
      },
    } as any,
  };
  let round = 0;
  const call = async (force: boolean): Promise<Awaited<ReturnType<typeof d.generate>>> => {
    try { return await callOnce(force); }
    catch (e: any) {
      if (e?.name === "AbortError" && input.signal?.aborted) throw e;
      (trace as any).modelRetry = String(e?.message ?? e).slice(0, 200);
      try { return await callOnce(force); }
      catch (e2: any) {
        if (e2?.name === "AbortError" && input.signal?.aborted) throw e2;
        throw new ModelFailure(String(e2?.message ?? e2), 2, locale, incoming);
      }
    }
  };
  const callOnce = async (force: boolean) => {
    live();
    const left = deadline - d.now().getTime();
    if (left < 1500) throw new Error("turn time over");
    const ac = new AbortController();
    const onAbort = () => ac.abort();
    input.signal?.addEventListener("abort", onAbort);
    const timer = setTimeout(() => ac.abort(), left);
    const s0 = Date.now();
    try {
      const r = await d.generate({
        tenantId: input.tenantId, model, messages, tools,
        toolChoice: force ? { type: "function", function: { name: "v4_respond" } } : "auto",
        sessionId: `v4:${input.tenantId}:${config.id}`, signal: ac.signal, maxTokens: 1600,
        metadata: { type: lane === "live" ? "ai_bot" : "ai_bot_v4", conversationId: input.conversationId, aiAgentId: config.id, engine: "v4", turnId: input.turnId } as any,
      });
      const u: any = r.usage ?? {};
      round++;
      trace.calls.push({ round, model, ms: Date.now() - s0, input: u.input_tokens ?? 0, output: u.output_tokens ?? 0, cached: u.cached_tokens ?? 0, tools: (r.toolCalls ?? []).map((c) => c.function?.name) });
      spent((u.input_tokens ?? 0) + (u.output_tokens ?? 0));
      return r;
    } finally { clearTimeout(timer); input.signal?.removeEventListener("abort", onAbort); }
  };
  const runCalls = async (calls: ModelToolCall[]) => {
    const recs = await d.runTools(env, calls);
    // One retry for a failed read (never a write): then the result says so.
    const failed = recs.filter((r) => errorCodeOf(r as any) && classifyToolEffect(r.tool) === "read");
    const again = failed.length ? await d.runTools(env, calls.filter((c) => failed.some((f) => f.callId === c.id))) : [];
    return recs.map((r) => {
      const second = again.find((a) => a.callId === r.callId);
      const final = second ?? r;
      const code = errorCodeOf(final as any);
      const n = trace.tools.length + 1;
      const id = `tool:${n}`;
      const search = isProductSearchTool(final.tool) || final.tool === "search_knowledge";
      const ok = !code;
      // The runner's own count and search state first (the store search's content is a keyed summary, not JSON).
      const counted = typeof (final as any).resultCount === "number" ? (final as any).resultCount as number : null;
      const results = ok ? (counted ?? resultCount(final.tool, String(final.content ?? ""))) : null;
      const searchState = ((final as any).searchState ?? null) as V4ToolCall["searchState"];
      const action = ok && classifyToolEffect(final.tool) !== "read" && ((final as any).decision === "allow" || (final as any).decision === "simulated");
      const t: V4ToolCall = { id, tool: final.tool, ok, retried: !!second, ms: (final as any).ms ?? 0, results: search ? results : null, ...(searchState ? { searchState } : {}), error: code, action };
      trace.tools.push(t);
      sources.set(id, { id, kind: "tool", text: String(final.content ?? ""), ok, action, search, results: search ? results : null, searchState });
      // The search's state, in words the model can act on (the keyed summary alone does not say it).
      const note = !ok ? "\n(This lookup failed twice. Tell the customer you could not check it right now; it rules nothing out. Never say it is not there.)"
        : searchState === "miss" ? `\n(The store answered: ${results ?? "some"} products came back, none of them is what was asked for. You may say we do not carry it (claim not_carried with this source), and offer the closest product from these results only if one truly fits. No owner question for this.)`
        : searchState === "empty" ? "\n(The store answered: no products match. You may say we do not carry it (claim not_carried with this source). No owner question for this.)"
        : "";
      return { callId: r.callId, content: `[${id}] ${String(final.content ?? "")}${note}` };
    });
  };

  const maxRounds = v4MaxRounds();
  let output: V4ModelOutput | null = null;
  let respondCallId: string | null = null;
  let searchNudged = false;
  while (!output) {
    const force = round >= maxRounds - 1;
    const r = await call(force);
    const calls = (r.toolCalls ?? []) as any[];
    const respond = calls.find((c) => c.function?.name === "v4_respond");
    if (respond) {
      output = parseOutput(respond.function?.arguments);
      respondCallId = respond.id;
      messages.push({ role: "assistant", content: null, tool_calls: [respond] });
      if (!output) { messages.push({ role: "tool", tool_call_id: respond.id, content: "Invalid JSON for v4_respond. Call it again with every field." }); if (round >= maxRounds) break; continue; }
      // Search first: a missing fact, a "not carried" or a hand-over with no reason, with no search this turn.
      const searched = trace.tools.some((t) => (isProductSearchTool(t.tool) || t.tool === "search_knowledge"));
      const wantsSearch = !searched && !smallTalk && (output.owner_question || output.claims.some((c) => c.kind === "not_carried") || (output.status === "handoff" && !output.handoff_reason));
      const canSearch = tools.some((t: any) => t?.function?.name === "search_knowledge" || isProductSearchTool(t?.function?.name));
      if (wantsSearch && canSearch && !searchNudged && round < maxRounds - 1) {
        searchNudged = true;
        (trace as any).searchFirst = true;
        messages.push({ role: "tool", tool_call_id: respond.id, content: "Search first: look this up with search_knowledge or the store search before saying it is missing, not carried, or asking the owner. Then call v4_respond again." });
        output = null;
        continue;
      }
      break;
    }
    if (!calls.length) {
      // Plain text: taken as the reply, with no claims (the guards judge it).
      output = { reply: String(r.content ?? ""), status: "continue", handoff_reason: null, handoff_details: null, owner_question: null, commitments: [], claims: [], awaiting_customer: false };
      break;
    }
    messages.push({ role: "assistant", content: r.content ?? null, tool_calls: calls });
    const outs = await runCalls(calls.map((c) => ({ id: c.id, function: c.function })));
    for (const o of outs) messages.push({ role: "tool", tool_call_id: o.callId, content: o.content.slice(0, 12000) });
    if (round >= maxRounds) break;
  }
  if (!output) throw new Error("no output from the model");
  trace.output = output;

  // ── Policy (decided first: a hand-over or an owner question backs a commitment) ──
  const cues = smallTalk ? [] : cuesOf(incoming);
  const answeredFromSource = output.claims.some((c) => c.kind === "policy" && !!c.sourceId && sources.has(c.sourceId));
  const noStaff = String(handover ?? "").toLowerCase() === "none";
  let policy = decideAfterModel({ edge, cues, output, answeredFromSource, channel: String(conversation.channel ?? ""), noStaff, eta });

  // ── Guards, one targeted retry, then the safe answer ──
  const customerTexts = (history as any[]).filter((m) => m.direction === "INBOUND").map(rowText).concat(incoming);
  const guard = (o: V4ModelOutput, p: V4PolicyDecision): V4GuardResult[] => runGuards({
    output: o, sources, customerTexts, never: ownerRules.never,
    handoff: p.action === "handoff", ownerQuestion: p.action === "owner_question" || !!o.owner_question,
  });
  trace.guards = guard(output, policy);
  let safe = false;
  if (!guardsPass(trace.guards)) {
    messages.push({ role: "tool", tool_call_id: respondCallId ?? "v4", content: retryNote(trace.guards) });
    let retried: V4ModelOutput | null = null;
    try {
      const r = await call(true);
      const c = (r.toolCalls ?? []).find((x: any) => x.function?.name === "v4_respond");
      retried = c ? parseOutput(c.function?.arguments) : null;
      if (c) { messages.push({ role: "assistant", content: null, tool_calls: [c] }); respondCallId = c.id; }
    } catch (e: any) { if (e?.name === "AbortError") throw e; retried = null; }
    if (retried) {
      const p2 = decideAfterModel({ edge, cues, output: retried, answeredFromSource: retried.claims.some((c) => c.kind === "policy" && !!c.sourceId && sources.has(c.sourceId)), channel: String(conversation.channel ?? ""), noStaff, eta });
      trace.guardsRetry = guard(retried, p2);
      if (guardsPass(trace.guardsRetry)) { output = retried; policy = p2; trace.output = retried; }
      else safe = true;
    } else { trace.guardsRetry = []; safe = true; }
  }

  // ── The policy's hand-over the model did not write: one rewrite, else the fixed line ──
  let reply = output.reply;
  let ownerQuestion: string | null = output.owner_question;
  if (safe && policy.action !== "handoff") {
    reply = SAFE_LINE[locale];
    ownerQuestion = output.owner_question ?? incoming.slice(0, 500);
  } else if (policy.action === "handoff" && output.status !== "handoff") {
    messages.push({ role: "tool", tool_call_id: respondCallId ?? "v4", content: `A person must take over this conversation (${policy.handoffReason}). Write the reply that says so in the brand's voice: ${policy.handoffReason === "complaint" ? "apologise sincerely, then " : ""}say a person continues here${eta?.openNow ? " shortly" : nextOpeningText ? ` ${nextOpeningText}` : ""}, and collect the details in handoff_details. Set status handoff and handoff_reason ${policy.handoffReason}. Call v4_respond.` });
    let rewritten: V4ModelOutput | null = null;
    try {
      const r = await call(true);
      const c = (r.toolCalls ?? []).find((x: any) => x.function?.name === "v4_respond");
      rewritten = c ? parseOutput(c.function?.arguments) : null;
    } catch (e: any) { if (e?.name === "AbortError") throw e; rewritten = null; }
    (trace as any).handoffRewrite = !!rewritten;
    if (rewritten && rewritten.reply.trim()) { reply = rewritten.reply; trace.output = { ...rewritten, status: "handoff", handoff_reason: policy.handoffReason }; }
    else reply = handoffLine(locale, { openNow: eta?.openNow ?? true, nextOpeningText });
  } else if (safe) {
    reply = handoffLine(locale, { openNow: eta?.openNow ?? true, nextOpeningText });
  }
  if (policy.action === "owner_question" && !ownerQuestion) ownerQuestion = incoming.slice(0, 500);
  // A lookup that failed even after its retry: the customer was told it could not be checked, so someone must follow
  // up. Unless a person takes over, the owner is always asked (Supervisor 12-19, row cmxuolggx: no follow-up).
  const lookupFailed = trace.tools.some((t) => !t.ok && !t.action);
  if (lookupFailed && policy.action !== "handoff" && !ownerQuestion) ownerQuestion = incoming.slice(0, 500);
  trace.policy = policy;

  // ── Final ──
  const status: V4TurnResult["status"] = policy.action === "handoff" ? "handoff"
    : output.status === "handoff" ? "continue"
    : output.status === "resolved" && ownerQuestion ? "continue" // an open owner question is not resolved
    : output.status;
  const resolvedOk = status === "resolved";
  const awaiting = status === "continue" && !smallTalk && !bye && output.awaiting_customer;
  trace.final = {
    reply: reply && reply.trim() ? reply : null,
    status,
    handoffReason: status === "handoff" ? (policy.handoffReason as V4HandoffReason) : null,
    ownerQuestion: status === "handoff" ? null : ownerQuestion,
    awaitingCustomer: awaiting,
    closeAfterMinutes: resolvedOk ? v4CloseMinutes() : null,
  };
  const at = isoInZone(new Date(), "Asia/Jerusalem");
  const sent: V4SentItem[] = trace.final.reply ? [{ kind: "text", text: trace.final.reply, at }] : [];
  trace.sent = sent;
  const outcome: V4Outcome = safe ? "safe_answer"
    : status === "handoff" ? "handoff"
    : trace.final.ownerQuestion ? "owner_question"
    : policy.action === "react" ? "react"
    : trace.final.reply ? "answered" : "silent";
  trace.outcome = outcome;
  // A needed human action never ends as anything but a hand-over (the eval gate's check, held here too).
  if (policy.rule === "needs_human_action" && status !== "handoff") { trace.outcome = "error"; trace.error = "needs_human_action without handoff"; }
  void V4_HUMAN_ACTIONS;
}
