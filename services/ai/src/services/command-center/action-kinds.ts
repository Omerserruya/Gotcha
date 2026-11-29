/**
 * The phase 1 kinds of the Command Center's live actions (item 6), each one
 * entry in the registry. Every write goes through the path the product
 * already uses for it:
 *   - add_rule: AIAgent.customGuardrails through normalizeGuardrails (20 rules, 280 characters), as PUT /api/ai-agents/:id/rules
 *   - add_knowledge: a KnowledgeDocument created as POST /api/knowledge-bases/:id/documents does, then processDocument
 *   - set_business_hours: the auth service's PUT /api/agents/settings/business-hours, as the confirming user (their own token)
 *   - learn_from_replies: the learning runner (services/learning/learning-port), async
 *   - reply_to_customer: the conversation service's send route, as the confirming user (their own token)
 *   - connect_channel / connect_integration: a link to the existing connect screen, nothing runs
 */
// Deep import: the limits are read when this module loads (the tools' text), and many tests mock the shared barrel.
import { MAX_RULES, MAX_RULE_LEN } from "@chatcenter/shared/src/lib/guardrails";
import { DAY_KEYS, type DayKey, type DaySchedule } from "@chatcenter/shared/src/lib/business-hours";
import {
  prisma,
  normalizeGuardrails,
  readGuardrails,
  GuardrailsError,
  visibilityClause,
  REAL_CONVERSATION,
  type Viewer,
} from "@chatcenter/shared";
import { processDocument } from "../embedding.service";
import { learningRunner } from "../learning/learning-port";
import { channelName, whenText } from "../system-tools.service";
import { customerDisplayName } from "../assistant-query.service";
import {
  registerActionKind,
  standardBlock,
  type Field,
  type WriteDetails,
  type ReplyDetails,
  type ConnectDetails,
  type ProposeCtx,
} from "./action-registry";

type Locale = "he" | "en";

/**
 * Where a result opens in the app (frontend/src/app): the business hours card
 * is on the settings page; no learning page exists yet, so its link is the
 * path Frontend named for it.
 */
export const LINKS = { businessHours: "/settings/workspace?panel=hours", learning: "/studio/learning" } as const;
const he = (l: Locale) => l === "he";
const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");

// ─── add_rule ───────────────────────────────────────────────

interface RuleInput { aiAgentId: string; rule: string }

/** The employee a proposal names: by id, by name, or the only one there is. */
async function pickAgent(tenantId: string, args: any): Promise<{ id: string; name: string; customGuardrails: unknown } | { error: string }> {
  const rows = await prisma.aIAgent.findMany({ where: { tenantId }, select: { id: true, name: true, customGuardrails: true }, take: 50 });
  const id = str(args?.aiAgentId);
  const name = str(args?.employee).toLowerCase();
  const hit = id ? rows.filter((r) => r.id === id) : name ? rows.filter((r) => r.name.toLowerCase().includes(name)) : rows.length === 1 ? rows : [];
  if (hit.length === 1) return hit[0]!;
  if (!rows.length) return { error: "this workspace has no AI employee yet" };
  return { error: `say which employee (aiAgentId): ${rows.map((r) => `${r.name} (${r.id})`).join(", ")}` };
}

