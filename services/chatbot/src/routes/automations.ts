/**
 * Studio > Automations (design 09c / 09d / 09e).
 *
 * An automation is a ChatbotFlow with a structured trigger (triggerType).
 * Flows without one are the main playbook's sub-flows: not listed here, and
 * never fired by events. Contract: docs/api/automations-contract-v1.md.
 *
 * Going live is gated by ONE validator (validateAutomation) on every path
 * that can make an automation live: activate, and a save while live.
 * `isActive` is never taken from a request body.
 */
import { Router, type Request, type Response } from "express";
import { isSetupRoute, SETUP_ORIGIN, ROUTING_TRIGGER } from "@chatcenter/shared";
import { workflowsTowardLimit } from "../lib/workflow-limit";
import {
  prisma, authenticate, resolveTenant, requirePermissionOrRole, requireEntitlement, requireCapacity,
  visibilityClause, viewerOf, requireRole, incomingMessageQueue,
} from "@chatcenter/shared";
import {
  AutomationInputError, handoverIssues, normalizeTrigger, triggerTakesAccount, validateAutomation, catalogFor, pathOf, pathChannelOf, beforeFirstWait, waitsForReply, cartPlanOf, type Via,
  TRIGGER_TYPES, CHANNELS, type Channel, type TriggerType, type ANode, type AEdge,
} from "../lib/automation-catalog";

const router = Router();
router.use(authenticate, resolveTenant);

// Reading automations is a permission like reading skills (Omer, 2026-10-07):
// owner and admin have it by default; department managers and agents do not.
const CAN_READ = requirePermissionOrRole("ai:workflows:read", "ADMIN");
const CAN_WRITE = requirePermissionOrRole("ai:workflows:update", "ADMIN");
const CAN_PUBLISH = requirePermissionOrRole("ai:workflows:publish", "ADMIN");

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const AUTOMATION = { triggerType: { not: null } } as const;

type FlowRow = {
  id: string; name: string; description: string | null; isActive: boolean;
  triggerType: string | null; triggerConfig: any; nodes: any; edges: any;
  activatedAt: Date | null; activatedBy: string | null; pausedAt: Date | null; pausedBy: string | null;
  createdAt: Date; updatedAt: Date;
};

const statusOf = (f: FlowRow): "draft" | "live" | "paused" => (f.isActive ? "live" : f.pausedAt ? "paused" : "draft");
const arr = (v: unknown): any[] => (Array.isArray(v) ? v : []);

/** A voice line is connected: an ACTIVE voice CommunicationChannel (where calls arrive). */
async function voiceConnected(tenantId: string): Promise<boolean> {
  const n = await prisma.communicationChannel.count({ where: { tenantId, channelType: "VOICE" as any, status: "ACTIVE" as any } }).catch(() => 0);
  return n > 0;
}

/** Which channels a cart run could reach a customer on: a connected WhatsApp number, a connected mail account. */
async function reachOf(tenantId: string): Promise<{ whatsapp: boolean; email: boolean }> {
  const rows = await prisma.channelAccount.findMany({
    where: { tenantId, isActive: true, channel: { in: ["WHATSAPP", "GMAIL", "OUTLOOK", "EMAIL"] as any } },
    select: { channel: true },
  }).catch(() => [] as Array<{ channel: string }>);
  const ch = new Set(rows.map((r: any) => String(r.channel)));
  return { whatsapp: ch.has("WHATSAPP"), email: ch.has("GMAIL") || ch.has("OUTLOOK") || ch.has("EMAIL") };
}

async function validationCtx(tenantId: string) {
  const [voice, reach] = await Promise.all([voiceConnected(tenantId), reachOf(tenantId)]);
  return { voiceConnected: voice, reach };
}

