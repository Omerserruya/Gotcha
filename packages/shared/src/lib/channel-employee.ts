/**
 * The AI employee a conversation on a channel belongs to, read from the routing the runtime uses (2026-11-26, prod
 * Alea: 9 of 28 WhatsApp conversations had no employee, most opened from the business's own phone or taken by a person
 * before any AI turn, and "return to the AI" could never hand them back).
 *
 * The same rules as the flow executor and ai's employee-reach.service (which shows them on the screens):
 *   1. an active "New conversation" automation for the channel (its own first, then one for every channel) decides;
 *      else the playbook (FlowCanvas): the channel_entry for the channel, else the first one, else a start node;
 *   2. from there, the single path while it does not branch: the first route to an employee is the channel's employee.
 *      A branch first (a condition, hours, a department choice) decides nothing here.
 * Then, when the routing names nobody: the active employee of the conversation's department when there is exactly one,
 * else the workspace's only active employee. Null when none of these does.
 */
import { prisma } from "./prisma";

/** A step that hands the conversation to an employee: a playbook route, or an automation's "hand to AI". */
export function employeeOfNode(n: any): string | null {
  if (n?.type === "hand_to_ai") return n?.data?.aiAgentId ? String(n.data.aiAgentId) : null;
  if (n?.type === "channel_entry" || n?.type === "automation_trigger") return null;
  return (n?.data?.routeType ?? "agent") === "agent" && n?.data?.targetId ? String(n.data.targetId) : null;
}

/** The node an inbound on `channel` enters the playbook at (the flow executor's rule, keyword triggers aside). */
export function playbookEntryFor(nodes: any[], channel: string): any | null {
  const entries = (nodes ?? []).filter((n) => n?.type === "channel_entry");
  return entries.find((n) => String(n?.data?.channelType ?? "").toLowerCase() === String(channel ?? "").toLowerCase())
    ?? entries[0]
    ?? (nodes ?? []).find((n) => n?.type === "start")
    ?? null;
}

/** The employee the single path from `entryId` reaches before any branch, or null. */
export function employeeOnSinglePath(entryId: string, nodes: any[], edges: any[]): string | null {
  const byId = new Map((nodes ?? []).map((n) => [n?.id, n]));
  const out = (id: string) => (edges ?? []).filter((e) => e?.source === id).map((e) => e.target);
  let cur: string | undefined = entryId;
  const seen = new Set<string>();
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    if (cur !== entryId) {
      const who = employeeOfNode(byId.get(cur));
      if (who) return who;
    }
    const next = out(cur);
    if (next.length !== 1) return null;
    cur = next[0];
  }
  return null;
}

export interface ChannelAutomation { channels: string[]; nodes: any[]; edges: any[] }

/** The automation that routes a new conversation on this channel: its own first, then one for every channel. */
export function automationForChannel(autos: ChannelAutomation[], channel: string): ChannelAutomation | null {
  const ch = String(channel ?? "").toUpperCase();
  return autos.find((a) => a.channels.includes(ch)) ?? autos.find((a) => a.channels.length === 0) ?? null;
}

/** The routing's own answer for a channel, from the rows (pure). */
export function routedEmployee(channel: string, canvas: { nodes: any[]; edges: any[] } | null, autos: ChannelAutomation[]): string | null {
  const auto = automationForChannel(autos, channel);
  if (auto) {
    const trigger = auto.nodes.find((n) => n?.type === "automation_trigger") ?? auto.nodes[0];
    return trigger ? employeeOnSinglePath(String(trigger.id), auto.nodes, auto.edges) : null;
  }
  const nodes = canvas?.nodes ?? [];
  const entry = playbookEntryFor(nodes, channel);
  return entry ? employeeOnSinglePath(String(entry.id), nodes, canvas?.edges ?? []) : null;
}

export interface ChannelEmployee { aiAgentId: string; via: "routing" | "department" | "only_employee" }

export async function employeeForChannel(tenantId: string, channel: string, departmentId: string | null = null, db: any = prisma): Promise<ChannelEmployee | null> {
  const [canvas, autos, active] = await Promise.all([
    db.flowCanvas.findUnique({ where: { tenantId }, select: { nodes: true, edges: true } }).catch(() => null),
    db.chatbotFlow.findMany({
      where: { tenantId, isActive: true, triggerType: "conversation_started" },
      orderBy: { activatedAt: "asc" },
      select: { triggerConfig: true, nodes: true, edges: true },
    }).catch(() => []),
    db.aIAgent.findMany({ where: { tenantId, status: "ACTIVE" }, select: { id: true, departmentId: true } }),
  ]);
  const activeIds = new Set((active as any[]).map((a) => String(a.id)));
  const rows: ChannelAutomation[] = (autos as any[]).map((r) => ({
    channels: Array.isArray(r?.triggerConfig?.channels) ? r.triggerConfig.channels.map((c: unknown) => String(c).toUpperCase()) : [],
    nodes: Array.isArray(r?.nodes) ? r.nodes : [],
    edges: Array.isArray(r?.edges) ? r.edges : [],
  }));
  const routed = routedEmployee(channel, canvas ? { nodes: Array.isArray(canvas.nodes) ? canvas.nodes : [], edges: Array.isArray(canvas.edges) ? canvas.edges : [] } : null, rows);
  if (routed && activeIds.has(routed)) return { aiAgentId: routed, via: "routing" };
  if (departmentId) {
    const inDept = (active as any[]).filter((a) => a.departmentId === departmentId);
    if (inDept.length === 1) return { aiAgentId: String(inDept[0].id), via: "department" };
  }
  if ((active as any[]).length === 1) return { aiAgentId: String((active as any[])[0].id), via: "only_employee" };
  return null;
}
