/**
 * The channel handler (2026-11-29): a channel account can name one workspace member as its handler.
 *   - visibility: its conversations are that member's alone (and an assignee's own); admins see all by default and
 *     not with CHANNEL_HANDLER_HIDES_FROM_ADMINS=1; the owner, SYSTEM_ADMIN and support mode always see all;
 *   - the AI's hand-over: an active handler is assigned, over the step's assign and every stored level; the step's
 *     first message still applies; an inactive or gone handler is ignored; an assigned conversation never moves.
 * The rule is run against rows by a small evaluator of the Prisma where shapes it emits (equality, a to-one
 * relation, some / none, OR), so what is tested is the clause itself, not a restatement of it.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const H = vi.hoisted(() => ({ settings: {} as Record<string, string>, convs: [] as any[], users: [] as any[], accounts: [] as any[], updates: [] as any[], flows: [] as any[] }));
vi.mock("../lib/durable-settings", () => ({ readDurableSetting: async (_t: string, k: string) => H.settings[k] ?? null }));
vi.mock("../lib/prisma", () => ({ prisma: {} }));

import { visibilityClause, CHANNEL_HANDLER_HIDES_FROM_ADMINS_ENV, type Viewer } from "../lib/conversation-visibility-rule";
import { waitingForPersonClause, handlerQueueClause } from "../lib/conversation-queue";
import { assignOnAiHandover, assignChannelHandler, activeChannelHandler, HANDED_BY_VAR } from "../lib/handover-assignment";

// ─── The where evaluator ──────────────────────────────────────
const isPlain = (v: unknown) => !!v && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date);
function match(row: any, where: any): boolean {
  return Object.entries(where ?? {}).every(([k, v]: [string, any]) => {
    if (k === "OR") return (v as any[]).some((w) => match(row, w));
    if (k === "NOT") return !match(row, v);
    const value = row?.[k];
    if (isPlain(v)) {
      if ("startsWith" in v) return String(value ?? "").startsWith(v.startsWith);
      if ("in" in v) return (v.in as unknown[]).includes(value);
      if ("some" in v) return Array.isArray(value) && value.some((x) => match(x, v.some));
      if ("none" in v) return !(Array.isArray(value) && value.some((x) => match(x, v.none)));
      return value != null && match(value, v);
    }
    return (value ?? null) === v;
  });
}
const visible = (viewer: Viewer, rows: any[]) => {
  const clause = visibilityClause(viewer);
  return rows.filter((r) => !clause || clause.some((w) => match(r, w))).map((r) => r.id);
};

// ─── Rows ────────────────────────────────────────────────────
const T = "t1";
const OWNER = "u_owner", ADMIN = "u_admin", HANDLER = "u_handler", OTHER = "u_other", ASSIGNEE = "u_assignee";
const tenant = { users: [
  { id: OWNER, roleAssignments: [{ role: { builtinKey: "owner" } }] },
  { id: ADMIN, roleAssignments: [{ role: { builtinKey: "admin" } }] },
  { id: HANDLER, roleAssignments: [{ role: { builtinKey: "agent" } }] },
  { id: OTHER, roleAssignments: [{ role: { builtinKey: "agent" } }] },
  { id: ASSIGNEE, roleAssignments: [{ role: { builtinKey: "agent" } }] },
] };
const row = (id: string, over: any = {}) => ({ id, tenantId: T, departmentId: null, assignedAgentId: null, channelAccountId: null, channelAccount: null, tenant, ...over });
const onHandled = (id: string, over: any = {}) => row(id, { channelAccountId: "wa_handled", channelAccount: { handlerUserId: HANDLER }, ...over });
const onTeam = (id: string, over: any = {}) => row(id, { channelAccountId: "wa_team", channelAccount: { handlerUserId: null }, ...over });
const ROWS = [
  onHandled("h_open"),
  onHandled("h_assigned_other", { assignedAgentId: ASSIGNEE }),
  onTeam("team_open"),
  row("no_account"),
];

describe("★ visibility: an account with a handler is that member's", () => {
  afterEach(() => { delete process.env[CHANNEL_HANDLER_HIDES_FROM_ADMINS_ENV]; });

  it("★ the handler sees the account's conversations (also one assigned to another), and the team's", () => {
    expect(visible({ userId: HANDLER, role: "AGENT" }, ROWS)).toEqual(["h_open", "h_assigned_other", "team_open", "no_account"]);
  });
  it("★ another member does not see the handled account's conversations", () => {
    expect(visible({ userId: OTHER, role: "AGENT" }, ROWS)).toEqual(["team_open", "no_account"]);
  });
  it("★ a department member: the handled account is hidden, their department as before, the handler sees across departments", () => {
    const rows = [onHandled("h_d1", { departmentId: "d1" }), onTeam("t_d1", { departmentId: "d1" }), onTeam("t_d2", { departmentId: "d2" }), row("none_free")];
    expect(visible({ userId: OTHER, role: "AGENT", departmentId: "d1" }, rows)).toEqual(["t_d1", "none_free"]);
    expect(visible({ userId: HANDLER, role: "AGENT", departmentId: "d2" }, rows)).toEqual(["h_d1", "t_d2", "none_free"]);
  });
  it("★ the assignee keeps their own conversation on a handled account", () => {
    expect(visible({ userId: ASSIGNEE, role: "AGENT" }, ROWS)).toEqual(["h_assigned_other", "team_open", "no_account"]);
    expect(visible({ userId: ASSIGNEE, role: "AGENT", departmentId: "d9" }, ROWS)).toContain("h_assigned_other");
  });
  it("★ an admin sees everything by default (no clause at all)", () => {
    expect(visibilityClause({ userId: ADMIN, role: "ADMIN" })).toBeNull();
    expect(visible({ userId: ADMIN, role: "ADMIN" }, ROWS)).toEqual(ROWS.map((r) => r.id));
  });
  it("★ with CHANNEL_HANDLER_HIDES_FROM_ADMINS=1 an admin does not see the handled account (only their own assigned)", () => {
    process.env[CHANNEL_HANDLER_HIDES_FROM_ADMINS_ENV] = "1";
    expect(visible({ userId: ADMIN, role: "ADMIN" }, ROWS)).toEqual(["team_open", "no_account"]);
    expect(visible({ userId: ADMIN, role: "ADMIN" }, [onHandled("mine", { assignedAgentId: ADMIN })])).toEqual(["mine"]);
  });
  it("★ the owner always sees all, flag or not (the Owner role, or a legacy ADMIN with no role assignment)", () => {
    process.env[CHANNEL_HANDLER_HIDES_FROM_ADMINS_ENV] = "1";
    expect(visible({ userId: OWNER, role: "ADMIN" }, ROWS)).toEqual(ROWS.map((r) => r.id));
    const legacy = { users: [{ id: "u_legacy", roleAssignments: [] }] };
    expect(visible({ userId: "u_legacy", role: "ADMIN" }, [onHandled("h", { tenant: legacy })])).toEqual(["h"]);
    delete process.env[CHANNEL_HANDLER_HIDES_FROM_ADMINS_ENV];
    expect(visible({ userId: OWNER, role: "ADMIN" }, ROWS)).toEqual(ROWS.map((r) => r.id));
  });
  it("SYSTEM_ADMIN and support mode see all, flag or not; a flag value other than 1 is off", () => {
    process.env[CHANNEL_HANDLER_HIDES_FROM_ADMINS_ENV] = "1";
    expect(visibilityClause({ userId: "sys", role: "SYSTEM_ADMIN" })).toBeNull();
    expect(visibilityClause({ userId: ADMIN, role: "ADMIN", support: true })).toBeNull();
    process.env[CHANNEL_HANDLER_HIDES_FROM_ADMINS_ENV] = "true";
    expect(visibilityClause({ userId: ADMIN, role: "ADMIN" })).toBeNull();
  });
  it("no handler anywhere: a member sees what they saw before (department rule unchanged)", () => {
    const rows = [onTeam("a", { departmentId: "d1" }), onTeam("b", { departmentId: "d2" }), onTeam("c", { departmentId: "d1", assignedAgentId: ASSIGNEE }), row("d")];
    expect(visible({ userId: OTHER, role: "AGENT", departmentId: "d1" }, rows)).toEqual(["a", "d"]);
    expect(visible({ userId: OTHER, role: "AGENT" }, rows)).toEqual(["a", "b", "c", "d"]);
  });
  it("every clause item is flat (no nested OR), so callers that spread it as OR stay correct", () => {
    for (const v of [{ userId: OTHER, role: "AGENT" }, { userId: OTHER, role: "AGENT", departmentId: "d1" }]) {
      for (const item of visibilityClause(v)!) expect(Object.keys(item)).not.toContain("OR");
    }
  });
});

describe("★ the queue on a handled account is the handler's, for everyone (2026-11-29, Omer)", () => {
  afterEach(() => { delete process.env[CHANNEL_HANDLER_HIDES_FROM_ADMINS_ENV]; });
  const waiting = (id: string, over: any = {}) => ({ isTest: false, customerExternalId: "972500000000", status: "WAITING", handledBy: "human", isHandedOver: true, ...over, id });
  const QROWS = [onHandled("h_wait", waiting("h_wait")), onTeam("t_wait", waiting("t_wait"))];
  /** The queue as the inbox builds it: the definition, the handler's queue clause, and the viewer's visibility. */
  const queue = (viewer: Viewer) => {
    const { AND, ...flat } = waitingForPersonClause();
    const clause = visibilityClause(viewer);
    return QROWS.filter((r) => match(r, { ...flat, ...AND[0] }) && match(r, handlerQueueClause(viewer.userId)) && (!clause || clause.some((w) => match(r, w)))).map((r) => r.id);
  };
  it("★ an admin sees the handled account's conversation in \"all\" but not in the queue", () => {
    expect(visible({ userId: ADMIN, role: "ADMIN" }, QROWS)).toEqual(["h_wait", "t_wait"]);
    expect(queue({ userId: ADMIN, role: "ADMIN" })).toEqual(["t_wait"]);
  });
  it("★ the owner, too, does not see it in the queue; the handler does", () => {
    expect(queue({ userId: OWNER, role: "ADMIN" })).toEqual(["t_wait"]);
    expect(queue({ userId: HANDLER, role: "AGENT" })).toEqual(["h_wait", "t_wait"]);
    expect(queue({ userId: OTHER, role: "AGENT" })).toEqual(["t_wait"]);
  });
  it("★ with the flag set: the admin does not see it in \"all\", the owner does", () => {
    process.env[CHANNEL_HANDLER_HIDES_FROM_ADMINS_ENV] = "1";
    expect(visible({ userId: ADMIN, role: "ADMIN" }, QROWS)).toEqual(["t_wait"]);
    expect(visible({ userId: OWNER, role: "ADMIN" }, QROWS)).toEqual(["h_wait", "t_wait"]);
  });
});