/** The API shape. `full` adds the graph (the list carries `path` instead). */
async function present(tenantId: string, flows: FlowRow[], full: boolean) {
  if (!flows.length) return [];
  const ids = flows.map((f) => f.id);
  const since = new Date(Date.now() - WEEK_MS);
  const userIds = [...new Set(flows.flatMap((f) => [f.activatedBy, f.pausedBy]).filter((x): x is string => !!x))];
  const [week, users, lastRuns] = await Promise.all([
    prisma.automationRun.groupBy({ by: ["flowId"], where: { tenantId, flowId: { in: ids }, startedAt: { gte: since } }, _count: { _all: true } }),
    userIds.length ? prisma.user.findMany({ where: { id: { in: userIds }, tenantId }, select: { id: true, name: true } }) : Promise.resolve([]),
    // One newest run per automation.
    Promise.all(ids.map((id) => prisma.automationRun.findFirst({
      where: { tenantId, flowId: id }, orderBy: { startedAt: "desc" }, select: { flowId: true, startedAt: true, status: true },
    }))),
  ]);
  // Who each "hand to AI" / "assign" step hands to, by name (the list row
  // used to say only "Hand to AI employee": nothing showed who answers).
  const targets = await stepTargetNames(tenantId, flows);
  const weekBy = new Map((week as any[]).map((w) => [w.flowId, w._count._all as number]));
  const nameBy = new Map((users as any[]).map((u) => [u.id, u.name as string]));
  const lastBy = new Map(lastRuns.filter(Boolean).map((r: any) => [r.flowId, r]));
  const who = (id: string | null) => (id ? { id, name: nameBy.get(id) ?? null } : null);
  return flows.map((f) => {
    const last: any = lastBy.get(f.id);
    return {
      id: f.id, name: f.name, description: f.description,
      trigger: { type: f.triggerType, config: f.triggerConfig ?? {} },
      // The setup route (onboarding's "who answers"): the UI words it; it cannot be deleted.
      origin: isSetupRoute(f.triggerConfig) ? SETUP_ORIGIN : null,
      status: statusOf(f), isActive: f.isActive,
      activatedAt: f.activatedAt, activatedBy: who(f.activatedBy),
      pausedAt: f.pausedAt, pausedBy: who(f.pausedBy),
      ...(full ? { nodes: arr(f.nodes), edges: arr(f.edges) } : {}),
      path: pathOf(arr(f.nodes), arr(f.edges), f.triggerType).map((step) => {
        const target = stepTarget(arr(f.nodes).find((n: any) => n.id === step.nodeId), targets);
        return target ? { ...step, target } : step;
      }),
      stats: { runsThisWeek: weekBy.get(f.id) ?? 0, lastRunAt: last?.startedAt ?? null, lastRunStatus: last?.status ?? null },
      createdAt: f.createdAt, updatedAt: f.updatedAt,
    };
  });
}

type StepTarget = { kind: "ai" | "person" | "team"; id: string | null; name: string | null };
type TargetNames = { ai: Map<string, string>; person: Map<string, string>; team: Map<string, string> };

/** The names of every AI employee, person and department the flows' steps hand to (this tenant's only). */
async function stepTargetNames(tenantId: string, flows: FlowRow[]): Promise<TargetNames> {
  const ai = new Set<string>(), person = new Set<string>(), team = new Set<string>();
  for (const f of flows) for (const n of arr(f.nodes) as any[]) {
    const d = n?.data ?? {};
    if ((n?.type === "hand_to_ai" || n?.type === "run_skill") && typeof d.aiAgentId === "string") ai.add(d.aiAgentId);
    if (n?.type === "assign" && d.to === "person" && typeof d.userId === "string") person.add(d.userId);
    if (n?.type === "assign" && d.to === "team" && typeof d.departmentId === "string") team.add(d.departmentId);
  }
  const [agents, users, departments] = await Promise.all([
    ai.size ? prisma.aIAgent.findMany({ where: { tenantId, id: { in: [...ai] } }, select: { id: true, name: true } }) : Promise.resolve([]),
    person.size ? prisma.user.findMany({ where: { tenantId, id: { in: [...person] } }, select: { id: true, name: true } }) : Promise.resolve([]),
    team.size ? (prisma as any).department.findMany({ where: { tenantId, id: { in: [...team] } }, select: { id: true, name: true } }) : Promise.resolve([]),
  ]);
  const m = (rows: any[]) => new Map(rows.map((r) => [r.id as string, r.name as string]));
  return { ai: m(agents as any[]), person: m(users as any[]), team: m(departments as any[]) };
}

