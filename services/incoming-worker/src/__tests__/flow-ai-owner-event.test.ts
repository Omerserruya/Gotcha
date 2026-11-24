/**
 * The inbox is told at once that an AI employee has a new conversation (2026-11-24, Omer: "a new conversation lands in
 * the inbox first and only then moves to the AI"). The ingest announces it unowned; the playbook's route to an employee
 * writes assignedAiAgentId and announces it BEFORE the AI's turn (the inbox counts that as the AI's), and handledBy
 * after the turn, announced too. A turn the AI handed over writes no handledBy and announces none.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import * as shared from "@chatcenter/shared";

const { processAIBot } = vi.hoisted(() => ({ processAIBot: vi.fn() }));
vi.mock("../services/ai-bot.service", () => ({ processAIBot }));
vi.mock("../services/identity-link.service", () => ({
  tryLinkIdentifierFromInbound: vi.fn(),
}));

const { conversation, flowCanvas, chatbotFlow, message, sendTextMessage } = vi.hoisted(() => ({
  conversation: { update: vi.fn(), findFirst: vi.fn(), findUnique: vi.fn() },
  flowCanvas: { findUnique: vi.fn() },
  chatbotFlow: { findFirst: vi.fn(), update: vi.fn() },
  message: { create: vi.fn() },
  sendTextMessage: vi.fn(),
}));

vi.mock("@chatcenter/shared", () => ({
  readDurableSetting: async () => null,
  writeDurableSetting: async () => undefined,
  settingCacheKey: (t: string, k: string) => `tenant:${t}:${k}`,
  shopifyApiVersion: () => "2026-07",
  checkShopifyResponseVersion: () => ({ ok: true, served: "2026-07" }),
  metaGraphBaseUrl: (legacy?: string) => legacy || "https://graph.facebook.com/v24.0",
  stripeVersionHeader: () => ({ "Stripe-Version": "2026-02-25.clover" }),
  prisma: {
    conversation,
    flowCanvas,
    chatbotFlow,
    message,
    contact: { findFirst: vi.fn(), update: vi.fn() },
    messageTemplate: { findFirst: vi.fn() },
  },
  getOutboundAdapter: vi.fn(() => ({
    sendTextMessage,
    sendInteractiveMessage: sendTextMessage,
  })),
  decryptCredentials: vi.fn(() => ({})),
  publishEvent: vi.fn().mockResolvedValue(undefined),
  flowResumeQueue: { add: vi.fn().mockResolvedValue(undefined) },
  describeSendError: () => ({ sendError: null, errorMessage: null }),
  safeFetch: vi.fn(),
}));

import { executeMainFlow } from "../services/flow-executor.service";

const TENANT = "tenant-1";
const CONV = "conv-1";

const NODES = [
  { id: "n1", type: "channel_entry", data: { channel: "whatsapp" } },
  { id: "n2", type: "route_target", data: { routeType: "agent", targetId: "ai-employee-1" } },
];
const EDGES = [{ id: "e1", source: "n1", target: "n2" }];

const CONV_ROW = { id: CONV, tenantId: TENANT, channel: "WHATSAPP", customerExternalId: "972500000000", flowVariables: {}, channelAccount: { externalId: "wa-1", credentials: {} } };
beforeEach(() => {
  vi.clearAllMocks();
  flowCanvas.findUnique.mockResolvedValue({ tenantId: TENANT, nodes: NODES, edges: EDGES });
  conversation.findFirst.mockResolvedValue({ ...CONV_ROW, isHandedOver: false });
  conversation.update.mockResolvedValue({});
  message.create.mockResolvedValue({ id: "m1", createdAt: new Date() });
  sendTextMessage.mockResolvedValue("wamid.1");
  processAIBot.mockResolvedValue(true);
});

const updates = () => (shared.publishEvent as any).mock.calls.filter((c: any[]) => c[0]?.event === "conversation:updated").map((c: any[]) => c[0].data);

describe("★ the inbox is told the AI has it", () => {
  it("assignedAiAgentId announced before the AI's turn, handledBy after it", async () => {
    await executeMainFlow({ tenantId: TENANT, conversationId: CONV, message: "היי", channel: "whatsapp" } as any);
    expect(processAIBot).toHaveBeenCalledTimes(1);
    const pub = (shared.publishEvent as any).mock;
    const assigned = pub.calls.findIndex((c: any[]) => c[0]?.event === "conversation:updated" && c[0].data.assignedAiAgentId === "ai-employee-1" && !c[0].data.handledBy);
    expect(assigned).toBeGreaterThanOrEqual(0);
    expect(pub.invocationCallOrder[assigned]).toBeLessThan(processAIBot.mock.invocationCallOrder[0]);
    expect(updates()).toContainEqual({ id: CONV, handledBy: "ai_agent", assignedAiAgentId: "ai-employee-1" });
  });
  it("a turn the AI handed over: no handledBy written, none announced", async () => {
    conversation.findFirst.mockResolvedValue({ ...CONV_ROW, isHandedOver: true });
    await executeMainFlow({ tenantId: TENANT, conversationId: CONV, message: "היי", channel: "whatsapp" } as any);
    expect(updates().some((d: any) => d.handledBy === "ai_agent")).toBe(false);
  });
});

describe("★ a turn that never happened leaves no AI holding it", () => {
  it("processAIBot throws: the assignment is cleared and announced, the error goes on", async () => {
    processAIBot.mockRejectedValueOnce(new Error("ai service down"));
    await expect(executeMainFlow({ tenantId: TENANT, conversationId: CONV, message: "היי", channel: "whatsapp" } as any)).rejects.toThrow("ai service down");
    expect(conversation.update).toHaveBeenCalledWith({ where: { id: CONV }, data: { assignedAiAgentId: null } });
    expect(updates()).toContainEqual({ id: CONV, assignedAiAgentId: null });
    expect(updates().some((d: any) => d.handledBy === "ai_agent")).toBe(false);
  });
});
