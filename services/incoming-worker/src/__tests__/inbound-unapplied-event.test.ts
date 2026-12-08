/**
 * The thin line (support gap 5, 2026-12-08): a reaction or a delete naming a message not stored here keeps its row,
 * with what it names, and nothing answers it: no automation, no routing, no flow, no AI, no push. (Harness as in
 * inbound-automation-wiring.)
 */
// The old inline path and no relevance call, as these tests were written for (v3 and labelling became every
// tenant's default on 2026-11-29; the switch itself is tested in v3-turn.test.ts and relevance-inline.test.ts).
process.env.ENGINE_V3_EXCLUDE ??= "*";
process.env.RELEVANCE_CLASSIFY_EXCLUDE ??= "*";
import { describe, it, expect, vi, beforeEach } from "vitest";

const S = vi.hoisted(() => ({
  conv: {} as any,
  messageCount: 1,
  answered: false,
  answeredBefore: false,
  afterAutomation: null as any,
}));

const { prisma, mocks } = vi.hoisted(() => {
  const mocks = {
    automationsForInbound: vi.fn(async () => S.answered),
    automationAnsweredBefore: vi.fn(async () => S.answeredBefore),
    processAIBot: vi.fn(async () => true),
    routeConversation: vi.fn(async () => ({ handledByAI: true })),
    executeMainFlow: vi.fn(async () => ({ executed: true, halted: true, trace: [] })),
    executeSubFlow: vi.fn(async () => ({ executed: true, halted: true, trace: [] })),
  };
  let reads = 0;
  const prisma = {
    tenant: { findUnique: vi.fn(async () => ({ status: "ACTIVE" })) },
    message: {
      findFirst: vi.fn(async () => null),
      create: vi.fn(async (a: any) => ({ id: "m1", createdAt: new Date(), ...a.data })),
      // The app's automatic echoes (first-unanswered) are their own count: none here.
      count: vi.fn(async (a: any) => (a?.where?.metadata ? 0 : S.messageCount)),
    },
    conversation: {
      // 1st read: the lookup; later reads: the refresh after automations ran.
      findFirst: vi.fn(async () => { reads++; return reads === 1 ? { ...S.conv } : { ...(S.afterAutomation ?? S.conv) }; }),
      create: vi.fn(),
      update: vi.fn(async () => ({})),
      __reset: () => { reads = 0; },
    },
    channelAccount: { findUnique: vi.fn(async () => ({ id: "ca1", credentials: {} })) },
    contact: { update: vi.fn(async () => ({})), updateMany: vi.fn(async () => ({ count: 1 })), findFirst: vi.fn(async () => null) },
  };
  return { prisma, mocks };
});

vi.mock("@chatcenter/shared", () => ({
  probeUploadsDir: () => ({ ok: true, dir: "/tmp/uploads" }),
  describeUploadsProbe: () => "uploads ok",
  classifyMediaFailure: () => "download_failed",
  reportOperationalFailure: () => {},
  ERROR_CODES: new Proxy({}, { get: (_t, k) => String(k) }),
  prisma,
  publishEvent: vi.fn(async () => undefined),
  isInboundExcluded: vi.fn(async () => false),
  createWorker: vi.fn(),
  analyticsQueue: { add: vi.fn() },
  outgoingMessageQueue: { add: vi.fn() },
  decryptCredentials: vi.fn(() => ({})),
  metaGraphBaseUrl: (legacy?: string) => legacy || "https://graph.facebook.com/v24.0",
  resolveContactByChannelId: vi.fn(async () => null),
  readDurableSetting: async () => null,
  writeDurableSetting: async () => undefined,
  settingCacheKey: (t: string, k: string) => `tenant:${t}:${k}`,
  shopifyApiVersion: () => "2026-07",
  checkShopifyResponseVersion: () => ({ ok: true, served: "2026-07" }),
  stripeVersionHeader: () => ({ "Stripe-Version": "2026-02-25.clover" }),
}));
vi.mock("../services/whatsapp-approval-inbound.service", () => ({ handleApprovalButtonReply: vi.fn(async () => ({ handled: false })) }));
vi.mock("../services/comment-trigger.service", () => ({ processCommentTrigger: vi.fn() }));
vi.mock("../services/ensure-contact.service", () => ({ ensureContactForInbound: vi.fn(async () => ({ id: "k1", displayName: "Dana" })) }));
vi.mock("../services/locale-detect.service", () => ({ recordDetectedLocaleIfMissing: vi.fn(async () => undefined) }));
vi.mock("../services/identity-link.service", () => ({ tryLinkIdentifierFromInbound: vi.fn(async () => undefined) }));
vi.mock("../services/automation-runner.service", () => ({
  automationsForInbound: mocks.automationsForInbound,
  automationAnsweredBefore: mocks.automationAnsweredBefore,
}));
vi.mock("../services/ai-bot.service", () => ({ processAIBot: mocks.processAIBot }));
vi.mock("../services/routing.service", () => ({ routeConversation: mocks.routeConversation }));
vi.mock("../services/message-event.service", () => ({ applyMessageEvent: vi.fn(async () => false) }));
vi.mock("../services/flow-executor.service", () => ({ executeMainFlow: mocks.executeMainFlow, executeSubFlow: mocks.executeSubFlow }));

