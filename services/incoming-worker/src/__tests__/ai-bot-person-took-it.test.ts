/**
 * Prod Alea 2026-11-23: a person answered from the inbox while the AI worked, and the AI's reply went
 * out anyway, over the person. The gate at the start of a turn is 10-30 s old when the reply is sent, so
 * the worker reads the conversation again right before anything goes to the customer: handed over,
 * assigned, or handled by a person = the reply (or the "one moment", or the hand-over line) is dropped.
 */
// The old inline path and no relevance call, as these tests were written for (v3 and labelling became every
// tenant's default on 2026-11-29; the switch itself is tested in v3-turn.test.ts and relevance-inline.test.ts).
process.env.ENGINE_V3_EXCLUDE ??= "*";
process.env.RELEVANCE_CLASSIFY_EXCLUDE ??= "*";
import { describe, it, expect, vi, beforeEach } from "vitest";

const MSG_AT = new Date("2026-03-04T05:06:07.000Z");

const H = vi.hoisted(() => {
  const v: any = vi;
  return {
    reply: { current: null as any },
    newest: [] as string[],
    sendText: v.fn(),
    conversationUpdate: v.fn().mockResolvedValue({}),
    createMessage: v.fn(),
    publish: v.fn().mockResolvedValue(undefined),
    axiosPost: v.fn(),
    hidden: false,
    reads: 0,
    later: {} as Record<string, unknown>,
    first: {} as Record<string, unknown>,
  };
});

vi.mock("axios", () => ({ default: { post: H.axiosPost } }));
vi.mock("@chatcenter/shared/src/lib/relevance-hidden", () => ({
  isConversationHidden: vi.fn(async () => H.hidden),
  logHiddenSkip: vi.fn(),
}));

vi.mock("@chatcenter/shared", () => ({
  // Called at module load, so it must exist before anything else runs.
  getInternalServiceKey: () => "test-internal-key",
  recordHandover: async () => undefined,
  // The real one turns a provider error into the pair the writer persists.
  describeSendError: (err: any) => ({
    sendError: { message: String(err?.message ?? err) },
    errorMessage: String(err?.message ?? err),
  }),
  getRedis: () => ({ get: async () => null, set: async () => "OK", del: async () => 1 }),
  BUSINESS_HOURS_KEY: "business_hours",
  parseBusinessHours: () => null,
  // Open, so these tests exercise the send path rather than the closed-hours one.
  evaluateBusinessHours: () => ({ open: true }),
  describeNextOpening: () => "tomorrow at 9",
  probeUploadsDir: () => ({ ok: true, dir: "/tmp/uploads" }),
  describeUploadsProbe: () => "uploads ok",
  classifyMediaFailure: () => "download_failed",
  reportOperationalFailure: () => {},
  ERROR_CODES: new Proxy({}, { get: (_t: any, k: any) => String(k) }),
  readDurableSetting: async () => null,
  writeDurableSetting: async () => undefined,
  settingCacheKey: (t: string, k: string) => `tenant:${t}:${k}`,
  shopifyApiVersion: () => "2026-07",
  checkShopifyResponseVersion: () => ({ ok: true, served: "2026-07" }),
  metaGraphBaseUrl: (legacy?: string) => legacy || "https://graph.facebook.com/v24.0",
  stripeVersionHeader: () => ({ "Stripe-Version": "2026-02-25.clover" }),
  prisma: {
    conversation: {
      // The first read is the gate at the start of the turn; every later one sees H.later (what a person did meanwhile).
      findFirst: vi.fn(async () => ({
        id: "conv1",
        tenantId: "t1",
        handledBy: "ai_agent",
        isHandedOver: false,
        assignedAgentId: null,
        ...(H.reads++ > 0 ? H.later : H.first),
        assignedAiAgentId: "agent1",
        channel: "WHATSAPP",
        customerExternalId: "972500000000",
        createdAt: new Date(),
        channelAccount: { id: "ch1", externalId: "wa1", credentials: { accessToken: "x" } },
      })),
      findUnique: vi.fn(async () => ({ createdAt: new Date() })),
      update: H.conversationUpdate,
    },
    aIAgent: {
      findUnique: vi.fn(async () => ({
        id: "agent1",
        tenantId: "t1",
        escalationMessage: "Connecting you now.",
        maxAutonomousMessages: 10,
        maxAutonomousMinutes: 60,
        status: "ACTIVE",
      })),
    },
    message: {
      create: H.createMessage,
      count: vi.fn().mockResolvedValue(0),
      findMany: vi.fn().mockResolvedValue([{ body: "hi" }]),
      // The newest inbound, call by call (the first check, then the one before the send).
      findFirst: vi.fn(async () => { const id = H.newest.length > 1 ? H.newest.shift() : H.newest[0]; return id ? { id } : null; }),
    },
    // The escalation path looks up a reach-path. Without this the real code
    // takes its catch branch, which would make this double quietly more
    // forgiving than production.
    contact: { findFirst: vi.fn(async () => ({ email: null, phone: "972500000000" })) },
    usageLog: { create: vi.fn().mockResolvedValue({}) },
    auditLog: { create: vi.fn().mockResolvedValue({}) },
  },
  getOutboundAdapter: () => ({ sendTextMessage: H.sendText }),
  decryptCredentials: (v: any) => v,
  publishEvent: H.publish,
}));