registerActionKind<RuleInput>({
  kind: "add_rule",
  presentation: "write",
  permission: { permission: "ai:employees:update", roles: ["ADMIN"] },
  tool: {
    name: "propose_add_rule",
    description:
      "Propose adding ONE rule to an AI employee's own rules (what it must always or never do: \"never promise delivery dates\", \"always offer the size chart\"). " +
      "Use it when the user asks to teach, tell or instruct the employee something it must follow. Nothing changes until the user confirms it in this chat. " +
      `A rule is one sentence of at most ${MAX_RULE_LEN} characters, written as the user said it; an employee holds at most ${MAX_RULES} rules.`,
    parameters: {
      type: "object",
      required: ["rule"],
      properties: {
        rule: { type: "string", description: `The rule, at most ${MAX_RULE_LEN} characters.` },
        aiAgentId: { type: "string", description: "The employee's id, when known." },
        employee: { type: "string", description: "The employee's name, when the id is not known. Omit when the workspace has one employee." },
      },
    },
  },
  async validate(args: any, ctx) {
    const rule = str(args?.rule);
    if (!rule) return { error: "rule is required" };
    if (rule.length > MAX_RULE_LEN) return { error: `a rule is at most ${MAX_RULE_LEN} characters; shorten it` };
    const agent = await pickAgent(ctx.tenantId, args);
    if ("error" in agent) return agent;
    const current = readGuardrails(agent.customGuardrails);
    if (current.includes(rule)) return { error: "the employee already has this rule" };
    if (current.length >= MAX_RULES) return { error: `the employee already has ${MAX_RULES} rules, the most it can hold` };
    const details: WriteDetails = {
      target: { type: "rule", id: agent.id, label: agent.name },
      before: null,
      after: [{ key: "rule", label: he(ctx.locale) ? "כלל" : "Rule", value: rule }],
    };
    return { input: { aiAgentId: agent.id, rule }, details, summary: he(ctx.locale) ? `להוסיף כלל ל${agent.name}` : `Add a rule for ${agent.name}` };
  },
  toBlock: standardBlock("add_rule", "write"),
  async execute(ctx) {
    const agent = await prisma.aIAgent.findFirst({ where: { id: ctx.input.aiAgentId, tenantId: ctx.tenantId }, select: { id: true, name: true, customGuardrails: true } });
    if (!agent) return { state: "failed", reason: "target_missing" };
    let rules: string[];
    try {
      rules = normalizeGuardrails([...readGuardrails(agent.customGuardrails), ctx.input.rule]);
    } catch (e) {
      if (e instanceof GuardrailsError) return { state: "failed", reason: e.reason };
      throw e;
    }
    await prisma.aIAgent.updateMany({ where: { id: agent.id, tenantId: ctx.tenantId }, data: { customGuardrails: rules } });
    return { state: "done", result: { targetType: "rule", targetId: agent.id, label: agent.name, linkPath: `/studio/employees/${agent.id}` } };
  },
});

// ─── add_knowledge ──────────────────────────────────────────

interface KnowledgeInput { knowledgeBaseId: string; title: string; content: string }
const MAX_TITLE = 200;
const MAX_CONTENT = 20_000;

registerActionKind<KnowledgeInput>({
  kind: "add_knowledge",
  presentation: "write",
  permission: { permission: "ai:knowledge:write", roles: ["ADMIN"] },
  tool: {
    name: "propose_add_knowledge",
    description:
      "Propose adding a piece of knowledge (a document the AI employees answer from) to one of the workspace's knowledge bases: a policy, an answer, product facts the user gives you. " +
      "Use it when the user asks to add, save or teach information the employees should know. Nothing is saved until the user confirms it in this chat. " +
      `Write the content only from what the user said; title at most ${MAX_TITLE} characters, content at most ${MAX_CONTENT}.`,
    parameters: {
      type: "object",
      required: ["title", "content"],
      properties: {
        title: { type: "string" },
        content: { type: "string" },
        knowledgeBaseId: { type: "string", description: "The knowledge base's id, when known." },
        knowledgeBase: { type: "string", description: "The knowledge base's name, when the id is not known. Omit when the workspace has one." },
      },
    },
  },
  async validate(args: any, ctx) {
    const title = str(args?.title);
    const content = str(args?.content);
    if (!title || !content) return { error: "title and content are required" };
    if (title.length > MAX_TITLE) return { error: `the title is at most ${MAX_TITLE} characters` };
    if (content.length > MAX_CONTENT) return { error: `the content is at most ${MAX_CONTENT} characters` };
    const rows = await prisma.knowledgeBase.findMany({ where: { tenantId: ctx.tenantId }, select: { id: true, name: true }, take: 50 });
    const id = str(args?.knowledgeBaseId);
    const name = str(args?.knowledgeBase).toLowerCase();
    const hit = id ? rows.filter((r) => r.id === id) : name ? rows.filter((r) => r.name.toLowerCase().includes(name)) : rows.length === 1 ? rows : [];
    if (hit.length !== 1) {
      return { error: rows.length ? `say which knowledge base (knowledgeBaseId): ${rows.map((r) => `${r.name} (${r.id})`).join(", ")}` : "this workspace has no knowledge base yet" };
    }
    const kb = hit[0]!;
    const details: WriteDetails = {
      target: { type: "knowledge_document", id: null, label: kb.name },
      before: null,
      after: [
        { key: "title", label: he(ctx.locale) ? "כותרת" : "Title", value: title },
        { key: "content", label: he(ctx.locale) ? "תוכן" : "Content", value: content },
      ],
    };
    return { input: { knowledgeBaseId: kb.id, title, content }, details, summary: he(ctx.locale) ? `להוסיף ידע ל${kb.name}: ${title}` : `Add knowledge to ${kb.name}: ${title}` };
  },
  toBlock: standardBlock("add_knowledge", "write"),
  async execute(ctx) {
    const kb = await prisma.knowledgeBase.findFirst({ where: { id: ctx.input.knowledgeBaseId, tenantId: ctx.tenantId }, select: { id: true } });
    if (!kb) return { state: "failed", reason: "target_missing" };
    const doc = await prisma.knowledgeDocument.create({
      data: { knowledgeBaseId: kb.id, tenantId: ctx.tenantId, title: ctx.input.title, content: ctx.input.content, sourceType: "text", sourceUrl: null, status: "pending" },
      select: { id: true },
    });
    // As the knowledge route: processed in the background, a failure is logged on the document.
    processDocument(doc.id).catch((err) => console.error(`[cc-actions] processing failed for ${doc.id}:`, err?.message));
    const result = { targetType: "knowledge_document", targetId: doc.id, label: ctx.input.title, linkPath: `/studio/knowledge?doc=${doc.id}` };
    const details = ctx.block.details as WriteDetails;
    return { state: "done", result, details: { ...details, target: { ...details.target, id: doc.id } } };
  },
});

