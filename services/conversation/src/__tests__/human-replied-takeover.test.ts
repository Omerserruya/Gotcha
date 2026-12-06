/**
 * A person on the business side writes: the AI stops until it is returned
 * (Omer, 2026-11-24).
 *
 * Prod Alea 2026-11-23, conv cmwt59dbj0: a team member answered from the inbox
 * six times into an OPEN AI conversation; nothing changed ownership (only a
 * CLOSED one was taken), and the AI answered the customer's next five messages
 * over the person. Every customer-facing send by a person (text, template, file)
 * now moves the conversation to "human" with a handover row (human_replied).
 * A claim goes through recordHandover too, so handled_by says a person drives
 * it (cmwtb5fs10 stopped only through the claim's latch, handled_by stayed
 * ai_agent, no row). The recordHandover here is the same contract as the real
 * one, on an in-memory table.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

const DB = vi.hoisted(() => {
  process.env.UPLOADS_DIR = "/tmp/claude-1000/-home-ocs-projects-ChatCenter/ce70c3e5-e529-4e9e-9ee7-e93910bfa83c/scratchpad/uploads-test";
  return {
    convs: new Map<string, any>(), handovers: [] as any[], messages: [] as any[],
    user: { userId: "u_dana", email: "dana@shop.test" } as any,
    emits: [] as any[], recordFails: false, lastInbound: new Date() as Date,
  };
});

vi.mock("@chatcenter/shared", async () => {
  const actual = await vi.importActual<any>("@chatcenter/shared");
  const conversation = {
    findFirst: async (a: any) => {
      const c = DB.convs.get(a.where.id);
      if (!c || c.tenantId !== a.where.tenantId) return null;
      return { ...c, channelAccount: { id: "ca1", credentials: { accessToken: "at" } }, assignedAgent: null };
    },
    findUniqueOrThrow: async (a: any) => ({ ...DB.convs.get(a.where.id), assignedAgent: null }),
    update: async (a: any) => { Object.assign(DB.convs.get(a.where.id), a.data); return { ...DB.convs.get(a.where.id), assignedAgent: null }; },
  };
  const prisma: any = {
    conversation,
    user: { findUnique: async () => ({ name: "Dana" }) },
    message: { findFirst: async () => null, findMany: async () => [], create: async (a: any) => { DB.messages.push(a.data); return { id: "mx", ...a.data }; } },
    messageTemplate: { findMany: async () => [{ id: "tp1", name: "hello", language: "he", body: "שלום", headerType: null, variables: [], buttons: [] }] },
  };
  prisma.$transaction = async (fn: any) => fn(prisma);
  return {
    ...actual,
    prisma,
    outgoingMessageQueue: { add: async () => ({ id: "j1" }) },
    authenticate: (req: any, _r: any, n: any) => { req.user = { ...DB.user }; n(); },
    resolveTenant: (req: any, _r: any, n: any) => { req.tenantId = "T"; n(); },
    requireActiveTenant: () => (_q: any, _s: any, n: any) => n(),
    requireRole: () => (_q: any, _s: any, n: any) => n(),
    requirePermission: () => (_q: any, _s: any, n: any) => n(),
    requirePermissionOrRole: () => (_q: any, _s: any, n: any) => n(),
    validate: (schema: any) => (req: any, res: any, next: any) => {
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: "invalid" });
      req.body = parsed.data; next();
    },
    decryptCredentials: (v: any) => v,
    lastInboundAtForRecipient: async () => DB.lastInbound,
    recordHandover: async (input: any) => {
      if (DB.recordFails) throw new Error("db down");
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
    readDurableSetting: async () => null,
    publishEvent: async () => undefined,
  };
});
vi.mock("../services/message.service", () => ({
  create: async (d: any) => { DB.messages.push(d); return { id: "m1", ...d }; },
  listByConversation: async () => ({ data: [] }),
}));
vi.mock("../lib/socket", () => ({
  getIO: () => ({ to: (room: string) => ({ emit: (event: string, data: any) => { DB.emits.push({ room, event, data }); } }) }),
  emitToTenant: () => undefined, emitToConversation: () => undefined,
}));

import messagesRouter from "../routes/messages";
import conversationsRouter from "../routes/conversations";
import { isPersonReply } from "../services/reopen-on-send";

const app = () => {
  const a = express(); a.use(express.json());
  a.use("/api/conversations", messagesRouter);
  a.use("/api/conversations", conversationsRouter);
  return a;
};
const aiConv = (o: any = {}) => ({
  id: "c1", tenantId: "T", channel: "WHATSAPP", status: "OPEN", handledBy: "ai_agent", isHandedOver: false,
  assignedAgentId: null, assignedAiAgentId: "ai_1", chatbotFlowId: null, chatbotNodeId: null, visibility: null,
  departmentId: null, customerExternalId: "972500000001", channelAccountId: "ca1", ...o,
});
const conv = () => DB.convs.get("c1");
const dividers = () => DB.messages.filter((m) => m.messageType === "system");
const sendText = (body: any = { body: "היי, אני בודקת לך" }) => request(app()).post("/api/conversations/c1/messages").send(body);

beforeEach(() => {
  DB.convs.clear(); DB.handovers = []; DB.messages = []; DB.emits = []; DB.recordFails = false; DB.lastInbound = new Date();
  DB.user = { userId: "u_dana", email: "dana@shop.test" };
  DB.convs.set("c1", aiConv());
});

describe("a person answers from the inbox into an OPEN AI conversation", () => {
  it("★ text: the conversation is the person's (handled_by human, the latch), one human_replied row, then the message", async () => {
    expect((await sendText()).status).toBe(201);
    expect(conv()).toMatchObject({ handledBy: "human", isHandedOver: true, status: "OPEN" });
    expect(DB.handovers).toEqual([{ from: "ai_agent", to: "human", reason: "human_replied", actorUserId: "u_dana" }]);
    const outbound = DB.messages.findIndex((m) => m.direction === "OUTBOUND");
    expect(outbound).toBeGreaterThan(DB.messages.findIndex((m) => m.messageType === "system"));
  });

  it("the timeline says so with the EXISTING agent_claimed divider, named; every inbox hears the new owner", async () => {
    await sendText();
    expect(dividers()).toEqual([expect.objectContaining({ direction: "INBOUND", metadata: { systemEvent: "agent_claimed", agentName: "Dana" } })]);
    expect(DB.emits.some((e) => e.event === "conversation:updated" && e.room === "tenant:T" && e.data.handledBy === "human")).toBe(true);
  });

  it("a parked flow loses its cursor, or it would answer the customer's next message over the person", async () => {
    DB.convs.set("c1", aiConv({ handledBy: "flow", chatbotFlowId: "f1", chatbotNodeId: "n3" }));
    await sendText();
    expect(conv()).toMatchObject({ handledBy: "human", isHandedOver: true, chatbotFlowId: null, chatbotNodeId: null });
    expect(DB.handovers[0]).toMatchObject({ from: "flow", reason: "human_replied" });
  });

  it("website chat (no provider call) is a person answering too", async () => {
    DB.convs.set("c1", aiConv({ channel: "WEBCHAT" }));
    expect((await sendText()).status).toBe(201);
    expect(conv()).toMatchObject({ handledBy: "human", isHandedOver: true });
  });

  it("email: the same", async () => {
    DB.convs.set("c1", aiConv({ channel: "GMAIL" }));
    expect((await sendText()).status).toBe(201);
    expect(DB.handovers[0]).toMatchObject({ to: "human", reason: "human_replied" });
  });

  it("★ template: the same takeover", async () => {
    const r = await request(app()).post("/api/conversations/c1/messages/template").send({ templateId: "tp1" });
    expect(r.status).toBe(201);
    expect(conv()).toMatchObject({ handledBy: "human", isHandedOver: true });
    expect(DB.handovers).toEqual([expect.objectContaining({ reason: "human_replied", actorUserId: "u_dana" })]);
  });

  it("★ a file: the same takeover", async () => {
    const r = await request(app()).post("/api/conversations/c1/messages/media")
      .attach("file", Buffer.from("%PDF-1.4"), { filename: "quote.pdf", contentType: "application/pdf" });
    expect(r.status).toBe(201);
    expect(conv()).toMatchObject({ handledBy: "human", isHandedOver: true });
    expect(DB.handovers).toEqual([expect.objectContaining({ reason: "human_replied" })]);
  });

  it("assigned but handled_by still ai_agent (an old claim): the column is corrected, no second divider", async () => {
    DB.convs.set("c1", aiConv({ isHandedOver: true, assignedAgentId: "u_dana" }));
    await sendText();
    expect(conv().handledBy).toBe("human");
    expect(DB.handovers).toHaveLength(1);
    expect(dividers()).toHaveLength(0);
  });

  it("handled_by human but the latch was never set: the latch is set now (every AI entry point reads it)", async () => {
    DB.convs.set("c1", aiConv({ handledBy: "human", isHandedOver: false }));
    await sendText();
    expect(conv()).toMatchObject({ handledBy: "human", isHandedOver: true });
    expect(DB.handovers).toHaveLength(0);
  });

  it("already the person's: no row, no divider, no event", async () => {
    DB.convs.set("c1", aiConv({ handledBy: "human", isHandedOver: true }));
    await sendText();
    expect(DB.handovers).toHaveLength(0);
    expect(dividers()).toHaveLength(0);
    expect(DB.emits.filter((e) => e.event === "conversation:updated")).toHaveLength(0);
  });

  it("the history write fails: the latch is still set and the person's message still goes", async () => {
    DB.recordFails = true;
    expect((await sendText()).status).toBe(201);
    expect(conv()).toMatchObject({ handledBy: "human", isHandedOver: true });
  });

  it("a refused send (outside the 24h window) changes nothing", async () => {
    DB.lastInbound = new Date(Date.now() - 3 * 86_400_000);
    expect((await sendText()).status).toBe(409);
    expect(conv()).toMatchObject({ handledBy: "ai_agent", isHandedOver: false });
    expect(DB.handovers).toHaveLength(0);
  });
});

describe("who does NOT take over", () => {
  it("a note or an internal message never reaches the customer: no takeover", async () => {
    for (const messageType of ["note", "internal_note", "INTERNAL", "system"]) {
      DB.convs.set("c1", aiConv()); DB.handovers = [];
      await sendText({ body: "לבדוק מלאי", messageType });
      expect(conv()).toMatchObject({ handledBy: "ai_agent", isHandedOver: false });
      expect(DB.handovers).toHaveLength(0);
    }
  });

  it("the system (internal key) is not a person", async () => {
    DB.user = { userId: "system", isInternal: true };
    await sendText();
    expect(conv()).toMatchObject({ handledBy: "ai_agent", isHandedOver: false });
    expect(isPersonReply({ userId: "u1", isInternal: true })).toBe(false);
    expect(isPersonReply(undefined)).toBe(false);
    expect(isPersonReply({ userId: "u1" }, "text")).toBe(true);
    expect(isPersonReply({ userId: "u1" }, "template")).toBe(true);
    expect(isPersonReply({ userId: "u1" }, "image")).toBe(true);
  });

  it("support mode stops the AI without naming the hidden support actor", async () => {
    DB.user = { userId: "u_support", email: "s@gotcha.internal", support: { sessionId: "ss1" } };
    await sendText();
    expect(conv()).toMatchObject({ handledBy: "human", isHandedOver: true });
    expect(DB.handovers[0]).toMatchObject({ actorUserId: null, reason: "human_replied" });
    expect(dividers()).toHaveLength(0);
  });
});

describe("claim", () => {
  it("★ goes through recordHandover: handled_by human, a takeover row naming the person, the agent_claimed divider", async () => {
    const r = await request(app()).post("/api/conversations/c1/claim");
    expect(r.status).toBe(200);
    expect(conv()).toMatchObject({ handledBy: "human", isHandedOver: true, assignedAgentId: "u_dana" });
    expect(DB.handovers).toEqual([{ from: "ai_agent", to: "human", reason: "takeover", actorUserId: "u_dana" }]);
    expect(dividers().some((m) => m.metadata?.systemEvent === "agent_claimed")).toBe(true);
  });
});