/** A step's target: { kind, id, name } (name null when that employee/person/department is gone). */
function stepTarget(node: any, names: TargetNames): StepTarget | null {
  const d = node?.data ?? {};
  if (node?.type === "hand_to_ai" || node?.type === "run_skill") {
    const id = typeof d.aiAgentId === "string" ? d.aiAgentId : null;
    return { kind: "ai", id, name: id ? names.ai.get(id) ?? null : null };
  }
  if (node?.type === "assign" && d.to === "person") {
    const id = typeof d.userId === "string" ? d.userId : null;
    return { kind: "person", id, name: id ? names.person.get(id) ?? null : null };
  }
  if (node?.type === "assign" && d.to === "team") {
    const id = typeof d.departmentId === "string" ? d.departmentId : null;
    return { kind: "team", id, name: id ? names.team.get(id) ?? null : null };
  }
  return null;
}

async function findAutomation(tenantId: string, id: string): Promise<FlowRow | null> {
  return (await prisma.chatbotFlow.findFirst({ where: { id, tenantId, ...AUTOMATION } })) as any;
}

function fail(res: Response, err: unknown, what: string) {
  if (err instanceof AutomationInputError) { res.status(422).json({ error: err.message, field: err.field, ...err.detail }); return; }
  console.error(`[automations] ${what}:`, err);
  res.status(500).json({ error: `Failed to ${what}` });
}

/** name / description / graph from a body; only the fields present. */
function editable(body: any, partial: boolean): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const has = (k: string) => Object.prototype.hasOwnProperty.call(body ?? {}, k);
  if (!partial || has("name")) {
    const name = String(body?.name ?? "").trim();
    if (!name) throw new AutomationInputError("name", "Give the automation a name.");
    if (name.length > 100) throw new AutomationInputError("name", "A name is at most 100 characters.");
    out.name = name;
  }
  if (has("description")) out.description = body.description == null ? null : String(body.description).slice(0, 2000);
  if (!partial || has("trigger")) {
    const t = normalizeTrigger(body?.trigger);
    out.triggerType = t.type;
    out.triggerConfig = t.config;
  }
  if (has("nodes")) {
    if (!Array.isArray(body.nodes) || body.nodes.some((n: any) => !n || typeof n.id !== "string" || typeof n.type !== "string")) {
      throw new AutomationInputError("nodes", "nodes must be a list of { id, type, data }");
    }
    out.nodes = body.nodes;
  }
  if (has("edges")) {
    if (!Array.isArray(body.edges) || body.edges.some((e: any) => !e || typeof e.source !== "string" || typeof e.target !== "string")) {
      throw new AutomationInputError("edges", "edges must be a list of { source, target, sourceHandle? }");
    }
    out.edges = body.edges;
  }
  return out;
}

/**
 * A step's "when the AI employee hands over" (2026-11-29), checked on every save, draft or live: readable, the text
 * capped, and a person who is an active member of this workspace (a department: an active one of it). Throws the
 * first problem as a 422.
 */
async function checkHandoverSettings(tenantId: string, nodes: unknown): Promise<void> {
  const handing = arr(nodes).filter((n: any) => (n?.type === "hand_to_ai" || n?.type === "run_skill") && n?.data?.handover != null);
  if (!handing.length) return;
  const userIds = new Set<string>(), deptIds = new Set<string>();
  for (const n of handing) {
    const issue = handoverIssues(n.data.handover)[0];
    if (issue) throw new AutomationInputError("nodes", issue.message, { code: issue.code, nodeId: n.id, ...(issue.reason ? { reason: issue.reason } : {}) });
    const a = n.data.handover.assign;
    if (a?.kind === "user") userIds.add(a.userId);
    if (a?.kind === "department") deptIds.add(a.departmentId);
  }
  const [users, depts] = await Promise.all([
    userIds.size ? prisma.user.findMany({ where: { tenantId, id: { in: [...userIds] }, kind: "member", isActive: true }, select: { id: true } }) : Promise.resolve([]),
    deptIds.size ? (prisma as any).department.findMany({ where: { tenantId, id: { in: [...deptIds] }, isActive: true }, select: { id: true } }) : Promise.resolve([]),
  ]);
  const okUsers = new Set((users as any[]).map((u) => u.id)), okDepts = new Set((depts as any[]).map((d) => d.id));
  for (const n of handing) {
    const a = n.data.handover.assign;
    if (a?.kind === "user" && !okUsers.has(a.userId)) {
      throw new AutomationInputError("nodes", "The person picked for the hand-over is not an active member of this workspace.", { code: "handover_invalid", nodeId: n.id, reason: "inactive_user" });
    }
    if (a?.kind === "department" && !okDepts.has(a.departmentId)) {
      throw new AutomationInputError("nodes", "The department picked for the hand-over is not an active department of this workspace.", { code: "handover_invalid", nodeId: n.id, reason: "inactive_department" });
    }
  }
}

