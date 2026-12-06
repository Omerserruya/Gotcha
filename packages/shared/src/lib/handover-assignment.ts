/**
 * What happens when the AI hands a conversation to a person (2026-11-26, Omer via support, NE'A: 11 hand-overs in 30
 * days, 7 claimed by hand later, 4 never). A HandoverPolicy of three parts, each inherited separately:
 *   assign        a person, a department (its own distribution), or nobody (the queue, today's behavior);
 *   notify        in-app/push, email, a chosen person's WhatsApp (stage 2: carried on the hand-over's event);
 *   firstMessage  the owner's own text, sent as the assigned person right after the hand-over line.
 * Three levels, the most specific source of the customer first (the Supervisor for Omer, 2026-11-26): the channel
 * account (a WhatsApp number), then the AI employee, then the workspace default. A null part inherits from the next.
 * Stored as durable settings (no migration): HANDOVER_ASSIGN_KEY holds { default, channels }, and
 * `agent:<id>:handover` an employee's policy, as `department:<id>:sla` does for SLA.
 * Instead of all three (2026-11-29, Omer: ONE place, the automation step): the policy on the automation step that
 * handed the conversation to this AI employee, `data.handover` on its hand_to_ai (or run_skill) node, alone. The three
 * stored levels are only a fallback for a conversation no step handed over. The step leaves
 * a pointer to itself in the conversation's flow variables (HANDED_BY_VAR), read at the hand-over, so the node's
 * current settings apply, also when the AI hands over on its very first turn. A per-channel difference is the
 * automation's own channel scope.
 *
 * Applied only to the AI's own hand-over (the reply engine, v2 and v3). A conversation already assigned stays its
 * person's. A person who is not an active member, or a department that is gone or inactive, is no target: the
 * hand-over goes as with "none", which keeps a one-member workspace's auto-assign. A department uses its own
 * distribution, as a transfer to it does (conversation.service transferToDepartment): a ROUND_ROBIN department gives it
 * to its least-busy active member; any other waits unassigned in its queue.
 */
import { prisma } from "./prisma";
import { readDurableSetting } from "./durable-settings";
import { assignSoleMemberOnHandoff } from "./sole-member";

export const HANDOVER_ASSIGN_KEY = "handoverAssignment";
export const employeeHandoverKey = (aiAgentId: string) => `agent:${aiAgentId}:handover`;
export const FIRST_MESSAGE_MAX = 1000;
/** The step's own hand-over line (2026-11-29, Omer): at most this many characters. */
export const HANDOVER_MESSAGE_MAX = 500;

export type HandoverTarget = { kind: "user"; userId: string } | { kind: "department"; departmentId: string } | { kind: "none" };
export interface HandoverNotify { inApp: boolean; email: boolean; whatsapp: { userId: string } | null }
export interface HandoverFirstMessage { enabled: boolean; text: string }
/**
 * Outside the business hours (2026-11-29, Omer): "handover" hands over and alerts the team now (the default, today's
 * behaviour); "defer" hands over the same way but holds the team's alert until the next opening (deferred-alert.ts).
 * The automation step's only: absent, or from any other level, is "handover".
 */
export type OutsideHours = "handover" | "defer";
/**
 * The hand-over message (2026-11-29, Omer): the line the customer gets at the hand-over, in place of the generated one,
 * sent as written. The automation step's only; absent or blank is the generated line, as before. Outside the business
 * hours the fixed outside-hours line still follows it.
 */
export interface HandoverPolicy { assign: HandoverTarget | null; notify: HandoverNotify | null; firstMessage: HandoverFirstMessage | null; outsideHours?: OutsideHours | null; handoverMessage?: string | null }
export interface WorkspaceHandover { default: HandoverPolicy; channels: Array<{ channelAccountId: string; policy: HandoverPolicy | null }> }
/** The parts inherited level by level (outsideHours is the step's own, resolved apart). */
export type PolicyPart = "assign" | "notify" | "firstMessage";
export const POLICY_PARTS: PolicyPart[] = ["assign", "notify", "firstMessage"];
export const EMPTY_POLICY: HandoverPolicy = { assign: null, notify: null, firstMessage: null };
export const NO_TARGET: HandoverTarget = { kind: "none" };
/** When nothing is set anywhere: the queue, today's notifications, no first message. */
export const BUILTIN_POLICY: { assign: HandoverTarget; notify: HandoverNotify | null; firstMessage: HandoverFirstMessage | null } = { assign: NO_TARGET, notify: null, firstMessage: null };

