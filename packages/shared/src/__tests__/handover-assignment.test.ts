/**
 * On AI hand-over (2026-11-26, Omer via support, NE'A): the number's policy, then the employee's, then the workspace's,
 * part by part; assign to a person, a department (its own distribution) or nobody; a stale target is no target.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const H = vi.hoisted(() => ({ settings: {} as Record<string, string>, convs: [] as any[], users: [] as any[], depts: [] as any[], updates: [] as any[], flows: [] as any[] }));
vi.mock("../lib/durable-settings", () => ({ readDurableSetting: async (_t: string, k: string) => H.settings[k] ?? null }));
vi.mock("../lib/prisma", () => ({ prisma: {} }));

import { resolvePolicy, assignOnAiHandover, normalizeTokens, renderFirstMessage, parseWorkspaceHandover, HANDOVER_ASSIGN_KEY, employeeHandoverKey, HANDED_BY_VAR, parseHandedBy, parsePolicy, handoverMessageFor, HANDOVER_MESSAGE_MAX } from "../lib/handover-assignment";

const NEA = "cmwhupr3t000bv7agm305syk8";
const CHANI = "cmwkfcgmh000ynjtrv03ellq9";
const GREETING = "היי, כאן {שם הנציג}. אני איתך מכאן, אפשר לכתוב לי בינתיים במה לעזור.";

const matches = (row: any, where: any): boolean => Object.entries(where ?? {}).every(([k, v]: [string, any]) => {
  if (k === "NOT") return !matches(row, v);
  if (v && typeof v === "object" && "startsWith" in v) return String(row[k] ?? "").startsWith(v.startsWith);
  return (row[k] ?? null) === v;
});
const db = {
  conversation: {
    findFirst: async (a: any) => H.convs.find((c) => matches(c, a.where)) ?? null,
    updateMany: async (a: any) => { const rows = H.convs.filter((c) => matches(c, a.where)); rows.forEach((c) => Object.assign(c, a.data)); H.updates.push(a); return { count: rows.length }; },
  },
  user: {
    findFirst: async (a: any) => H.users.find((u) => matches(u, a.where)) ?? null,
    findMany: async (a: any) => H.users.filter((u) => u.tenantId === a.where.tenantId && u.kind === "member" && u.isActive).slice(0, a.take ?? 99),
  },
  department: { findFirst: async (a: any) => H.depts.find((d) => d.id === a.where.id && d.tenantId === a.where.tenantId && d.isActive) ?? null },
  chatbotFlow: { findFirst: async (a: any) => H.flows.find((f) => f.id === a.where.id && f.tenantId === a.where.tenantId) ?? null },
};
const conv = (over: any = {}) => ({ id: "c1", tenantId: NEA, channelAccountId: "wa1", assignedAgentId: null, isTest: false, customerExternalId: "972500000000", status: "WAITING", departmentId: null, ...over });
const member = (id: string, over: any = {}) => ({ id, tenantId: NEA, kind: "member", isActive: true, ...over });

beforeEach(() => { H.settings = {}; H.convs = [conv()]; H.users = [member(CHANI), member("u2")]; H.depts = []; H.updates = []; H.flows = []; });

describe("★ NE'A's exact config: the workspace default assigns Chani and carries her greeting", () => {
  beforeEach(() => {
    H.settings[HANDOVER_ASSIGN_KEY] = JSON.stringify({ default: { assign: { kind: "user", userId: CHANI }, notify: { inApp: true, email: false, whatsapp: null }, firstMessage: { enabled: true, text: GREETING } }, channels: [] });
  });
  it("★ assigned to Chani, WAITING becomes OPEN, and the greeting comes back with neutral tokens", async () => {
    const r = await assignOnAiHandover(NEA, "c1", "emp1", db);
    expect(r).toMatchObject({ assignedAgentId: CHANI, via: "user" });
    expect(H.convs[0]).toMatchObject({ assignedAgentId: CHANI, status: "OPEN" });
    expect(r.policy!.firstMessage).toEqual({ value: { enabled: true, text: "היי, כאן {agentName}. אני איתך מכאן, אפשר לכתוב לי בינתיים במה לעזור." }, from: "workspace" });
  });
  it("Chani deactivated: no target; the hand-over goes as with none (two members: the queue)", async () => {
    H.users = [member(CHANI, { isActive: false }), member("u2"), member("u3")];
    const r = await assignOnAiHandover(NEA, "c1", "emp1", db);
    expect(r).toMatchObject({ assignedAgentId: null, via: "none" });
    expect(H.convs[0].assignedAgentId).toBeNull();
  });
  it("a conversation already someone's stays theirs", async () => {
    H.convs = [conv({ assignedAgentId: "u2", status: "OPEN" })];
    const r = await assignOnAiHandover(NEA, "c1", "emp1", db);
    expect(r.assignedAgentId).toBe("u2");
    expect(H.updates).toEqual([]);
  });
  it("a test or sandbox conversation is never assigned", async () => {
    H.convs = [conv({ isTest: true })];
    expect((await assignOnAiHandover(NEA, "c1", "emp1", db)).assignedAgentId).toBeNull();
    H.convs = [conv({ customerExternalId: "sandbox:x" })];
    expect((await assignOnAiHandover(NEA, "c1", "emp1", db)).assignedAgentId).toBeNull();
  });
});

describe("★ precedence: the number, then the employee, then the workspace, part by part", () => {
  const P = (assign: any, firstMessage: any = null) => ({ assign, notify: null, firstMessage });
  it("each part from the most specific level that sets it", () => {
    const r = resolvePolicy({
      channel: P({ kind: "user", userId: "tz" }),
      employee: P({ kind: "user", userId: "emp" }, { enabled: true, text: "from employee" }),
      workspace: { assign: { kind: "none" }, notify: { inApp: true, email: true, whatsapp: null }, firstMessage: { enabled: true, text: "from workspace" } },
    });
    expect(r.assign).toEqual({ value: { kind: "user", userId: "tz" }, from: "channel" });
    expect(r.firstMessage).toEqual({ value: { enabled: true, text: "from employee" }, from: "employee" });
    expect(r.notify.from).toBe("workspace");
  });
  it("nothing anywhere: the queue, no first message", () => {
    expect(resolvePolicy({})).toEqual({ outsideHours: "handover", assign: { value: { kind: "none" }, from: "none" }, notify: { value: null, from: "none" }, firstMessage: { value: null, from: "none" } });
  });
  it("read from the stored settings: the number's override beats the employee's", async () => {
    H.settings[HANDOVER_ASSIGN_KEY] = JSON.stringify({ default: { assign: { kind: "none" } }, channels: [{ channelAccountId: "wa1", policy: { assign: { kind: "user", userId: CHANI } } }] });
    H.settings[employeeHandoverKey("emp1")] = JSON.stringify({ assign: { kind: "user", userId: "u2" } });
    expect((await assignOnAiHandover(NEA, "c1", "emp1", db)).assignedAgentId).toBe(CHANI);
    H.convs = [conv({ channelAccountId: "wa2" })];
    expect((await assignOnAiHandover(NEA, "c1", "emp1", db)).assignedAgentId).toBe("u2");
  });
});

describe("★ a department uses its own distribution", () => {
  const dept = (queueMode: string, members: any[]) => ({ id: "d1", tenantId: NEA, isActive: true, queueMode, members });
  const m = (userId: string, open: number, over: any = {}) => ({ userId, user: { id: userId, isActive: true, kind: "member", _count: { conversations: open }, ...over } });
  beforeEach(() => { H.settings[HANDOVER_ASSIGN_KEY] = JSON.stringify({ default: { assign: { kind: "department", departmentId: "d1" } } }); });
  it("round robin: its least-busy active member", async () => {
    H.depts = [dept("ROUND_ROBIN", [m("busy", 9), m("idle", 1), m("off", 0, { isActive: false })])];
    const r = await assignOnAiHandover(NEA, "c1", null, db);
    expect(r).toMatchObject({ assignedAgentId: "idle", departmentId: "d1", via: "department" });
  });
  it("any other mode: in its queue, unassigned", async () => {
    H.depts = [dept("MANUAL", [m("a", 0)])];
    const r = await assignOnAiHandover(NEA, "c1", null, db);
    expect(r).toMatchObject({ assignedAgentId: null, departmentId: "d1", via: "department" });
    expect(H.convs[0]).toMatchObject({ departmentId: "d1", assignedAgentId: null });
  });
  it("a department gone: as with none (one member: that member)", async () => {
    H.users = [member(CHANI)];
    const r = await assignOnAiHandover(NEA, "c1", null, db);
    expect(r).toMatchObject({ assignedAgentId: CHANI, via: "sole_member" });
  });
});

describe("the placeholders", () => {
  it("Hebrew, snake-case and neutral forms are one; rendered with the names", () => {
    expect(normalizeTokens("{שם הנציג} {שם העסק} {agent_name} {business_name}")).toBe("{agentName} {businessName} {agentName} {businessName}");
    expect(renderFirstMessage(GREETING, { agentName: "חני", businessName: "NE'A" })).toBe("היי, כאן חני. אני איתך מכאן, אפשר לכתוב לי בינתיים במה לעזור.");
  });
  it("an unreadable setting is no setting", () => {
    expect(parseWorkspaceHandover("not json")).toEqual({ default: { assign: null, notify: null, firstMessage: null }, channels: [] });
  });
});

describe("★ the automation step that handed it to the AI decides first (2026-11-29, Omer: settings in the automation)", () => {
  const handover = { assign: { kind: "user", userId: CHANI }, firstMessage: { enabled: true, text: GREETING } };
  const flow = (data: any, over: any = {}) => ({ id: "f1", tenantId: NEA, nodes: [{ id: "n-ai", type: "hand_to_ai", data: { aiAgentId: "emp1", ...data } }], ...over });
  const handed = (over: any = {}) => conv({ flowVariables: { name: "x", [HANDED_BY_VAR]: { flowId: "f1", nodeId: "n-ai", aiAgentId: "emp1", ...over } } });
  beforeEach(() => { H.flows = [flow({ handover })]; H.convs = [handed()]; });

  it("★ NE'A's exact case from the node: Chani assigned, her greeting carried, both from the automation", async () => {
    const r = await assignOnAiHandover(NEA, "c1", "emp1", db);
    expect(r).toMatchObject({ assignedAgentId: CHANI, via: "user" });
    expect(H.convs[0]).toMatchObject({ assignedAgentId: CHANI, status: "OPEN" });
    expect(r.policy!.assign.from).toBe("automation");
    expect(r.policy!.firstMessage).toEqual({ value: { enabled: true, text: "היי, כאן {agentName}. אני איתך מכאן, אפשר לכתוב לי בינתיים במה לעזור." }, from: "automation" });
  });
  it("the node beats the number, the employee and the workspace", async () => {
    H.settings[HANDOVER_ASSIGN_KEY] = JSON.stringify({ default: { assign: { kind: "user", userId: "u2" } }, channels: [{ channelAccountId: "wa1", policy: { assign: { kind: "user", userId: "u2" } } }] });
    H.settings[employeeHandoverKey("emp1")] = JSON.stringify({ assign: { kind: "user", userId: "u2" } });
    expect((await assignOnAiHandover(NEA, "c1", "emp1", db)).assignedAgentId).toBe(CHANI);
  });
  it("★ one place: the node sets only the assignment, so there is no first message, whatever is stored elsewhere", async () => {
    H.flows = [flow({ handover: { assign: { kind: "user", userId: CHANI } } })];
    H.settings[employeeHandoverKey("emp1")] = JSON.stringify({ firstMessage: { enabled: true, text: "from employee" } });
    const r = await assignOnAiHandover(NEA, "c1", "emp1", db);
    expect(r.policy!.assign.from).toBe("automation");
    expect(r.policy!.firstMessage).toEqual({ value: null, from: "none" });
  });
  it("the node says nobody: the queue, even with a person set further down", async () => {
    H.flows = [flow({ handover: { assign: { kind: "none" } } })];
    H.users = [member(CHANI), member("u2"), member("u3")];
    H.settings[employeeHandoverKey("emp1")] = JSON.stringify({ assign: { kind: "user", userId: "u2" } });
    const r = await assignOnAiHandover(NEA, "c1", "emp1", db);
    expect(r).toMatchObject({ assignedAgentId: null, via: "none" });
    expect(r.policy!.assign.from).toBe("automation");
  });
  it("★ one place: a node with no settings is the built-in (the queue), never a stored level", async () => {
    H.flows = [flow({})];
    H.users = [member(CHANI), member("u2"), member("u3")];
    H.settings[employeeHandoverKey("emp1")] = JSON.stringify({ assign: { kind: "user", userId: "u2" } });
    H.settings[HANDOVER_ASSIGN_KEY] = JSON.stringify({ default: { assign: { kind: "user", userId: "u2" }, firstMessage: { enabled: true, text: "x" } }, channels: [] });
    const r = await assignOnAiHandover(NEA, "c1", "emp1", db);
    expect(r).toMatchObject({ assignedAgentId: null, via: "none" });
    expect(r.policy!.assign).toEqual({ value: { kind: "none" }, from: "none" });
    expect(r.policy!.firstMessage.value).toBeNull();
  });
  it("★ the silent fallback: no step handed it over (no pointer), so the stored levels still decide", async () => {
    H.convs = [conv()];
    H.settings[employeeHandoverKey("emp1")] = JSON.stringify({ assign: { kind: "user", userId: "u2" } });
    const r = await assignOnAiHandover(NEA, "c1", "emp1", db);
    expect(r).toMatchObject({ assignedAgentId: "u2", via: "user" });
    expect(r.policy!.assign.from).toBe("employee");
  });
  it("★ a stale user on the node: no target (two members: the queue), never a fallback to the chain's person", async () => {
    H.users = [member(CHANI, { isActive: false }), member("u2"), member("u3")];
    H.settings[employeeHandoverKey("emp1")] = JSON.stringify({ assign: { kind: "user", userId: "u2" } });
    const r = await assignOnAiHandover(NEA, "c1", "emp1", db);
    expect(r).toMatchObject({ assignedAgentId: null, via: "none" });
    expect(H.convs[0].assignedAgentId).toBeNull();
  });
  it("another employee has the conversation since: that node is not its policy", async () => {
    H.settings[employeeHandoverKey("emp2")] = JSON.stringify({ assign: { kind: "user", userId: "u2" } });
    expect((await assignOnAiHandover(NEA, "c1", "emp2", db)).assignedAgentId).toBe("u2");
  });
  it("the automation deleted, the node removed, or not a handing node: the chain", async () => {
    H.settings[HANDOVER_ASSIGN_KEY] = JSON.stringify({ default: { assign: { kind: "user", userId: "u2" } }, channels: [] });
    H.flows = [];
    expect((await assignOnAiHandover(NEA, "c1", "emp1", db)).policy!.assign.from).toBe("workspace");
    H.flows = [flow({ handover }, { nodes: [{ id: "n-other", type: "hand_to_ai", data: { handover } }] })];
    H.convs = [handed()];
    expect((await assignOnAiHandover(NEA, "c1", "emp1", db)).policy!.assign.from).toBe("workspace");
    H.flows = [flow({ handover }, { nodes: [{ id: "n-ai", type: "send_message", data: { handover } }] })];
    H.convs = [handed()];
    expect((await assignOnAiHandover(NEA, "c1", "emp1", db)).policy!.assign.from).toBe("workspace");
  });
  it("another tenant's automation is never read", async () => {
    H.flows = [flow({ handover }, { tenantId: "other" })];
    expect((await assignOnAiHandover(NEA, "c1", "emp1", db)).policy!.assign.from).toBe("none");
  });
  it("the pointer: only a whole one counts (the worker's flow executor writes the same key)", () => {
    expect(HANDED_BY_VAR).toBe("__handedBy");
    expect(parseHandedBy({ [HANDED_BY_VAR]: { flowId: "f", nodeId: "n", aiAgentId: "a" } })).toEqual({ flowId: "f", nodeId: "n", aiAgentId: "a" });
    expect(parseHandedBy({ [HANDED_BY_VAR]: { flowId: "f", nodeId: "", aiAgentId: "a" } })).toBeNull();
    expect(parseHandedBy(null)).toBeNull();
    expect(parseHandedBy({})).toBeNull();
  });
});

describe("★ outside the business hours is the step's own (2026-11-29)", () => {
  it("defer from the step; never from a stored level; absent is handover", () => {
    expect(resolvePolicy({ automation: { assign: null, notify: null, firstMessage: null, outsideHours: "defer" } }).outsideHours).toBe("defer");
    expect(resolvePolicy({ automation: { assign: null, notify: null, firstMessage: null } }).outsideHours).toBe("handover");
    expect(resolvePolicy({ employee: { assign: null, notify: null, firstMessage: null, outsideHours: "defer" } as any }).outsideHours).toBe("handover");
  });
});

describe("★ the step's own hand-over message (2026-11-29, Omer)", () => {
  const LINE = "תודה! חני מהצוות תמשיך איתך כאן.";
  const flow = (handover: any) => ({ id: "f1", tenantId: NEA, nodes: [{ id: "n-ai", type: "hand_to_ai", data: { aiAgentId: "emp1", handover } }] });
  const handed = () => conv({ flowVariables: { [HANDED_BY_VAR]: { flowId: "f1", nodeId: "n-ai", aiAgentId: "emp1" } } });
  it("★ the step's line, as written (trimmed); blank, absent or not text is none", () => {
    expect(parsePolicy({ handoverMessage: `  ${LINE}\n` })!.handoverMessage).toBe(LINE);
    expect(parsePolicy({ handoverMessage: "   " })!.handoverMessage).toBeUndefined();
    expect(parsePolicy({})!.handoverMessage).toBeUndefined();
    expect(parsePolicy({ handoverMessage: 42 })!.handoverMessage).toBeUndefined();
    expect(parsePolicy({ handoverMessage: "x".repeat(HANDOVER_MESSAGE_MAX + 50) })!.handoverMessage!.length).toBe(HANDOVER_MESSAGE_MAX);
    expect(HANDOVER_MESSAGE_MAX).toBe(500);
  });
  it("★ read from the step that handed this conversation to this employee, and only from it", async () => {
    H.convs = [handed()];
    H.flows = [flow({ handoverMessage: LINE })];
    expect(await handoverMessageFor(NEA, "c1", "emp1", db)).toBe(LINE);
    expect(await handoverMessageFor(NEA, "c1", "emp2", db)).toBeNull();
    H.settings[HANDOVER_ASSIGN_KEY] = JSON.stringify({ default: { handoverMessage: "stored elsewhere" }, channels: [] });
    H.flows = [flow({})];
    expect(await handoverMessageFor(NEA, "c1", "emp1", db)).toBeNull();
    H.convs = [conv()];
    expect(await handoverMessageFor(NEA, "c1", "emp1", db)).toBeNull();
  });
});