/**
 * A trigger's chosen accounts (channelAccountIds, 2026-11-29): each one a channel account of this workspace, of a
 * channel the trigger takes. One already saved on this automation stays accepted when it is gone or switched off since
 * (a run simply never matches it). Throws the first problem as a 422 { code: "trigger_invalid", reason }.
 */
async function checkTriggerAccounts(tenantId: string, type: unknown, config: unknown, saved: unknown): Promise<void> {
  const ids: string[] = Array.isArray((config as any)?.channelAccountIds) ? (config as any).channelAccountIds : [];
  if (!ids.length) return;
  const before = new Set<string>(Array.isArray((saved as any)?.channelAccountIds) ? (saved as any).channelAccountIds.map(String) : (saved as any)?.channelAccountId ? [String((saved as any).channelAccountId)] : []);
  const rows = await prisma.channelAccount.findMany({ where: { tenantId, id: { in: ids } }, select: { id: true, channel: true } });
  const byId = new Map(rows.map((r: any) => [String(r.id), String(r.channel)]));
  const field = "trigger.config.channelAccountIds";
  for (const id of ids) {
    const ch = byId.get(id);
    if (!ch) {
      if (before.has(id)) continue;
      throw new AutomationInputError(field, "A chosen account is not one of this workspace's connected channels.", { code: "trigger_invalid", reason: "unknown_account" });
    }
    if (!triggerTakesAccount(type as any, ch)) {
      throw new AutomationInputError(field, "This trigger does not run on one of the chosen accounts' channels.", { code: "trigger_invalid", reason: "unsupported_channel" });
    }
  }
}

/** A new automation starts with its trigger step on the canvas. */
function starterGraph(): { nodes: ANode[]; edges: AEdge[] } {
  return { nodes: [{ id: "trigger", type: "automation_trigger", position: { x: 0, y: 0 }, data: {} }], edges: [] };
}

// ── Static paths before /:id ───────────────────────────────────────────────

router.get("/", CAN_READ, async (req: Request, res: Response) => {
  try {
    const status = typeof req.query.status === "string" ? req.query.status : null;
    const where: any = { tenantId: req.tenantId!, ...AUTOMATION };
    if (status === "live") where.isActive = true;
    if (status === "paused") Object.assign(where, { isActive: false, pausedAt: { not: null } });
    if (status === "draft") Object.assign(where, { isActive: false, pausedAt: null });
    const flows = await prisma.chatbotFlow.findMany({ where, orderBy: { updatedAt: "desc" } });
    res.json({ data: await present(req.tenantId!, flows as any, false) });
  } catch (err) { fail(res, err, "list automations"); }
});