/** The placeholders, stored language-neutral; the Hebrew and snake-case forms are accepted on the way in. */
export function normalizeTokens(text: string): string {
  return String(text ?? "")
    .replace(/\{\s*(?:שם\s+הנציג|שם\s+הנציגה|agent_name|agentName)\s*\}/g, "{agentName}")
    .replace(/\{\s*(?:שם\s+העסק|business_name|businessName)\s*\}/g, "{businessName}");
}
export function renderFirstMessage(text: string, v: { agentName: string; businessName: string }): string {
  return normalizeTokens(text).replace(/\{agentName\}/g, v.agentName).replace(/\{businessName\}/g, v.businessName).trim();
}

export function parseTarget(raw: unknown): HandoverTarget | null {
  const r = raw as any;
  if (!r || typeof r !== "object") return null;
  if (r.kind === "user" && typeof r.userId === "string" && r.userId) return { kind: "user", userId: r.userId };
  if (r.kind === "department" && typeof r.departmentId === "string" && r.departmentId) return { kind: "department", departmentId: r.departmentId };
  if (r.kind === "none") return NO_TARGET;
  return null;
}
export function parseNotify(raw: unknown): HandoverNotify | null {
  const r = raw as any;
  if (!r || typeof r !== "object") return null;
  const wa = r.whatsapp && typeof r.whatsapp === "object" && typeof r.whatsapp.userId === "string" && r.whatsapp.userId ? { userId: String(r.whatsapp.userId) } : null;
  return { inApp: r.inApp !== false, email: r.email === true, whatsapp: wa };
}
export function parseFirstMessage(raw: unknown): HandoverFirstMessage | null {
  const r = raw as any;
  if (!r || typeof r !== "object") return null;
  return { enabled: r.enabled === true, text: normalizeTokens(String(r.text ?? "")).slice(0, FIRST_MESSAGE_MAX) };
}
export function parseHandoverMessage(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const t = raw.trim();
  return t ? t.slice(0, HANDOVER_MESSAGE_MAX) : null;
}
export function parsePolicy(raw: unknown): HandoverPolicy | null {
  const r = raw as any;
  if (!r || typeof r !== "object") return null;
  const outsideHours: OutsideHours | null = r.outsideHours === "defer" ? "defer" : r.outsideHours === "handover" ? "handover" : null;
  const handoverMessage = parseHandoverMessage(r.handoverMessage);
  return { assign: parseTarget(r.assign), notify: parseNotify(r.notify), firstMessage: parseFirstMessage(r.firstMessage), ...(outsideHours ? { outsideHours } : {}), ...(handoverMessage ? { handoverMessage } : {}) };
}
const parseJson = (raw: string | null | undefined) => { try { return raw ? JSON.parse(raw) : null; } catch { return null; } };
export function parseWorkspaceHandover(raw: string | null | undefined): WorkspaceHandover {
  const v = parseJson(raw);
  const channels = Array.isArray(v?.channels)
    ? v.channels.filter((c: any) => c && typeof c.channelAccountId === "string" && c.channelAccountId).map((c: any) => ({ channelAccountId: String(c.channelAccountId), policy: parsePolicy(c.policy) }))
    : [];
  return { default: parsePolicy(v?.default) ?? { ...EMPTY_POLICY }, channels };
}

