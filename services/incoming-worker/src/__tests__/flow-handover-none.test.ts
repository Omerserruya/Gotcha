/** Automation hand-over steps on a "none" account (Omer, 2026-12-09): nobody takes it; the AI keeps the conversation. */
import { describe, it, expect, vi, beforeEach } from "vitest";

const { processAIBot } = vi.hoisted(() => ({ processAIBot: vi.fn() }));
vi.mock("../services/ai-bot.service", () => ({ processAIBot }));
vi.mock("../services/identity-link.service", () => ({ tryLinkIdentifierFromInbound: vi.fn() }));

const S = vi.hoisted(() => ({ off: true }));
const { conversation, flowCanvas, chatbotFlow, message, sendTextMessage, auditLog } = vi.hoisted(() => ({
  conversation: { update: vi.fn(), findFirst: vi.fn(), findUnique: vi.fn() },
  flowCanvas: { findUnique: vi.fn() },
  chatbotFlow: { findFirst: vi.fn(), update: vi.fn() },
  message: { create: vi.fn() },
  sendTextMessage: vi.fn(),
  auditLog: { create: vi.fn(async () => ({})) },
}));
vi.mock("@chatcenter/shared", () => ({
  readDurableSetting: async () => null,
  writeDurableSetting: async () => undefined,
  settingCacheKey: (t: string, k: string) => `tenant:${t}:${k}`,
  shopifyApiVersion: () => "2026-07",
  checkShopifyResponseVersion: () => ({ ok: true, served: "2026-07" }),
  metaGraphBaseUrl: (legacy?: string) => legacy || "https://graph.facebook.com/v24.0",
  stripeVersionHeader: () => ({ "Stripe-Version": "2026-02-25.clover" }),
  handoverOffFor: async () => S.off,
  prisma: { conversation, flowCanvas, chatbotFlow, message, auditLog, contact: { findFirst: vi.fn(), update: vi.fn() }, messageTemplate: { findFirst: vi.fn() } },
  getOutboundAdapter: vi.fn(() => ({ sendTextMessage, sendInteractiveMessage: sendTextMessage })),
  decryptCredentials: vi.fn(() => ({})),
  publishEvent: vi.fn().mockResolvedValue(undefined),
  flowResumeQueue: { add: vi.fn().mockResolvedValue(undefined) },
  describeSendError: () => ({ sendError: null, errorMessage: null }),
  safeFetch: vi.fn(),
}));

import { executeMainFlow } from "../services/flow-executor.service";

const ENTRY = { id: "e0", type: "channel_entry", data: { channel: "whatsapp" } };
const MSG = { id: "a1", type: "send_message_text", data: { text: "after" } };
const run = () => executeMainFlow({ tenantId: "T", conversationId: "C", message: "hi", channel: "whatsapp" });
const graph = (nodes: any[]) => flowCanvas.findUnique.mockResolvedValue({ tenantId: "T", nodes: [ENTRY, ...nodes], edges: nodes.map((n, i) => ({ id: `x${i}`, source: i ? nodes[i - 1].id : "e0", target: n.id })) });
const updates = () => conversation.update.mock.calls.map((c: any[]) => c[0].data);

beforeEach(() => {
  vi.clearAllMocks();
  S.off = true;
  conversation.findFirst.mockResolvedValue({ id: "C", tenantId: "T", channel: "WHATSAPP", customerExternalId: "972500000000", flowVariables: {}, channelAccount: { externalId: "wa-1", credentials: {} }, isHandedOver: false, assignedAiAgentId: "AI1" });
  conversation.update.mockResolvedValue({});
  message.create.mockResolvedValue({ id: "m1", createdAt: new Date() });
  sendTextMessage.mockResolvedValue("wamid.1");
  processAIBot.mockResolvedValue(true);
});

describe("★ \"none\": automation hand-over steps", () => {
  it("an Assign step is passed and the walk goes on; nobody is assigned", async () => {
    graph([{ id: "as", type: "assign", data: { to: "team" } }, MSG]);
    const res = await run();
    expect(res.trace.find((t: any) => t.nodeId === "as")?.action).toBe("skip_no_person");
    expect(sendTextMessage.mock.calls.map((c: any[]) => c[3])).toContain("after");
    expect(JSON.stringify(updates())).not.toMatch(/WAITING|"human"|assignedAgentId/);
  });
  it("a route to a person: the AI employee answers this message and owns it", async () => {
    graph([{ id: "r1", type: "route_target", data: { routeType: "human", targetId: "dept1" } }]);
    const res = await run();
    expect(processAIBot).toHaveBeenCalledWith("T", "C", "hi", "AI1");
    expect(res.route).toEqual({ routeType: "AI_AGENT", targetId: "dept1" });
    expect(JSON.stringify(updates())).not.toMatch(/WAITING|"human"|departmentId/);
  });
  it("an End \"hand to a person\": the AI keeps it, not the waiting queue", async () => {
    graph([{ id: "en", type: "end", data: { kind: "handoff_human" } }]);
    await run();
    expect(updates()).toContainEqual({ chatbotNodeId: null, chatbotFlowId: null, handledBy: "ai_agent" });
    expect(JSON.stringify(updates())).not.toMatch(/WAITING|"human"/);
  });
  it("with inbox (not none) every step hands over as before", async () => {
    S.off = false;
    graph([{ id: "en", type: "end", data: { kind: "handoff_human" } }]);
    await run();
    expect(updates()).toContainEqual(expect.objectContaining({ status: "WAITING", handledBy: "human" }));
  });
});