// ─── set_business_hours ─────────────────────────────────────

interface HoursInput { days: Partial<Record<DayKey, DaySchedule>>; timezone: string | null }

const DAY_NAMES: Record<DayKey, Record<Locale, string>> = {
  sunday: { he: "ראשון", en: "Sunday" }, monday: { he: "שני", en: "Monday" }, tuesday: { he: "שלישי", en: "Tuesday" },
  wednesday: { he: "רביעי", en: "Wednesday" }, thursday: { he: "חמישי", en: "Thursday" }, friday: { he: "שישי", en: "Friday" }, saturday: { he: "שבת", en: "Saturday" },
};
const CLOSED_WORDS = new Set(["closed", "סגור", "off"]);
const SPAN = /^([01]\d|2[0-3]):([0-5]\d)\s*-\s*([01]\d|2[0-3]):([0-5]\d)$/;

/** "09:00-18:00" or a closed word, as a day's schedule; null when it is neither. */
export function parseDay(raw: unknown): DaySchedule | null {
  const t = str(raw).toLowerCase();
  if (CLOSED_WORDS.has(t)) return { enabled: false };
  const m = SPAN.exec(t);
  if (!m) return null;
  const open = `${m[1]}:${m[2]}`, close = `${m[3]}:${m[4]}`;
  return open < close ? { enabled: true, open, close } : null;
}
const dayText = (d: DaySchedule | undefined, l: Locale) => (d?.enabled && d.open && d.close ? `${d.open}-${d.close}` : he(l) ? "סגור" : "Closed");
const validZone = (tz: string) => { try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return true; } catch { return false; } };

export function hoursFields(cfg: { timezone: string; schedule: Partial<Record<DayKey, DaySchedule>> }, l: Locale): Field[] {
  return [
    ...DAY_KEYS.map((k) => ({ key: k, label: DAY_NAMES[k][l], value: dayText(cfg.schedule[k], l) })),
    { key: "timezone", label: he(l) ? "אזור זמן" : "Timezone", value: cfg.timezone },
  ];
}

const AUTH_URL = () => (process.env.AUTH_SERVICE_URL || "http://auth:4001").replace(/\/$/, "");
/**
 * The auth service's business-hours route, as the confirming user: their own
 * bearer token (never the internal key), so the auth service checks their
 * settings:workspace permission itself.
 */