router.get("/catalog", CAN_READ, async (req: Request, res: Response) => {
  try {
    const q = req.query;
    let triggerType: TriggerType | null = null;
    let channel: Channel | null = typeof q.channel === "string" && (CHANNELS as string[]).includes(q.channel) ? (q.channel as Channel) : null;
    let afterNodeType: string | null = null;
    let firstStep = true;
    let onComment = false;
    let cart: { firstSendStepId: string | null; via: Via | null; fallbackStepId: string | null; fallbackVia: Via | null } | null = null;
    if (typeof q.automationId === "string" && q.automationId) {
      const f = await findAutomation(req.tenantId!, q.automationId);
      if (!f) { res.status(404).json({ error: "Automation not found" }); return; }
      triggerType = (TRIGGER_TYPES as readonly string[]).includes(f.triggerType ?? "") ? (f.triggerType as TriggerType) : null;
      channel = channel ?? pathChannelOf({ type: f.triggerType ?? "", config: f.triggerConfig }, arr(f.nodes) as ANode[], arr(f.edges) as AEdge[]);
      if (triggerType === "cart_abandoned") {
        const plan = cartPlanOf(arr(f.nodes) as ANode[], arr(f.edges) as AEdge[]);
        cart = { firstSendStepId: plan.first?.id ?? null, via: plan.via, fallbackStepId: plan.fallback?.id ?? null, fallbackVia: plan.fallbackVia };
      }
      if (typeof q.after === "string" && q.after) {
        const n = arr(f.nodes).find((x: any) => x?.id === q.after);
        afterNodeType = n?.type ?? null;
        firstStep = false;
        // A step added after this one runs on the comment while no Wait for reply came before it.
        // After a step that waits for the reply (a branched buttons step too), the customer is in the DM.
        onComment = triggerType === "comment_received" && !!n && !waitsForReply(n as ANode, arr(f.edges) as AEdge[])
          && beforeFirstWait(arr(f.nodes) as ANode[], arr(f.edges) as AEdge[]).has(n.id);
      } else {
        firstStep = !arr(f.nodes).some((n: any) => n?.type === "automation_trigger") || !triggerType;
      }
    } else if (typeof q.after === "string" && q.after) {
      firstStep = false;
    }
    const { voiceConnected: voice, reach } = await validationCtx(req.tenantId!);
    res.json({ data: catalogFor({ channel, firstStep, triggerType, afterNodeType, onComment, voiceConnected: voice, reach, cart }) });
  } catch (err) { fail(res, err, "read the catalogue"); }
});

router.get("/runs/:runId", CAN_READ, async (req: Request, res: Response) => {
  try {
    const run = await prisma.automationRun.findFirst({
      where: { id: String(req.params.runId), tenantId: req.tenantId! },
      include: { steps: { orderBy: { at: "asc" } } },
    });
    if (!run || !(await runsVisible(req, [run]))[0]) { res.status(404).json({ error: "Run not found" }); return; }
    const [shown] = await presentRuns(req.tenantId!, [run]);
    res.json({ data: { ...shown, steps: (run as any).steps.map((s: any) => ({ nodeId: s.nodeId, nodeType: s.nodeType, status: s.status, branch: s.branch, output: s.output, at: s.at })) } });
  } catch (err) { fail(res, err, "read the run"); }
});

// ── A comment judge proposal: approve or reject (P4 phase 2, Backend-Team agreed 12-14) ───────────────────
// Watch mode logs "AI decides on the comment" as a proposal. Reject is a record only. Approve only ENQUEUES: the
// incoming worker re-checks at approval time (still proposed, Meta's 7-day window, no private reply yet) and acts.
// jobId approve:<run>:<node>, so a double click is one job. OWNER or ADMIN only.
router.post("/runs/:runId/steps/:nodeId/judge", requireRole("OWNER", "ADMIN"), async (req: Request, res: Response) => {
  try {
    const action = String(req.body?.action ?? "");
    if (action !== "approve" && action !== "reject") { res.status(400).json({ error: "action must be approve or reject" }); return; }
    const runId = String(req.params.runId), nodeId = String(req.params.nodeId), tenantId = req.tenantId!;
    const step: any = await prisma.automationRunStep.findFirst({ where: { tenantId, runId, nodeId, nodeType: "ai_comment_judge" } });
    if (!step) { res.status(404).json({ error: "Step not found" }); return; }
    const out = (step.output ?? {}) as Record<string, unknown>;
    if (out.action !== "proposed") { res.status(409).json({ error: "not_proposed", action: out.action ?? null }); return; }
    const by = (req as any).user?.userId ?? null;
    if (action === "reject") {
      const r = await prisma.automationRunStep.updateMany({
        where: { id: step.id, tenantId, output: { path: ["action"], equals: "proposed" } } as any,
        data: { output: { ...out, action: "rejected", rejectedBy: by, rejectedAt: new Date().toISOString() } as any },
      });
      if (!r.count) { res.status(409).json({ error: "not_proposed" }); return; }
      res.json({ data: { action: "rejected" } });
      return;
    }
    await incomingMessageQueue.add("comment-judge-approve", { tenantId, runId, nodeId, by }, {
      jobId: `approve:${runId}:${nodeId}`, attempts: 1, removeOnComplete: { count: 200 }, removeOnFail: { count: 200 },
    });
    res.status(202).json({ data: { action: "approving" } });
  } catch (err) { fail(res, err, "act on the proposal"); }
});