/** The automation step that handed this conversation to an AI employee (in Conversation.flowVariables). */
export const HANDED_BY_VAR = "__handedBy";
export interface HandedBy { flowId: string; nodeId: string; aiAgentId: string }
const HANDING_NODES = new Set(["hand_to_ai", "run_skill"]);
export function parseHandedBy(vars: unknown): HandedBy | null {
  const h = vars && typeof vars === "object" ? (vars as any)[HANDED_BY_VAR] : null;
  if (!h || typeof h !== "object") return null;
  const ok = (v: unknown) => typeof v === "string" && v.length > 0;
  return ok(h.flowId) && ok(h.nodeId) && ok(h.aiAgentId) ? { flowId: h.flowId, nodeId: h.nodeId, aiAgentId: h.aiAgentId } : null;
}

/**
 * The policy on the node that handed this conversation to this AI employee (empty parts when it sets none), or null:
 * no pointer, another employee has it since, or the automation or the node is gone. Never throws.
 */
export async function automationPolicyFor(tenantId: string, conversationId: string, aiAgentId: string | null | undefined, db: any = prisma): Promise<HandoverPolicy | null> {
  if (!aiAgentId) return null;
  try {
    const conv = await db.conversation.findFirst({ where: { id: conversationId, tenantId }, select: { flowVariables: true } });
    const by = parseHandedBy(conv?.flowVariables);
    if (!by || by.aiAgentId !== aiAgentId) return null;
    const flow = await db.chatbotFlow.findFirst({ where: { id: by.flowId, tenantId }, select: { nodes: true } });
    const node = Array.isArray(flow?.nodes) ? (flow.nodes as any[]).find((n) => n?.id === by.nodeId) : null;
    if (!node || !HANDING_NODES.has(node.type)) return null;
    // The step decides alone (Omer, 2026-11-29: one place, the automation step): what it leaves unset is the
    // built-in (the team's queue, no first message), never a setting kept elsewhere.
    return parsePolicy(node.data?.handover) ?? { ...EMPTY_POLICY };
  } catch (err: any) {
    console.warn(`[handover-assign] node policy unreadable conv=${conversationId}: ${err?.message ?? err}`);
    return null;
  }
}

/** The hand-over line the step that handed this conversation over sets, or null (the generated line). Never throws. */
export async function handoverMessageFor(tenantId: string, conversationId: string, aiAgentId: string | null | undefined, db: any = prisma): Promise<string | null> {
  return (await automationPolicyFor(tenantId, conversationId, aiAgentId, db))?.handoverMessage ?? null;
}

export type PartSource = "automation" | "channel" | "employee" | "workspace" | "none";
export interface ResolvedPolicy {
  /** The step's own choice for a closed business; "handover" unless the step says "defer". */
  outsideHours: OutsideHours;
  assign: { value: HandoverTarget; from: PartSource };
  notify: { value: HandoverNotify | null; from: PartSource };
  firstMessage: { value: HandoverFirstMessage | null; from: PartSource };
}

/** Field by field: the automation step's, else the number's, else the employee's, else the workspace's, else the built-in (pure). */
export function resolvePolicy(levels: { automation?: HandoverPolicy | null; channel?: HandoverPolicy | null; employee?: HandoverPolicy | null; workspace?: HandoverPolicy | null }): ResolvedPolicy {
  const order: Array<[PartSource, HandoverPolicy | null | undefined]> = [["automation", levels.automation], ["channel", levels.channel], ["employee", levels.employee], ["workspace", levels.workspace]];
  const pick = <K extends PolicyPart>(part: K): { value: any; from: PartSource } => {
    for (const [from, p] of order) if (p && p[part] != null) return { value: p[part], from };
    return { value: BUILTIN_POLICY[part], from: "none" };
  };
  return { outsideHours: levels.automation?.outsideHours === "defer" ? "defer" : "handover", assign: pick("assign"), notify: pick("notify"), firstMessage: pick("firstMessage") };
}

