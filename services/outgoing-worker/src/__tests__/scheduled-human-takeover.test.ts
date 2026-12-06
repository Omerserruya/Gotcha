/**
 * A person's scheduled message going out is a person writing to the customer:
 * the AI stops in that conversation until it is returned (Omer, 2026-11-24), the
 * same rule as an inbox send (takeOverOnHumanReply). Decided when it is SENT,
 * not when it was scheduled. What the AI or an automation scheduled is not a person.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const H = vi.hoisted(() => ({
  due: [] as any[],
  sent: [] as any[],
  convs: {} as Record<string, any>,
  users: new Map<string, string>(),
  handovers: [] as any[],
  messages: [] as any[],
  events: [] as any[],
  order: [] as string[],
  recordFails: false,
}));

vi.mock("@chatcenter/shared", () => ({
  prisma: {
    scheduledMessage: { findMany: async () => H.due.map((d) => ({ ...d })), update: async () => ({}) },
    conversation: {
      findFirst: async (a: any) => {
        const c = H.convs[a.where.id];
        return c && c.tenantId === a.where.tenantId ? { ...c } : null;
      },
      update: async (a: any) => { Object.assign(H.convs[a.where.id], a.data); return H.convs[a.where.id]; },
    },
    user: { findFirst: async (a: any) => { const name = H.users.get(`${a.where.tenantId}:${a.where.id}`); return name ? { id: a.where.id, name } : null; } },
    message: { create: async (a: any) => { H.messages.push(a.data); if (a.data.messageType !== "system") H.order.push("message"); return { id: `msg-${H.messages.length}` }; } },
    messageTemplate: { findUnique: async () => null },
  },
  recordHandover: async (input: any) => {
    if (H.recordFails) throw new Error("db down");
    H.order.push("takeover");
    const c = H.convs[input.conversationId];
    const from = c.handledBy;
    Object.assign(c, input.data ?? {}, { handledBy: input.to });
    if (from !== input.to) H.handovers.push({ from, to: input.to, reason: input.reason, actorUserId: input.actorUserId });
    return { id: "h1" };
  },
  publishEvent: async (e: any) => { H.events.push(e); },
  outgoingMessageQueue: { add: async (_n: string, d: any) => { H.order.push("send"); H.sent.push(d); } },
  flowResumeQueue: { add: async () => undefined },
  scheduledMessageQueue: { add: async () => undefined },
  createWorker: () => undefined,
  resolveContactByChannelId: async () => null,
}));
vi.mock("@chatcenter/shared/src/lib/relevance-hidden", () => ({ isConversationHidden: async () => false, logHiddenSkip: () => {} }));

import { processScheduledMessages } from "../workers/scheduled.worker";

const sm = (o: any = {}) => ({
  id: "s1", tenantId: "t1", conversationId: "c1", channel: "WHATSAPP", channelAccountId: "ca1", recipientExternalId: "9725",
  body: "היי, רציתי לוודא שהמשטח הגיע בשלום", messageType: "text", mediaUrl: null, templateId: null, variables: {}, flowId: null, createdBy: "u-dana", ...o,
});
const conv = (o: any = {}) => ({ id: "c1", tenantId: "t1", channel: "WHATSAPP", handledBy: "ai_agent", isHandedOver: false, assignedAgentId: null, chatbotFlowId: null, chatbotNodeId: null, ...o });
const dividers = () => H.messages.filter((m) => m.messageType === "system");

beforeEach(() => {
  H.due = []; H.sent = []; H.handovers = []; H.messages = []; H.events = []; H.order = []; H.recordFails = false;
  H.users = new Map([["t1:u-dana", "Dana"]]);
  H.convs = { c1: conv() };
});

describe("★ a person's scheduled message takes the conversation when it is sent", () => {
  it("★ the AI stops: human, the latch, one human_replied row naming the person, before the message goes out", async () => {
    H.due = [sm()];
    await processScheduledMessages();
    expect(H.convs.c1).toMatchObject({ handledBy: "human", isHandedOver: true });
    expect(H.handovers).toEqual([{ from: "ai_agent", to: "human", reason: "human_replied", actorUserId: "u-dana" }]);
    expect(H.order).toEqual(["takeover", "message", "send"]);
  });

  it("the timeline says so with the EXISTING agent_claimed divider; every inbox hears it", async () => {
    H.due = [sm()];
    await processScheduledMessages();
    expect(dividers()).toEqual([expect.objectContaining({ conversationId: "c1", direction: "INBOUND", metadata: { systemEvent: "agent_claimed", agentName: "Dana" } })]);
    expect(H.events).toEqual([expect.objectContaining({ event: "conversation:updated", tenantId: "t1", data: expect.objectContaining({ id: "c1", handledBy: "human" }) })]);
  });

  it("a parked flow loses its cursor", async () => {
    H.convs.c1 = conv({ handledBy: "flow", chatbotFlowId: "f1", chatbotNodeId: "n2" });
    H.due = [sm()];
    await processScheduledMessages();
    expect(H.convs.c1).toMatchObject({ handledBy: "human", chatbotFlowId: null, chatbotNodeId: null });
  });

  it("already the person's: no row, no divider", async () => {
    H.convs.c1 = conv({ handledBy: "human", isHandedOver: true, assignedAgentId: "u-dana" });
    H.due = [sm()];
    await processScheduledMessages();
    expect(H.handovers).toHaveLength(0);
    expect(dividers()).toHaveLength(0);
    expect(H.sent).toHaveLength(1);
  });

  it("handled_by human but the latch was never set: the latch is set now", async () => {
    H.convs.c1 = conv({ handledBy: "human", isHandedOver: false });
    H.due = [sm()];
    await processScheduledMessages();
    expect(H.convs.c1).toMatchObject({ handledBy: "human", isHandedOver: true });
    expect(H.handovers).toHaveLength(0);
  });

  it("assigned, handled_by still ai_agent: the column is corrected, no divider", async () => {
    H.convs.c1 = conv({ isHandedOver: true, assignedAgentId: "u-dana" });
    H.due = [sm()];
    await processScheduledMessages();
    expect(H.convs.c1.handledBy).toBe("human");
    expect(dividers()).toHaveLength(0);
  });

  it("the history write fails: the latch is still set and the message still goes", async () => {
    H.recordFails = true;
    H.due = [sm()];
    await processScheduledMessages();
    expect(H.convs.c1).toMatchObject({ handledBy: "human", isHandedOver: true });
    expect(H.sent).toHaveLength(1);
  });
});

describe("what is not a person", () => {
  it("the AI's or an automation's scheduled follow-up never takes over", async () => {
    H.due = [sm({ id: "s-ai", createdBy: "ai_agent" }), sm({ id: "s-auto", createdBy: "automation" }), sm({ id: "s-other", createdBy: "u-other-tenant" })];
    H.users.set("t2:u-other-tenant", "Eve");
    await processScheduledMessages();
    expect(H.convs.c1).toMatchObject({ handledBy: "ai_agent", isHandedOver: false });
    expect(H.handovers).toHaveLength(0);
    expect(H.sent).toHaveLength(3);
  });

  it("no conversation (a scheduled send to a number): nothing to take over, it still goes", async () => {
    H.due = [sm({ conversationId: null })];
    await processScheduledMessages();
    expect(H.handovers).toHaveLength(0);
    expect(H.sent).toHaveLength(1);
  });

  it("a flow kick a person scheduled starts the flow and takes nothing over", async () => {
    H.due = [sm({ flowId: "f1" })];
    await processScheduledMessages();
    expect(H.handovers).toHaveLength(0);
  });
});