// ── One automation ─────────────────────────────────────────────────────────

router.get("/:id", CAN_READ, async (req: Request, res: Response) => {
  try {
    const f = await findAutomation(req.tenantId!, String(req.params.id));
    if (!f) { res.status(404).json({ error: "Automation not found" }); return; }
    res.json({ data: (await present(req.tenantId!, [f], true))[0] });
  } catch (err) { fail(res, err, "read the automation"); }
});

router.post(
  "/",
  CAN_WRITE,
  requireEntitlement("communication.automations"),
  requireCapacity("limit:workflows", workflowsTowardLimit),
  async (req: Request, res: Response) => {
    try {
      const data = editable(req.body, false);
      if (data.nodes) await checkHandoverSettings(req.tenantId!, data.nodes);
      await checkTriggerAccounts(req.tenantId!, data.triggerType, data.triggerConfig, null);
      const graph = starterGraph();
      const flow = await prisma.chatbotFlow.create({
        data: {
          tenantId: req.tenantId!, ...(data as any),
          nodes: (data.nodes as any) ?? graph.nodes, edges: (data.edges as any) ?? graph.edges,
          isActive: false, // a new automation is always a draft
        },
      });
      res.status(201).json({ data: (await present(req.tenantId!, [flow as any], true))[0] });
    } catch (err) { fail(res, err, "create the automation"); }
  },
);

router.put("/:id", CAN_WRITE, async (req: Request, res: Response) => {
  try {
    const existing = await findAutomation(req.tenantId!, String(req.params.id));
    if (!existing) { res.status(404).json({ error: "Automation not found" }); return; }
    const expected = req.body?.expectedUpdatedAt;
    if (expected && new Date(expected).getTime() !== new Date(existing.updatedAt).getTime()) {
      res.status(409).json({ error: "stale_version_conflict: this automation changed since you opened it; reload before saving." });
      return;
    }
    const data = editable(req.body, true);
    if (data.nodes) await checkHandoverSettings(req.tenantId!, data.nodes);
    if (data.triggerConfig !== undefined) await checkTriggerAccounts(req.tenantId!, data.triggerType ?? existing.triggerType, data.triggerConfig, existing.triggerConfig);
    if (isSetupRoute(existing.triggerConfig)) {
      // The setup route stays the "New conversation" route, and keeps its marker
      // (normalizeTrigger rebuilds the config without it).
      if (data.triggerType !== undefined && data.triggerType !== ROUTING_TRIGGER) {
        res.status(422).json({ error: "The setup route always starts on a new conversation.", code: "setup_route_trigger_fixed" });
        return;
      }
      if (data.triggerConfig !== undefined) data.triggerConfig = { ...((data.triggerConfig as any) ?? {}), origin: SETUP_ORIGIN };
    }
    // A live automation stays live only if the new version can go live.
    if (existing.isActive) {
      const next = { ...existing, ...data } as FlowRow;
      const { errors, warnings } = validateAutomation(
        { type: next.triggerType ?? "", config: next.triggerConfig }, arr(next.nodes), arr(next.edges),
        await validationCtx(req.tenantId!),
      );
      if (errors.length) { res.status(422).json({ error: "validation_failed", errors, warnings }); return; }
    }
    const flow = await prisma.chatbotFlow.update({ where: { id: existing.id }, data: data as any });
    res.json({ data: (await present(req.tenantId!, [flow as any], true))[0] });
  } catch (err) { fail(res, err, "update the automation"); }
});