import { dispatch } from "../workers/incoming.worker";

const JOB = {
  name: "process",
  data: {
    tenantId: "t1", channel: "WHATSAPP", channelAccountId: "ca1",
    normalizedMessage: { externalMessageId: "wamid.1", senderId: "9725", timestamp: new Date().toISOString(), contentType: "text", body: "hello", messageType: "text" },
  },
} as any;

const baseConv = (o: any = {}) => ({
  id: "c1", tenantId: "t1", channel: "WHATSAPP", customerExternalId: "9725", status: "OPEN",
  assignedAgentId: null, isHandedOver: false, departmentId: null, handledBy: null, assignedAiAgentId: null,
  chatbotNodeId: null, chatbotFlowId: null, automationRunId: null, flowExpiresAt: null, ...o,
});

beforeEach(() => {
  Object.values(mocks).forEach((f) => f.mockClear());
  (prisma.conversation as any).__reset();
  S.conv = baseConv(); S.afterAutomation = null; S.messageCount = 1; S.answered = false; S.answeredBefore = false;
});

const EVENT = (kind: "reaction" | "revoke") => ({
  ...JOB,
  data: {
    ...JOB.data,
    normalizedMessage: {
      ...JOB.data.normalizedMessage,
      body: `[${kind} message]`,
      messageEvent: kind === "reaction" ? { kind, targetExternalId: "wamid.OLD", emoji: "👍" } : { kind, targetExternalId: "wamid.OLD" },
      metadata: { unsupported: { providerType: kind, errors: [], raw: {} } },
    },
  },
});

describe("★ a reaction or a delete on a message not stored here", () => {
  it("★ an AI conversation: the row is kept with what it names; no automation, no AI", async () => {
    prisma.message.create.mockClear();
    S.conv = baseConv({ handledBy: "ai_agent", assignedAiAgentId: "maya" });
    S.messageCount = 4;
    await dispatch(EVENT("reaction"));
    expect(prisma.message.create).toHaveBeenCalledTimes(1);
    expect(prisma.message.create.mock.calls[0][0].data.metadata).toMatchObject({ messageEvent: { kind: "reaction", targetExternalId: "wamid.OLD", emoji: "👍" } });
    expect(mocks.automationsForInbound).not.toHaveBeenCalled();
    expect(mocks.processAIBot).not.toHaveBeenCalled();
  });
  it("★ a first message: not routed, no flow", async () => {
    await dispatch(EVENT("revoke"));
    expect(mocks.routeConversation).not.toHaveBeenCalled();
    expect(mocks.executeMainFlow).not.toHaveBeenCalled();
    expect(mocks.processAIBot).not.toHaveBeenCalled();
  });
  it("an ordinary message still reaches the AI (unchanged)", async () => {
    S.conv = baseConv({ handledBy: "ai_agent", assignedAiAgentId: "maya" });
    S.messageCount = 4;
    await dispatch(JOB);
    expect(mocks.processAIBot).toHaveBeenCalledTimes(1);
  });
});