/** The policy for a hand-over by this employee on this number (and, given the conversation, its automation step). */
export async function policyFor(tenantId: string, aiAgentId: string | null | undefined, channelAccountId: string | null | undefined, conversationId: string | null = null, db: any = prisma): Promise<ResolvedPolicy> {
  const [ws, emp, automation] = await Promise.all([
    readDurableSetting(tenantId, HANDOVER_ASSIGN_KEY).catch(() => null),
    aiAgentId ? readDurableSetting(tenantId, employeeHandoverKey(aiAgentId)).catch(() => null) : Promise.resolve(null),
    conversationId ? automationPolicyFor(tenantId, conversationId, aiAgentId, db) : Promise.resolve(null),
  ]);
  // Handed over by an automation step: that step only. The stored levels are a silent fallback for a conversation no
  // step handed over (routed before the pointer existed, or by the playbook).
  if (automation) return resolvePolicy({ automation });
  const workspace = parseWorkspaceHandover(ws);
  const channel = channelAccountId ? workspace.channels.find((c) => c.channelAccountId === channelAccountId)?.policy ?? null : null;
  return resolvePolicy({ channel, employee: parsePolicy(parseJson(emp)), workspace: workspace.default });
}

export interface HandoverAssignment {
  /** Whom it was assigned to, or null (in a queue). */
  assignedAgentId: string | null;
  /** The department set on the conversation, when the target was one. */
  departmentId: string | null;
  via: "user" | "department" | "sole_member" | "none";
  /** The resolved policy, for the caller's first message (and, stage 2, notify). */
  policy: ResolvedPolicy | null;
}

/**
 * After the AI handed a conversation to a person: assign it as the policy says. Never throws (the hand-over stands).
 * Only a conversation nobody is assigned to, never a test or sandbox one; WAITING becomes OPEN when someone has it.
 */
export async function assignOnAiHandover(tenantId: string, conversationId: string, aiAgentId: string | null | undefined, db: any = prisma): Promise<HandoverAssignment> {
  const none: HandoverAssignment = { assignedAgentId: null, departmentId: null, via: "none", policy: null };
  try {
    const conv = await db.conversation.findFirst({
      where: { id: conversationId, tenantId },
      select: { id: true, channelAccountId: true, assignedAgentId: true, isTest: true, customerExternalId: true },
    });
    if (!conv || conv.isTest || String(conv.customerExternalId ?? "").startsWith("sandbox:")) return none;
    const policy = await policyFor(tenantId, aiAgentId ?? null, conv.channelAccountId, conversationId, db);
    if (conv.assignedAgentId) return { assignedAgentId: conv.assignedAgentId, departmentId: null, via: "none", policy };
    // The account's handler, an active member, wins over the step's assign and every stored level (2026-11-29).
    const handler = await activeChannelHandler(tenantId, conv.channelAccountId, db);
    const target: HandoverTarget = handler ? { kind: "user", userId: handler } : policy.assign.value;

    if (target.kind === "user") {
      const user = await db.user.findFirst({ where: { id: target.userId, tenantId, kind: "member", isActive: true }, select: { id: true } });
      if (user && (await assignTo(db, tenantId, conversationId, user.id, null))) return { assignedAgentId: user.id, departmentId: null, via: "user", policy };
    } else if (target.kind === "department") {
      const dept = await db.department.findFirst({
        where: { id: target.departmentId, tenantId, isActive: true },
        select: {
          id: true, queueMode: true,
          members: { select: { userId: true, user: { select: { id: true, isActive: true, kind: true, _count: { select: { conversations: { where: { status: { not: "CLOSED" } } } } } } } } },
        },
      });
      if (dept) {
        let pick: string | null = null;
        if (dept.queueMode === "ROUND_ROBIN") {
          const active = (dept.members ?? []).filter((m: any) => m.user?.isActive && (m.user?.kind ?? "member") === "member");
          active.sort((a: any, b: any) => (a.user._count?.conversations ?? 0) - (b.user._count?.conversations ?? 0));
          pick = active[0]?.userId ?? null;
        }
        if (pick && (await assignTo(db, tenantId, conversationId, pick, dept.id))) return { assignedAgentId: pick, departmentId: dept.id, via: "department", policy };
        // Its queue: the department is set, nobody is assigned, it waits.
        await db.conversation.updateMany({ where: { id: conversationId, tenantId, assignedAgentId: null }, data: { departmentId: dept.id } });
        return { assignedAgentId: null, departmentId: dept.id, via: "department", policy };
      }
    }
    // None set, or a target that is gone: today's behavior.
    const sole = await assignSoleMemberOnHandoff(tenantId, conversationId, db);
    return sole ? { assignedAgentId: sole, departmentId: null, via: "sole_member", policy } : { ...none, policy };
  } catch (err: any) {
    console.warn(`[handover-assign] conv=${conversationId}: ${err?.message ?? err}`);
    return none;
  }
}