router.post("/:id/validate", CAN_READ, async (req: Request, res: Response) => {
  try {
    const existing = await findAutomation(req.tenantId!, String(req.params.id));
    if (!existing) { res.status(404).json({ error: "Automation not found" }); return; }
    const trigger = req.body?.trigger ? normalizeTrigger(req.body.trigger) : { type: existing.triggerType ?? "", config: existing.triggerConfig };
    const nodes = Array.isArray(req.body?.nodes) ? req.body.nodes : arr(existing.nodes);
    const edges = Array.isArray(req.body?.edges) ? req.body.edges : arr(existing.edges);
    const result = validateAutomation(trigger, nodes, edges, await validationCtx(req.tenantId!));
    // The chosen accounts, as a save checks them: reported on the trigger.
    try { await checkTriggerAccounts(req.tenantId!, trigger.type, trigger.config, existing.triggerConfig); } catch (err) {
      if (!(err instanceof AutomationInputError)) throw err;
      const trig = arr(nodes).find((n: any) => n?.type === "automation_trigger");
      result.errors.push({ severity: "error", code: err.detail.code ?? "trigger_invalid", ...(trig?.id ? { nodeId: trig.id } : {}), message: err.message, ...(err.detail.reason ? { reason: err.detail.reason } : {}) } as any);
    }
    res.json(result);
  } catch (err) { fail(res, err, "validate the automation"); }
});

router.post("/:id/activate", CAN_PUBLISH, async (req: Request, res: Response) => {
  try {
    const existing = await findAutomation(req.tenantId!, String(req.params.id));
    if (!existing) { res.status(404).json({ error: "Automation not found" }); return; }
    const { errors, warnings } = validateAutomation(
      { type: existing.triggerType ?? "", config: existing.triggerConfig }, arr(existing.nodes), arr(existing.edges),
      await validationCtx(req.tenantId!),
    );
    if (errors.length) { res.status(422).json({ error: "validation_failed", errors, warnings }); return; }
    const flow = await prisma.chatbotFlow.update({
      where: { id: existing.id },
      data: { isActive: true, activatedAt: new Date(), activatedBy: (req as any).user?.userId ?? null, pausedAt: null, pausedBy: null },
    });
    res.json({ data: (await present(req.tenantId!, [flow as any], true))[0], warnings });
  } catch (err) { fail(res, err, "activate the automation"); }
});

router.post("/:id/pause", CAN_PUBLISH, async (req: Request, res: Response) => {
  try {
    const existing = await findAutomation(req.tenantId!, String(req.params.id));
    if (!existing) { res.status(404).json({ error: "Automation not found" }); return; }
    const flow = await prisma.chatbotFlow.update({
      where: { id: existing.id },
      data: { isActive: false, pausedAt: new Date(), pausedBy: (req as any).user?.userId ?? null },
    });
    res.json({ data: (await present(req.tenantId!, [flow as any], true))[0] });
  } catch (err) { fail(res, err, "pause the automation"); }
});

router.delete("/:id", CAN_WRITE, async (req: Request, res: Response) => {
  try {
    const existing = await findAutomation(req.tenantId!, String(req.params.id));
    if (!existing) { res.status(404).json({ error: "Automation not found" }); return; }
    // Omer, 2026-11-02: the setup route can be paused, not deleted. Without it
    // no one answers a new conversation.
    if (isSetupRoute(existing.triggerConfig)) {
      res.status(422).json({ error: "The setup route can be paused but not deleted.", code: "setup_route_required" });
      return;
    }
    // A conversation parked on one of its runs is released, not left on a dead cursor.
    const runIds = (await prisma.automationRun.findMany({ where: { tenantId: req.tenantId!, flowId: existing.id, status: "waiting" }, select: { id: true } })).map((r: any) => r.id);
    if (runIds.length) {
      await prisma.conversation.updateMany({
        where: { tenantId: req.tenantId!, automationRunId: { in: runIds } },
        data: { automationRunId: null, chatbotNodeId: null, chatbotFlowId: null },
      });
    }
    await prisma.chatbotFlow.delete({ where: { id: existing.id } });
    res.json({ success: true });
  } catch (err) { fail(res, err, "delete the automation"); }
});