async function hoursCall(authToken: string, method: "GET" | "PUT", body?: unknown): Promise<{ ok: boolean; status: number; json: any }> {
  const r = await fetch(`${AUTH_URL()}/api/agents/settings/business-hours`, {
    method,
    headers: { Authorization: `Bearer ${authToken}`, "Content-Type": "application/json" },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(8000),
  });
  return { ok: r.ok, status: r.status, json: await r.json().catch(() => null) };
}
type Hours = { timezone: string; schedule: Partial<Record<DayKey, DaySchedule>> };
const refusedByAuth = (status: number) => status === 401 || status === 403;
/** The stored hours as this user may read them; "refused" when the auth service says they may not. */
async function currentHours(authToken: string | undefined): Promise<Hours | "refused" | null> {
  if (!authToken) return null;
  try {
    const r = await hoursCall(authToken, "GET");
    if (refusedByAuth(r.status)) return "refused";
    if (!r.ok || !r.json?.schedule || typeof r.json.timezone !== "string") return null;
    return { timezone: r.json.timezone, schedule: r.json.schedule };
  } catch {
    return null;
  }
}
/** The auth service refused the user: the block fails not_permitted and the route answers 403. */
const NOT_PERMITTED = { state: "failed" as const, reason: "not_permitted", http: { status: 403, code: "PERMISSION_DENIED", permissions: ["settings:workspace:update"] } };
const applyHours = (cur: { timezone: string; schedule: Partial<Record<DayKey, DaySchedule>> }, input: HoursInput) => ({
  timezone: input.timezone ?? cur.timezone,
  schedule: Object.fromEntries(DAY_KEYS.map((k) => [k, input.days[k] ?? cur.schedule[k] ?? { enabled: false }])) as Record<DayKey, DaySchedule>,
});

registerActionKind<HoursInput>({
  kind: "set_business_hours",
  presentation: "write",
  // The workspace's own setting: the permission its settings route asks for.
  permission: { permission: "settings:workspace:update", roles: ["ADMIN"] },
  tool: {
    name: "propose_set_business_hours",
    description:
      "Propose changing the workspace's business hours (when the team is open; outside them the AI says the team is away). " +
      "Use it when the user asks to set or change opening hours or days. Pass only the days that change. Nothing changes until the user confirms it in this chat.",
    parameters: {
      type: "object",
      properties: {
        days: {
          type: "object",
          description: "Day name (sunday..saturday) to \"HH:MM-HH:MM\" (24h, open before close) or \"closed\". Only the days that change.",
          properties: Object.fromEntries(DAY_KEYS.map((k) => [k, { type: "string" }])),
        },
        timezone: { type: "string", description: "An IANA timezone (\"Asia/Jerusalem\"), only when it changes." },
      },
    },
  },
  async validate(args: any, ctx) {
    const days: HoursInput["days"] = {};
    const raw = args?.days && typeof args.days === "object" ? args.days : {};
    for (const [k, v] of Object.entries(raw)) {
      const key = k.toLowerCase() as DayKey;
      if (!DAY_KEYS.includes(key)) return { error: `unknown day: ${k}` };
      const d = parseDay(v);
      if (!d) return { error: `${k}: write "HH:MM-HH:MM" (open before close) or "closed"` };
      days[key] = d;
    }
    const timezone = str(args?.timezone) || null;
    if (timezone && !validZone(timezone)) return { error: `unknown timezone: ${timezone}` };
    if (!Object.keys(days).length && !timezone) return { error: "say which days or timezone change" };
    const cur = await currentHours(ctx.authToken);
    if (cur === "refused") return { error: "not_permitted: this user may not change the business hours" };
    if (!cur) return { error: "the business hours cannot be read right now" };
    const before = hoursFields(cur, ctx.locale);
    const after = hoursFields(applyHours(cur, { days, timezone }), ctx.locale);
    if (before.every((f, i) => f.value === after[i]!.value)) return { error: "these are already the business hours" };
    const details: WriteDetails = { target: { type: "business_hours", id: null, label: he(ctx.locale) ? "שעות פעילות" : "Business hours" }, before, after };
    return { input: { days, timezone }, details, summary: he(ctx.locale) ? "לעדכן את שעות הפעילות" : "Update the business hours" };
  },
  toBlock: standardBlock("set_business_hours", "write"),
  async execute(ctx) {
    // Applied to what is stored NOW, through the auth service's own route (it merges the other fields).
    const cur = await currentHours(ctx.authToken);
    if (cur === "refused") return NOT_PERMITTED;
    if (!cur) return { state: "failed", reason: "hours_unreadable" };
    const next = applyHours(cur, ctx.input);
    const r = await hoursCall(ctx.authToken!, "PUT", { enabled: true, timezone: next.timezone, schedule: next.schedule }).catch(() => null);
    if (r && refusedByAuth(r.status)) return NOT_PERMITTED;
    if (!r?.ok) return { state: "failed", reason: "hours_not_saved" };
    const label = he(ctx.locale) ? "שעות פעילות" : "Business hours";
    return { state: "done", result: { targetType: "business_hours", targetId: ctx.tenantId, label, linkPath: LINKS.businessHours } };
  },
});