import { processAIBot, sendHoldingMessage, personTookIt } from "../services/ai-bot.service";

beforeEach(() => {
  vi.clearAllMocks();
  process.env.TURN_SETTLE_MS = "0";
  H.newest = [];
  H.hidden = false;
  H.reads = 0;
  H.later = {};
  H.first = {};
  H.createMessage.mockImplementation(async ({ data }: any) => ({ id: "out1", createdAt: MSG_AT, ...data }));
  H.axiosPost.mockImplementation(async () => ({ data: H.reply.current }));
  H.sendText.mockResolvedValue("wamid.OK");
  H.reply.current = { reply: "המידה M תתאים לך.", escalation: null, awaitingApproval: null, toolCallLog: [], modelUsed: "m", totalTokens: 1 };
});

const sentToCustomer = () => H.sendText.mock.calls.length;

describe("a person took the conversation while the AI worked", () => {
  for (const [what, later] of [
    ["handed over (the inbox send's latch)", { isHandedOver: true }],
    ["assigned (a claim)", { assignedAgentId: "u_dana" }],
    ["handled by a person", { handledBy: "human" }],
  ] as const) {
    it(`★ ${what}: the reply is dropped, nothing is sent`, async () => {
      H.later = later;
      const took = await processAIBot("t1", "conv1", "ומה עם מידה M?");
      expect(took).toBe(true);
      expect(sentToCustomer()).toBe(0);
      expect(H.createMessage.mock.calls.some(([a]: any) => a.data.direction === "OUTBOUND")).toBe(false);
    });
  }

  it("nobody took it: the reply goes (the control)", async () => {
    const took = await processAIBot("t1", "conv1", "ומה עם מידה M?");
    expect(took).toBe(true);
    expect(sentToCustomer()).toBe(1);
  });

  it("★ the AI decided to hand over, but a person already has it: no hand-over line over them", async () => {
    H.later = { isHandedOver: true };
    H.reply.current = { ...H.reply.current, reply: null, escalation: { reason: "ai_decided", customerLine: "מעבירים אותך עכשיו לטיפול של נציג אנושי שימשיך מכאן." } };
    await processAIBot("t1", "conv1", "אני רוצה לדבר עם מישהו");
    expect(sentToCustomer()).toBe(0);
  });

  it("the \"one moment\" line is not sent either", async () => {
    H.reads = 1; H.later = { handledBy: "human" };
    await sendHoldingMessage("t1", "conv1", { channel: "WHATSAPP", credentials: {}, channelAccountExternalId: "wa1", recipientId: "9725" }, "רגע");
    expect(sentToCustomer()).toBe(0);
  });

  it("handled_by human at the start of the turn: the AI does not take it at all", async () => {
    H.first = { handledBy: "human" };
    expect(await processAIBot("t1", "conv1", "היי")).toBe(false);
    expect(H.axiosPost).not.toHaveBeenCalled();
    expect(sentToCustomer()).toBe(0);
  });
});

describe("personTookIt", () => {
  const db = (row: any) => ({ conversation: { findFirst: async () => row } });
  it("reads all three, and a vanished conversation is not the AI's", async () => {
    expect(await personTookIt("t1", "c", db({ isHandedOver: false, assignedAgentId: null, handledBy: "ai_agent" }))).toBe(false);
    expect(await personTookIt("t1", "c", db({ isHandedOver: true, assignedAgentId: null, handledBy: "ai_agent" }))).toBe(true);
    expect(await personTookIt("t1", "c", db({ isHandedOver: false, assignedAgentId: "u", handledBy: "ai_agent" }))).toBe(true);
    expect(await personTookIt("t1", "c", db({ isHandedOver: false, assignedAgentId: null, handledBy: "human" }))).toBe(true);
    expect(await personTookIt("t1", "c", db({ isHandedOver: false, assignedAgentId: null, handledBy: "flow" }))).toBe(false);
    expect(await personTookIt("t1", "c", db(null))).toBe(true);
  });
  it("a failed read keeps the turn (the start gate already passed)", async () => {
    expect(await personTookIt("t1", "c", { conversation: { findFirst: async () => { throw new Error("db"); } } })).toBe(false);
  });
});