// ── Run log ────────────────────────────────────────────────────────────────

/** Which of these runs the viewer may see (a run in a conversation they may not see is hidden). */
async function runsVisible(req: Request, runs: Array<{ conversationId: string | null }>): Promise<boolean[]> {
  const clause = visibilityClause(viewerOf(req));
  if (!clause) return runs.map(() => true);
  const ids = [...new Set(runs.map((r) => r.conversationId).filter((x): x is string => !!x))];
  const visible = ids.length
    ? new Set((await prisma.conversation.findMany({ where: { tenantId: req.tenantId!, id: { in: ids }, OR: clause }, select: { id: true } })).map((c: any) => c.id))
    : new Set<string>();
  return runs.map((r) => !r.conversationId || visible.has(r.conversationId));
}

async function presentRuns(tenantId: string, runs: any[]) {
  const contactIds = [...new Set(runs.map((r) => r.contactId).filter(Boolean))] as string[];
  const contacts = contactIds.length
    ? await prisma.contact.findMany({ where: { tenantId, id: { in: contactIds } }, select: { id: true, displayName: true } })
    : [];
  const nameBy = new Map((contacts as any[]).map((c) => [c.id, c.displayName ?? null]));
  return runs.map((r) => ({
    id: r.id, automationId: r.flowId, triggerType: r.triggerType, status: r.status,
    conversationId: r.conversationId ?? null,
    contact: r.contactId ? { id: r.contactId, name: nameBy.get(r.contactId) ?? null } : null,
    startedAt: r.startedAt, endedAt: r.endedAt ?? null, error: r.error ?? null,
    answeredInbound: !!r.answeredInbound,
  }));
}

router.get("/:id/runs", CAN_READ, async (req: Request, res: Response) => {
  try {
    const f = await findAutomation(req.tenantId!, String(req.params.id));
    if (!f) { res.status(404).json({ error: "Automation not found" }); return; }
    const take = Math.min(Math.max(Number(req.query.limit) || 20, 1), 100);
    const cursor = typeof req.query.cursor === "string" && req.query.cursor ? req.query.cursor : null;
    const status = typeof req.query.status === "string" && req.query.status ? req.query.status : null;
    const rows = await prisma.automationRun.findMany({
      where: { tenantId: req.tenantId!, flowId: f.id, ...(status ? { status } : {}) },
      orderBy: [{ startedAt: "desc" }, { id: "desc" }],
      take: take + 1,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    // hasMore and the cursor come from the raw page, BEFORE hiding rows the
    // viewer may not see: filtering first would end paging early.
    const hasMore = rows.length > take;
    const page = hasMore ? rows.slice(0, take) : rows;
    const ok = await runsVisible(req, page as any);
    res.json({
      data: await presentRuns(req.tenantId!, page.filter((_, i) => ok[i])),
      nextCursor: hasMore ? (page[page.length - 1] as any).id : null,
    });
  } catch (err) { fail(res, err, "list runs"); }
});

router.get("/:id/node-stats", CAN_READ, async (req: Request, res: Response) => {
  try {
    const f = await findAutomation(req.tenantId!, String(req.params.id));
    if (!f) { res.status(404).json({ error: "Automation not found" }); return; }
    const days = Math.min(Math.max(Number(req.query.days) || 7, 1), 90);
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    const rows = await prisma.automationRunStep.groupBy({
      by: ["nodeId", "status", "branch"],
      where: { tenantId: req.tenantId!, run: { flowId: f.id }, at: { gte: since } },
      _count: { _all: true },
    });
    const out: Record<string, { reached: number; failed: number; branches: Record<string, number> }> = {};
    for (const r of rows as any[]) {
      const s = (out[r.nodeId] ??= { reached: 0, failed: 0, branches: {} });
      const n = r._count._all as number;
      if (r.status !== "waiting") s.reached += n; // a waiting step is completed by a later row
      if (r.status === "failed") s.failed += n;
      if (r.branch) s.branches[r.branch] = (s.branches[r.branch] ?? 0) + n;
    }
    res.json({ data: out, days });
  } catch (err) { fail(res, err, "read node stats"); }
});

export default router;