// ─── learn_from_replies (async) ─────────────────────────────

interface LearnInput { from: string; to: string }
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const MAX_LEARN_DAYS = 92;

registerActionKind<LearnInput>({
  kind: "learn_from_replies",
  presentation: "write",
  permission: { permission: null, roles: ["ADMIN"] },
  tool: {
    name: "propose_learn_from_replies",
    description:
      "Propose a learning pass over the team's own replies to customers in a period: GOTCHA reads how the people answered and learns from it. " +
      "Use it when the user asks GOTCHA to learn from how the team answers. It runs only after the user confirms it in this chat, and takes a while. Default period: this conversation's.",
    parameters: {
      type: "object",
      properties: {
        from: { type: "string", description: "First day, YYYY-MM-DD." },
        to: { type: "string", description: "Last day, YYYY-MM-DD, inclusive." },
      },
    },
  },
  async validate(args: any, ctx) {
    const from = str(args?.from) || ctx.defaultPeriod?.from || "";
    const to = str(args?.to) || ctx.defaultPeriod?.to || "";
    if (!DAY.test(from) || !DAY.test(to) || isNaN(Date.parse(from)) || isNaN(Date.parse(to)) || from > to) return { error: "from and to must be YYYY-MM-DD days, from <= to" };
    if (to > new Date().toISOString().slice(0, 10)) return { error: "the period cannot end in the future" };
    if ((Date.parse(to) - Date.parse(from)) / 86_400_000 + 1 > MAX_LEARN_DAYS) return { error: `at most ${MAX_LEARN_DAYS} days` };
    const say = (d: string) => whenText(new Date(`${d}T12:00:00.000Z`), ctx.locale, "UTC", false);
    const period = from === to ? say(from) : `${say(from)} - ${say(to)}`;
    const details: WriteDetails = {
      target: { type: "learning_run", id: null, label: period },
      before: null,
      after: [
        { key: "from", label: he(ctx.locale) ? "מתאריך" : "From", value: from },
        { key: "to", label: he(ctx.locale) ? "עד תאריך" : "To", value: to },
      ],
    };
    return { input: { from, to }, details, summary: he(ctx.locale) ? `ללמוד מהתשובות של הצוות, ${period}` : `Learn from the team's replies, ${period}` };
  },
  toBlock: standardBlock("learn_from_replies", "write"),
  async execute(ctx) {
    const run = learningRunner();
    if (!run) return { state: "failed", reason: "learning_unavailable" };
    const started = await run({
      tenantId: ctx.tenantId,
      dateFrom: new Date(`${ctx.input.from}T00:00:00.000Z`),
      dateTo: new Date(`${ctx.input.to}T23:59:59.999Z`),
      trigger: "command_center",
      requestedByUserId: ctx.userId,
      aiAgentId: null,
    });
    const label = (items: number) => (he(ctx.locale) ? `סבב למידה: ${items} פריטים` : `Learning run: ${items} items`);
    const done = started.done.then(
      (o) => (o.status === "done"
        ? { state: "done" as const, result: { targetType: "learning_run", targetId: started.runId, label: label(o.items), linkPath: LINKS.learning } }
        : { state: "failed" as const, result: { reason: o.reason || "learning_failed" } }),
      () => ({ state: "failed" as const, result: { reason: "learning_failed" } }),
    );
    return { state: "running", runId: started.runId, done };
  },
});

// ─── reply_to_customer ──────────────────────────────────────

interface ReplyInput { conversationId: string; text: string }
export const MAX_REPLY = 4000;
const CONVERSATION_URL = () => (process.env.CONVERSATION_SERVICE_URL || "http://conversation:4002").replace(/\/$/, "");

/** The conversation, only when it is this tenant's and this viewer may see it. */
async function visibleConversation(tenantId: string, viewer: Viewer | undefined, id: string) {
  if (!viewer || !id) return null;
  const clause = visibilityClause(viewer);
  return prisma.conversation.findFirst({
    where: { id, tenantId, ...REAL_CONVERSATION, ...(clause ? { OR: clause } : {}) },
    select: { id: true, customerName: true, customerExternalId: true, channel: true, status: true },
  });
}

