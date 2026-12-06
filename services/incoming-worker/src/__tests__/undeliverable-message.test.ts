/**
 * Smoovee prod 2026-11-13 09:03 (cmwer1s5): Meta delivered the customer's
 * "טרם" as `type: "unsupported"`, error 131060, with no content. The worker
 * passed the placeholder "[unsupported message]" to the AI as her words, and
 * the bot answered "ההודעה נראית כ'לא נתמכת'". Now the AI never sees it: the
 * customer is asked once, gently, to send it again as text.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const H = vi.hoisted(() => ({ msgs: [] as any[], sent: [] as any[], seq: 0, agents: [] as any[], flows: [] as any[] }));

vi.mock("@chatcenter/shared", async () => ({
  prisma: {
    message: {
      findFirst: vi.fn(async (a: any) => H.msgs.find((m) =>
        m.conversationId === a.where.conversationId && m.direction === a.where.direction
        && +m.createdAt >= +a.where.createdAt.gte && m.metadata?.systemEvent === a.where.metadata.equals) ?? null),
      create: vi.fn(async (a: any) => { const m = { id: `m${++H.seq}`, createdAt: new Date(), ...a.data }; H.msgs.push(m); return m; }),
      findMany: vi.fn(async (a: any) => H.msgs.filter((m) => m.conversationId === a.where.conversationId && m.direction === a.where.direction)),
    },
    conversation: { update: vi.fn(async () => ({})) },
    aIAgent: { findFirst: vi.fn(async (a: any) => H.agents.find((x) => x.id === a.where.id && x.status === a.where.status) ?? null) },
    chatbotFlow: { findMany: vi.fn(async (a: any) => H.flows.filter((f) => f.isActive && f.triggerType === a.where.triggerType)) },
  },
  withCrossTenantAccess: (fn: any) => fn(),
  outgoingMessageQueue: { add: vi.fn(async (_n: string, job: any) => { H.sent.push(job); }) },
  publishEvent: vi.fn(async () => undefined),
}));

// The automation runner's own trigger matching is used for real; only the walker it imports is stubbed.
vi.mock("../services/flow-executor.service", () => ({ executeSubFlow: vi.fn(), executeWebhookFlow: vi.fn(), isMarketingRun: vi.fn(() => false) }));

import { handleUndeliverable, undeliverableAction, RESEND_ASK, RESEND_ASK_GAP_MS } from "../services/undeliverable-message.service";

// Her payload's shape, as stored on the message (metadata.unsupported).
const unavailable = { unsupported: { providerType: "unsupported", errors: [{ code: 131060, title: "This message is unavailable." }], raw: { type: "unsupported", unsupported: { type: "unknown" } } } };
const album = { unsupported: { providerType: "unsupported", errors: [{ code: 131051 }], raw: { type: "unsupported", unsupported: { type: "album" } } } };
const reaction = { unsupported: { providerType: "reaction", errors: [], raw: { type: "reaction" } } };

// By default an AI-served conversation: its employee is ACTIVE and answers it.
const aiConv = { id: "c1", tenantId: "t1", channel: "WHATSAPP", channelAccountId: "ca1", status: "OPEN", assignedAiAgentId: "a1", handledBy: "ai_agent", assignedAgentId: null, isHandedOver: false };
const input = (over: Record<string, unknown> = {}) => ({
  tenantId: "t1", conversationId: "c1", channel: "WHATSAPP", channelAccountId: "ca1",
  recipientExternalId: "972500004815", metadata: unavailable, detectedLocale: null, humanOwned: false, conversation: aiConv as any, ...over,
});
// A new conversation nobody routed yet (prod GOTCHA's prospects).
const fresh = { ...aiConv, assignedAiAgentId: null, handledBy: null };
const route = (over: Record<string, unknown> = {}) => ({ id: "f1", isActive: true, triggerType: "conversation_started", triggerConfig: { channels: ["WHATSAPP"] }, nodes: [{ id: "t", type: "trigger" }, { id: "h", type: "hand_to_ai", data: { aiAgentId: "a1" } }], ...over });

beforeEach(() => {
  H.msgs = []; H.sent = []; H.seq = 0;
  H.agents = [{ id: "a1", status: "ACTIVE" }]; H.flows = [];
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

describe("an undeliverable WhatsApp message", () => {
  it("asks once, in Hebrew by default, as the system, and never says 'unsupported'", async () => {
    expect(await handleUndeliverable(input())).toBe(true);
    expect(H.sent).toHaveLength(1);
    expect(H.sent[0].body).toBe(RESEND_ASK.he);
    expect(H.sent[0].senderName).toBe("System");
    expect(H.sent[0].recipientExternalId).toBe("972500004815");
    for (const t of Object.values(RESEND_ASK)) expect(t).not.toMatch(/נתמכ|unsupported|support/i);
  });

  it("in English for an English conversation", async () => {
    await handleUndeliverable(input({ detectedLocale: "en-US" }));
    expect(H.sent[0].body).toBe(RESEND_ASK.en);
  });

  it("not twice within ten minutes; again after", async () => {
    await handleUndeliverable(input());
    await handleUndeliverable(input());
    expect(H.sent).toHaveLength(1);
    H.msgs[0].createdAt = new Date(Date.now() - RESEND_ASK_GAP_MS - 1000);
    await handleUndeliverable(input());
    expect(H.sent).toHaveLength(2);
  });

  it("an album (its pictures follow as their own messages), a reaction, or a person owning the chat: handled, nothing sent", async () => {
    expect(await handleUndeliverable(input({ metadata: album }))).toBe(true);
    expect(await handleUndeliverable(input({ metadata: reaction }))).toBe(true);
    expect(await handleUndeliverable(input({ humanOwned: true }))).toBe(true);
    expect(H.sent).toHaveLength(0);
  });

  it("an ordinary message is not this service's", async () => {
    expect(undeliverableAction({ contacts: [] })).toBeNull();
    expect(undeliverableAction(null)).toBeNull();
    expect(await handleUndeliverable(input({ metadata: { edited: { originalExternalId: "w" } } }))).toBe(false);
    expect(H.sent).toHaveLength(0);
  });

  it("the worker runs it before automations, the playbook and the AI, and stops when handled; the placeholder sets no language", () => {
    const src = readFileSync(join(__dirname, "../workers/incoming.worker.ts"), "utf8");
    const at = src.indexOf("await handleUndeliverable({");
    expect(at).toBeGreaterThan(0);
    expect(src.indexOf("if (handled) return;", at)).toBeGreaterThan(at);
    expect(at).toBeLessThan(src.indexOf("automationsForInbound({"));
    expect(src).toContain("if ((producerMetadata as any)?.unsupported) return;\n      const { recordDetectedLocaleIfMissing }");
  });
});

describe("★ only for the AI, never for a person's conversation (2026-12-01, prod GOTCHA: 7 asks to prospects of a number its owner runs from the app)", () => {
  it("no AI employee serves the channel: nothing sent", async () => {
    expect(await handleUndeliverable(input({ conversation: fresh }))).toBe(true);
    // A routing automation for another channel, or to a paused employee, serves nobody here either.
    H.flows = [route({ triggerConfig: { channels: ["INSTAGRAM"] } })];
    await handleUndeliverable(input({ conversation: fresh }));
    H.flows = [route()]; H.agents = [{ id: "a1", status: "PAUSED" }];
    await handleUndeliverable(input({ conversation: fresh }));
    // The conversation's own employee no longer active: nobody answers.
    await handleUndeliverable(input());
    expect(H.sent).toHaveLength(0);
  });
  it("a routing automation hands this channel (or this number) to an active employee: asked", async () => {
    H.flows = [route()];
    await handleUndeliverable(input({ conversation: fresh }));
    H.msgs = [];
    H.flows = [route({ triggerConfig: { channelAccountIds: ["ca1"] } })];
    await handleUndeliverable(input({ conversation: fresh }));
    expect(H.sent).toHaveLength(2);
  });
  it("a person wrote in the conversation (the WhatsApp Business app, its away message, the inbox): nothing sent", async () => {
    for (const m of [{ metadata: { source: "whatsapp_business_app" } }, { metadata: { source: "whatsapp_business_app_auto" } }, { senderName: "owner@gotcha.co.il" }]) {
      H.msgs = [{ id: "p", conversationId: "c1", direction: "OUTBOUND", createdAt: new Date(0), body: "היי", ...m }];
      expect(await handleUndeliverable(input())).toBe(true);
    }
    expect(H.sent).toHaveLength(0);
  });
  it("an AI-served conversation where only the AI and the system wrote: still asked", async () => {
    H.msgs = [{ id: "b", conversationId: "c1", direction: "OUTBOUND", createdAt: new Date(0), senderName: "AI Bot", metadata: {} }];
    await handleUndeliverable(input());
    expect(H.sent).toHaveLength(1);
  });
});

