/**
 * POST /api/conversations/:id/stop-ai - stop the AI without assigning anyone.
 *
 * The bot skips a conversation that is handed over (isHandedOver) or assigned.
 * Until now the latch was set only by claim (which assigns the clicker) or by
 * escalation. stop-ai sets it with nobody assigned, records the handover, and
 * posts an "ai_stopped" system message; return-to-ai undoes it. The REAL
 * recordHandover runs against an in-memory conversation table.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

const DB = vi.hoisted(() => ({ convs: new Map<string, any>(), handovers: [] as any[], messages: [] as any[], canvas: null as any, autos: [] as any[], agents: [] as any[] }));

vi.mock("@chatcenter/shared", async () => {
  const actual = await vi.importActual<any>("@chatcenter/shared");
  const conversation = {
    findFirst: async (a: any) => {
      const c = DB.convs.get(a.where.id);
      return c && c.tenantId === a.where.tenantId ? { ...c } : null;
    },
    findUniqueOrThrow: async (a: any) => ({ ...DB.convs.get(a.where.id), assignedAgent: null }),
    update: async (a: any) => { Object.assign(DB.convs.get(a.where.id), a.data); return DB.convs.get(a.where.id); },
  };
  const prisma: any = {
    conversation,
    conversationHandover: { create: async (a: any) => { DB.handovers.push(a.data); return { id: "h1", at: new Date(), ...a.data }; } },
    message: { create: async (a: any) => { DB.messages.push(a.data); return { id: "m1", ...a.data }; } },
    flowCanvas: { findUnique: async () => DB.canvas },
    chatbotFlow: { findMany: async () => DB.autos },
    aIAgent: { findMany: async (a: any) => DB.agents.filter((x) => x.tenantId === a.where.tenantId && x.status === a.where.status) },
  };
  prisma.$transaction = async (fn: any) => fn(prisma);
  return {
    ...actual,
    prisma,
    authenticate: (req: any, _r: any, n: any) => { req.user = { userId: "agent_1", role: "AGENT" }; n(); },
    resolveTenant: (req: any, _r: any, n: any) => { req.tenantId = "T"; n(); },
    requireActiveTenant: () => (_q: any, _s: any, n: any) => n(),
    requireRole: () => (_q: any, _s: any, n: any) => n(),
    requirePermission: () => (_q: any, _s: any, n: any) => n(),
    requirePermissionOrRole: () => (_q: any, _s: any, n: any) => n(),
    // The real one reaches the shared package's own prisma client; this is the
    // same contract (move handler, apply data, record the move) on this table.
    recordHandover: async (input: any) => {
      const c = DB.convs.get(input.conversationId);
      if (!c || c.tenantId !== input.tenantId) return null;
      const from = c.handledBy;
      Object.assign(c, input.data ?? {}, { handledBy: input.to });
      if (from === input.to) return null;
      const row = { from, to: input.to, reason: input.reason, actorUserId: input.actorUserId ?? null };
      DB.handovers.push(row);
      return { id: "h1", at: new Date(), ...row };
    },
    getRedis: () => ({ get: async () => null, set: async () => "OK", del: async () => 0, publish: async () => 0 }),
    publishEvent: async () => undefined,
  };
});
vi.mock("../services/message.service", () => ({
  create: async (d: any) => { DB.messages.push(d); return { id: "m1", ...d }; },
}));
vi.mock("../lib/socket", () => ({ emitToTenant: () => undefined, emitToConversation: () => undefined }));

import router from "../routes/conversations";
import { routedEmployee, employeeOnSinglePath } from "@chatcenter/shared";

const app = express();
app.use(express.json());
app.use("/api/conversations", router);

// The playbook: WhatsApp enters, one route to Noa (Alea's shape).
const PLAYBOOK = {
  nodes: [
    { id: "e1", type: "channel_entry", data: { channelType: "whatsapp" } },
    { id: "r1", type: "route_target", data: { routeType: "agent", targetId: "noa" } },
  ],
  edges: [{ id: "x1", source: "e1", target: "r1" }],
};
const OUTBOUND_FIRST = { id: "c9", tenantId: "T", channel: "WHATSAPP", status: "OPEN", handledBy: "human", isHandedOver: true, assignedAgentId: null, assignedAiAgentId: null, departmentId: null };

beforeEach(() => {
  DB.convs.clear(); DB.handovers = []; DB.messages = [];
  DB.canvas = null; DB.autos = []; DB.agents = [];
  DB.convs.set("c9", { ...OUTBOUND_FIRST });
});

describe("★ return to the AI on a conversation with no employee (2026-11-26, prod Alea: 9 of 28 WhatsApp)", () => {
  it("★ opened from the business's phone: the channel's routed employee is assigned and the conversation handed back", async () => {
    DB.canvas = PLAYBOOK;
    DB.agents = [{ id: "noa", tenantId: "T", status: "ACTIVE", departmentId: null }, { id: "dana", tenantId: "T", status: "ACTIVE", departmentId: null }];
    const r = await request(app).post("/api/conversations/c9/return-to-ai");
    expect(r.status).toBe(200);
    expect(DB.convs.get("c9")).toMatchObject({ assignedAiAgentId: "noa", handledBy: "ai_agent", isHandedOver: false, assignedAgentId: null });
    expect(DB.handovers[0]).toMatchObject({ from: "human", to: "ai_agent", reason: "return_to_ai" });
    expect(DB.messages.some((m) => m.metadata?.systemEvent === "returned_to_ai")).toBe(true);
  });
  it("★ a workspace with one active employee and a playbook that names nobody: that employee", async () => {
    DB.agents = [{ id: "solo", tenantId: "T", status: "ACTIVE", departmentId: null }, { id: "old", tenantId: "T", status: "DRAFT", departmentId: null }];
    const r = await request(app).post("/api/conversations/c9/return-to-ai");
    expect(r.status).toBe(200);
    expect(DB.convs.get("c9").assignedAiAgentId).toBe("solo");
  });
  it("the conversation's department's only employee, when the routing branches", async () => {
    DB.convs.get("c9").departmentId = "sales";
    DB.agents = [{ id: "s1", tenantId: "T", status: "ACTIVE", departmentId: "sales" }, { id: "c1", tenantId: "T", status: "ACTIVE", departmentId: "support" }];
    const r = await request(app).post("/api/conversations/c9/return-to-ai");
    expect(r.status).toBe(200);
    expect(DB.convs.get("c9").assignedAiAgentId).toBe("s1");
  });
  it("★ no employee covers the channel: refused with its code, nothing changed", async () => {
    DB.agents = [{ id: "a", tenantId: "T", status: "ACTIVE", departmentId: null }, { id: "b", tenantId: "T", status: "ACTIVE", departmentId: null }];
    const r = await request(app).post("/api/conversations/c9/return-to-ai");
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("no_ai_employee_for_channel");
    expect(DB.convs.get("c9")).toMatchObject({ assignedAiAgentId: null, handledBy: "human", isHandedOver: true });
    expect(DB.handovers).toEqual([]);
  });
  it("a routed employee that is not active is not used", async () => {
    DB.canvas = PLAYBOOK;
    DB.agents = [{ id: "noa", tenantId: "T", status: "PAUSED", departmentId: null }];
    const r = await request(app).post("/api/conversations/c9/return-to-ai");
    expect(r.status).toBe(409);
  });
  it("a conversation that has its employee keeps it", async () => {
    DB.convs.set("c9", { ...OUTBOUND_FIRST, assignedAiAgentId: "dana" });
    DB.canvas = PLAYBOOK;
    DB.agents = [{ id: "noa", tenantId: "T", status: "ACTIVE", departmentId: null }];
    const r = await request(app).post("/api/conversations/c9/return-to-ai");
    expect(r.status).toBe(200);
    expect(DB.convs.get("c9").assignedAiAgentId).toBe("dana");
  });
});

describe("the routing, as the runtime reads it", () => {
  it("the channel's own entry; a branch first decides nothing; an automation for the channel comes first", () => {
    expect(routedEmployee("WHATSAPP", PLAYBOOK, [])).toBe("noa");
    const branching = { nodes: [...PLAYBOOK.nodes, { id: "r2", type: "route_target", data: { routeType: "agent", targetId: "dana" } }], edges: [...PLAYBOOK.edges, { id: "x2", source: "e1", target: "r2" }] };
    expect(routedEmployee("WHATSAPP", branching, [])).toBeNull();
    const auto = { channels: ["WHATSAPP"], nodes: [{ id: "t", type: "automation_trigger" }, { id: "h", type: "hand_to_ai", data: { aiAgentId: "bot2" } }], edges: [{ source: "t", target: "h" }] };
    expect(routedEmployee("WHATSAPP", PLAYBOOK, [auto])).toBe("bot2");
    expect(employeeOnSinglePath("e1", PLAYBOOK.nodes, [])).toBeNull();
  });
});