registerActionKind<ReplyInput>({
  kind: "reply_to_customer",
  presentation: "reply",
  permission: { permission: "conversation:messages:reply", roles: ["ADMIN"] },
  tool: {
    name: "propose_reply_to_customer",
    description:
      "Propose a reply to a customer in one of their conversations, sent as the user's own reply from the inbox (never as the AI). " +
      "Use it when the user asks you to answer, write to or tell a customer something. Find the conversation first (system_read_conversation or system_list_conversations). " +
      "The user sees the text, may edit it, and it is sent only when they confirm it in this chat. Write the text in the customer's language.",
    parameters: {
      type: "object",
      required: ["conversationId", "text"],
      properties: {
        conversationId: { type: "string" },
        text: { type: "string", description: `The reply, at most ${MAX_REPLY} characters.` },
      },
    },
  },
  async validate(args: any, ctx) {
    const text = str(args?.text);
    if (!text) return { error: "text is required" };
    if (text.length > MAX_REPLY) return { error: `a reply is at most ${MAX_REPLY} characters` };
    const c = await visibleConversation(ctx.tenantId, ctx.viewer, str(args?.conversationId));
    if (!c) return { error: "no such conversation (find it with system_list_conversations)" };
    if (c.status === "CLOSED") return { error: "this conversation is closed; a reply cannot be proposed in it" };
    const customerName = customerDisplayName(c.customerName, c.customerExternalId, ctx.locale);
    const details: ReplyDetails = { conversationId: c.id, customerName, channel: String(c.channel ?? ""), text, conversationPath: `/inbox?c=${c.id}` };
    return {
      input: { conversationId: c.id, text },
      details,
      summary: he(ctx.locale) ? `לענות ל${customerName} ב${channelName(c.channel, "he")}` : `Reply to ${customerName} on ${channelName(c.channel, "en")}`,
    };
  },
  toBlock: standardBlock("reply_to_customer", "reply"),
  async precheck(ctx) {
    // Only a conversation of this tenant the user can see NOW: anything else is missing, and the block stays as it is.
    const c = await visibleConversation(ctx.tenantId, ctx.viewer, ctx.input.conversationId);
    return c ? null : { status: 404, body: { error: "Conversation not found", code: "CONVERSATION_NOT_FOUND" } };
  },
  async execute(ctx) {
    const text = ctx.edit.text ?? ctx.input.text;
    const details = { ...(ctx.block.details as ReplyDetails), text };
    const fail = (reason: "window_closed" | "conversation_closed" | "send_failed") => ({ state: "failed" as const, reason, details, http: { status: 422, code: "reply_unsendable" } });
    const c = await visibleConversation(ctx.tenantId, ctx.viewer, ctx.input.conversationId);
    if (!c) return fail("send_failed");
    // The send route reopens a closed conversation; a reply from here never does.
    if (c.status === "CLOSED") return fail("conversation_closed");
    if (!ctx.authToken) return fail("send_failed");
    let r: Response;
    try {
      r = await fetch(`${CONVERSATION_URL()}/api/conversations/${encodeURIComponent(c.id)}/messages`, {
        method: "POST",
        // The caller's own token: the reply is theirs, through authenticate() like any inbox reply.
        headers: { Authorization: `Bearer ${ctx.authToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ body: text }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      return fail("send_failed");
    }
    const j: any = await r.json().catch(() => null);
    if (!r.ok) return fail(r.status === 409 && (j?.code === "TEMPLATE_REQUIRED" || j?.code === "REPLY_WINDOW_CLOSED") ? "window_closed" : "send_failed");
    const messageId = typeof j?.data?.id === "string" ? j.data.id : c.id;
    return { state: "done", result: { targetType: "message", targetId: messageId, label: details.customerName, linkPath: details.conversationPath }, details };
  },
});

// ─── connect_channel / connect_integration (links only) ─────

/** The channels a workspace connects, and the screen that connects each (frontend/src/app). */
/** The v2 settings screen for a business system: a store opens its own part, anything else the systems page. */
export function integrationPath(category: string | null | undefined): string {
  return category === "ECOMMERCE" ? "/settings/systems?part=ecommerce" : "/settings/systems";
}

const CHANNEL_CONNECT: Record<string, { key: string; path: string }> = {
  whatsapp: { key: "WHATSAPP", path: "/settings/channels?panel=whatsapp&view=connect" },
  instagram: { key: "INSTAGRAM", path: "/settings/channels" },
  messenger: { key: "MESSENGER", path: "/settings/channels" },
  email: { key: "EMAIL", path: "/settings/channels" },
  gmail: { key: "GMAIL", path: "/settings/channels" },
  outlook: { key: "OUTLOOK", path: "/settings/channels" },
  webchat: { key: "WEBCHAT", path: "/settings/channels/website" },
  shopify_live_chat: { key: "SHOPIFY_LIVE_CHAT", path: "/settings/channels" },
  sms: { key: "SMS", path: "/settings/channels" },
  voice: { key: "VOICE", path: "/settings/channels" },
};

/** The ChannelType a connect_channel slug stands for, when it has one (SMS has no channel account type). */
const CHANNEL_TYPES = new Set(["WHATSAPP", "MESSENGER", "INSTAGRAM", "EMAIL", "GMAIL", "OUTLOOK", "SLACK", "VOICE", "WEBCHAT", "SHOPIFY_LIVE_CHAT"]);
export function channelTypeOf(slug: string): string | null {
  const key = CHANNEL_CONNECT[slug]?.key;
  return key && CHANNEL_TYPES.has(key) ? key : null;
}

registerActionKind<null>({
  kind: "connect_channel",
  presentation: "connect",
  permission: null,
  tool: {
    name: "propose_connect_channel",
    description:
      "Offer the user a button to the screen where they connect a channel (WhatsApp, Instagram, Messenger, email, web chat, Shopify live chat, SMS, phone calls). " +
      "Use it when the user wants to connect a channel or asks how to. You cannot connect it yourself: the user does it on that screen.",
    parameters: {
      type: "object",
      required: ["channel"],
      properties: { channel: { type: "string", enum: Object.keys(CHANNEL_CONNECT) } },
    },
  },
  async validate(args: any, ctx) {
    const slug = str(args?.channel).toLowerCase().replace(/-/g, "_");
    const c = CHANNEL_CONNECT[slug];
    if (!c) return { error: `unknown channel; one of ${Object.keys(CHANNEL_CONNECT).join(", ")}` };
    const label = channelName(c.key, ctx.locale);
    const details: ConnectDetails = { target: { type: "channel", slug, label }, connectPath: c.path };
    return { input: null, details, summary: he(ctx.locale) ? `לחבר את ${label}` : `Connect ${label}` };
  },
  toBlock: standardBlock("connect_channel", "connect"),
});

registerActionKind<null>({
  kind: "connect_integration",
  presentation: "connect",
  permission: null,
  tool: {
    name: "propose_connect_integration",
    description:
      "Offer the user a button to the screen where they connect a business system (a store, a CRM, a calendar...), by its catalogue slug (\"shopify\", \"hubspot\", \"google-calendar\"). " +
      "Use it when the user wants to connect one or asks how to. You cannot connect it yourself: the user does it on that screen.",
    parameters: {
      type: "object",
      required: ["slug"],
      properties: { slug: { type: "string", description: "The integration's catalogue slug." } },
    },
  },
  async validate(args: any, ctx) {
    const slug = str(args?.slug).toLowerCase();
    if (!/^[a-z0-9][a-z0-9_.-]{0,63}$/.test(slug)) return { error: "slug is required" };
    const row = await prisma.integrationCatalog.findFirst({ where: { slug, isPublished: true }, select: { id: true, slug: true, name: true, category: true } });
    if (!row) return { error: "no such integration in the catalogue" };
    const connected = await prisma.tenantIntegration.findFirst({ where: { tenantId: ctx.tenantId, integrationId: row.id, status: "CONNECTED" }, select: { id: true } });
    if (connected) return { error: `${row.name} is already connected` };
    const details: ConnectDetails = { target: { type: "integration", slug: row.slug, label: row.name }, connectPath: integrationPath(row.category) };
    return { input: null, details, summary: he(ctx.locale) ? `לחבר את ${row.name}` : `Connect ${row.name}` };
  },
  toBlock: standardBlock("connect_integration", "connect"),
});

export type { ProposeCtx };