// ─── The hand-over ───────────────────────────────────────────
const db = {
  conversation: {
    findFirst: async (a: any) => H.convs.find((c) => match(c, a.where)) ?? null,
    updateMany: async (a: any) => { const rows = H.convs.filter((c) => match(c, a.where)); rows.forEach((c) => Object.assign(c, a.data)); H.updates.push(a); return { count: rows.length }; },
  },
  channelAccount: { findFirst: async (a: any) => H.accounts.find((c) => match(c, a.where)) ?? null },
  user: {
    findFirst: async (a: any) => H.users.find((u) => match(u, a.where)) ?? null,
    findMany: async (a: any) => H.users.filter((u) => u.tenantId === a.where.tenantId && u.kind === "member" && u.isActive).slice(0, a.take ?? 99),
  },
  department: { findFirst: async () => null },
  chatbotFlow: { findFirst: async (a: any) => H.flows.find((f) => f.id === a.where.id && f.tenantId === a.where.tenantId) ?? null },
};
const conv = (over: any = {}) => ({ id: "c1", tenantId: T, channelAccountId: "wa1", assignedAgentId: null, isTest: false, customerExternalId: "972500000000", status: "WAITING", departmentId: null, flowVariables: { [HANDED_BY_VAR]: { flowId: "f1", nodeId: "n1", aiAgentId: "emp1" } }, ...over });
const member = (id: string, over: any = {}) => ({ id, tenantId: T, kind: "member", isActive: true, ...over });
const STEP_USER = "u_step";