/**
 * The channel account's handler (ChannelAccount.handlerUserId, 2026-11-29) when that is an active member of this
 * workspace, else null (no handler, or one who is gone or inactive: ignored). Never throws.
 */
export async function activeChannelHandler(tenantId: string, channelAccountId: string | null | undefined, db: any = prisma): Promise<string | null> {
  if (!channelAccountId) return null;
  try {
    const account = await db.channelAccount.findFirst({ where: { id: channelAccountId, tenantId }, select: { handlerUserId: true } });
    if (!account?.handlerUserId) return null;
    const user = await db.user.findFirst({ where: { id: account.handlerUserId, tenantId, kind: "member", isActive: true }, select: { id: true } });
    return user?.id ?? null;
  } catch (err: any) {
    console.warn(`[handover-assign] handler unreadable account=${channelAccountId}: ${err?.message ?? err}`);
    return null;
  }
}

/**
 * After an AI hand-over that automations handled and left with nobody assigned: the account's active handler gets
 * it (as assignOnAiHandover gives it). Returns whom it assigned, or null. Never moves an assigned conversation.
 */
export async function assignChannelHandler(tenantId: string, conversationId: string, db: any = prisma): Promise<string | null> {
  try {
    const conv = await db.conversation.findFirst({ where: { id: conversationId, tenantId }, select: { channelAccountId: true, assignedAgentId: true, isTest: true, customerExternalId: true } });
    if (!conv || conv.assignedAgentId || conv.isTest || String(conv.customerExternalId ?? "").startsWith("sandbox:")) return null;
    const handler = await activeChannelHandler(tenantId, conv.channelAccountId, db);
    return handler && (await assignTo(db, tenantId, conversationId, handler, null)) ? handler : null;
  } catch (err: any) {
    console.warn(`[handover-assign] handler assign conv=${conversationId}: ${err?.message ?? err}`);
    return null;
  }
}

/**
 * A department's own distribution, for the automation's "assign to a team" (2026-11-26): its least-busy active member
 * when it is ROUND_ROBIN (assigned, OPEN), else nobody (its queue). Returns whom it assigned, or null.
 */
export async function assignToDepartment(tenantId: string, conversationId: string, departmentId: string, db: any = prisma): Promise<string | null> {
  const dept = await db.department.findFirst({
    where: { id: departmentId, tenantId, isActive: true },
    select: { id: true, queueMode: true, members: { select: { userId: true, user: { select: { id: true, isActive: true, kind: true, _count: { select: { conversations: { where: { status: { not: "CLOSED" } } } } } } } } } },
  });
  if (!dept || dept.queueMode !== "ROUND_ROBIN") return null;
  const active = (dept.members ?? []).filter((m: any) => m.user?.isActive && (m.user?.kind ?? "member") === "member");
  active.sort((a: any, b: any) => (a.user._count?.conversations ?? 0) - (b.user._count?.conversations ?? 0));
  const pick = active[0]?.userId ?? null;
  return pick && (await assignTo(db, tenantId, conversationId, pick, dept.id)) ? pick : null;
}

async function assignTo(db: any, tenantId: string, conversationId: string, userId: string, departmentId: string | null): Promise<boolean> {
  const r = await db.conversation.updateMany({
    where: { id: conversationId, tenantId, assignedAgentId: null },
    data: { assignedAgentId: userId, ...(departmentId ? { departmentId } : {}) },
  });
  if (!r.count) return false;
  await db.conversation.updateMany({ where: { id: conversationId, tenantId, status: "WAITING" }, data: { status: "OPEN" } });
  console.log(`[handover-assign] conv=${conversationId} user=${userId}${departmentId ? ` department=${departmentId}` : ""}`);
  return true;
}