beforeEach(() => {
  H.settings = {}; H.updates = [];
  H.convs = [conv()];
  H.users = [member(HANDLER), member(STEP_USER), member(OTHER)];
  H.accounts = [{ id: "wa1", tenantId: T, handlerUserId: HANDLER }];
  // The step that handed it to the AI assigns STEP_USER and carries a first message.
  H.flows = [{ id: "f1", tenantId: T, nodes: [{ id: "n1", type: "hand_to_ai", data: { handover: { assign: { kind: "user", userId: STEP_USER }, firstMessage: { enabled: true, text: "Hi, {agentName} here" } } } }] }];
});

describe("★ hand-over: an active handler is assigned", () => {
  it("★ the handler wins over the step's assign; the step's first message still applies", async () => {
    const r = await assignOnAiHandover(T, "c1", "emp1", db);
    expect(r).toMatchObject({ assignedAgentId: HANDLER, via: "user" });
    expect(H.convs[0]).toMatchObject({ assignedAgentId: HANDLER, status: "OPEN" });
    expect(r.policy!.firstMessage).toEqual({ value: { enabled: true, text: "Hi, {agentName} here" }, from: "automation" });
  });
  it("★ the handler wins over every stored level too", async () => {
    H.flows = [];
    H.settings.handoverAssignment = JSON.stringify({ default: { assign: { kind: "user", userId: STEP_USER } }, channels: [{ channelAccountId: "wa1", policy: { assign: { kind: "user", userId: OTHER } } }] });
    expect((await assignOnAiHandover(T, "c1", "emp1", db)).assignedAgentId).toBe(HANDLER);
  });
  it("★ an inactive handler is ignored: the step's assign, as today", async () => {
    H.users = [member(HANDLER, { isActive: false }), member(STEP_USER), member(OTHER)];
    expect((await assignOnAiHandover(T, "c1", "emp1", db)).assignedAgentId).toBe(STEP_USER);
  });
  it("a gone handler, a support actor, or another tenant's user is ignored", async () => {
    H.users = [member(STEP_USER), member(OTHER)];
    expect(await activeChannelHandler(T, "wa1", db)).toBeNull();
    H.users = [member(HANDLER, { kind: "support" })];
    expect(await activeChannelHandler(T, "wa1", db)).toBeNull();
    H.users = [member(HANDLER, { tenantId: "t2" })];
    expect(await activeChannelHandler(T, "wa1", db)).toBeNull();
  });
  it("no handler on the account: unchanged", async () => {
    H.accounts = [{ id: "wa1", tenantId: T, handlerUserId: null }];
    expect((await assignOnAiHandover(T, "c1", "emp1", db)).assignedAgentId).toBe(STEP_USER);
  });
  it("★ an existing assignment is never moved", async () => {
    H.convs = [conv({ assignedAgentId: OTHER, status: "OPEN" })];
    expect((await assignOnAiHandover(T, "c1", "emp1", db)).assignedAgentId).toBe(OTHER);
    expect(await assignChannelHandler(T, "c1", db)).toBeNull();
    expect(H.convs[0].assignedAgentId).toBe(OTHER);
    expect(H.updates).toEqual([]);
  });
  it("after automations that left nobody: assignChannelHandler gives it to the active handler; never a sandbox one", async () => {
    expect(await assignChannelHandler(T, "c1", db)).toBe(HANDLER);
    expect(H.convs[0]).toMatchObject({ assignedAgentId: HANDLER, status: "OPEN" });
    H.convs = [conv({ customerExternalId: "sandbox:x" })];
    expect(await assignChannelHandler(T, "c1", db)).toBeNull();
  });
});
