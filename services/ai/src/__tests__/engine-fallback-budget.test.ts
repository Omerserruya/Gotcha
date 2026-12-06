/**
 * A turn that answers for a failed engine turn (v3 threw, today's path answers) skips the budget's standing caps
 * (per-conversation, per-tenant-day): the merchant's only limit is their credits (Omer 2026-12-06). The per-turn cap
 * still applies. Legacy and sandbox turns keep every cap.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const STOP = "STOP_AFTER_PREFLIGHT";
const usage = vi.hoisted(() => ({ tenantDay: 0, conversation: 0, asked: [] as string[] }));
// Answers only what the reply path reads up to and including the budget preflight; anything after it throws STOP,
// so a test can tell "refused at the preflight" from "went past it".
const db = vi.hoisted(() => {
  const known: Record<string, any> = {
    aIAgent: { findUnique: async () => ({ id: "ag1", tenantId: "t1", status: "ACTIVE", model: null }) },
    tenant: { findUnique: async () => ({ defaultCountryCode: "IL" }) },
    conversation: { findFirst: async () => ({ id: "c1", tenantId: "t1", channel: "WHATSAPP", customerExternalId: "x" }) },
    usageLog: {
      aggregate: async ({ where }: any) => {
        const scope = where?.tenantId ? "tenant" : "conversation";
        usage.asked.push(scope);
        return { _sum: { tokensEquivalent: scope === "tenant" ? usage.tenantDay : usage.conversation } };
      },
    },
    auditLog: { create: async () => ({}) },
  };
  return new Proxy(known, {
    get(target, model: string) {
      if (model in target) return target[model];
      if (model === "then" || typeof model === "symbol") return undefined;
      return new Proxy({}, { get: () => async () => { throw new Error(STOP); } });
    },
  });
});
vi.mock("@chatcenter/shared", async (orig) => ({ ...((await orig()) as any), prisma: db }));
vi.mock("../services/reply-engine/v3/flags", async (orig) => ({ ...((await orig()) as any), v3Enabled: () => true }));
vi.mock("../services/reply-engine/v3/engine", async (orig) => ({
  ...((await orig()) as any),
  runV3Turn: vi.fn(async () => { throw new Error("v3 exploded"); }),
}));

import { generateAIBotReply } from "../services/ai-bot.service";
import { createTurnBudget } from "../services/cost-budget.service";

const caps = { perTenantDaily: 5_000_000, perConversation: 250_000, perTurn: 60_000 };
const turn = (extra: Record<string, unknown> = {}) =>
  generateAIBotReply({ tenantId: "t1", conversationId: "c1", aiAgentId: "ag1", incomingMessage: "היי", ...extra } as any);

beforeEach(() => {
  usage.tenantDay = 6_000_000; // over the 5M default
  usage.conversation = 300_000; // over the 250k default
  usage.asked = [];
  delete process.env.AI_BUDGET_TOKENS_PER_TENANT_DAY;
  delete process.env.AI_BUDGET_TOKENS_PER_CONVERSATION;
});

describe("the budget: an engine fallback skips the standing caps only", () => {
  it("a default turn over the tenant-day cap is refused", async () => {
    usage.conversation = 0;
    await expect(createTurnBudget({ tenantId: "t1", conversationId: "c1", capsOverride: caps }).preflight()).rejects.toMatchObject({ scope: "tenant_day" });
  });
  it("a default turn over the conversation cap is refused", async () => {
    await expect(createTurnBudget({ tenantId: "t1", conversationId: "c1", capsOverride: caps }).preflight()).rejects.toMatchObject({ scope: "conversation" });
  });
  it("an engine fallback over both is not refused, and does not even look", async () => {
    await expect(createTurnBudget({ tenantId: "t1", conversationId: "c1", capsOverride: caps, engineFallback: true }).preflight()).resolves.toBeUndefined();
    expect(usage.asked).toEqual([]);
  });
  it("the per-turn cap still trips on an engine fallback", () => {
    const b = createTurnBudget({ tenantId: "t1", conversationId: "c1", capsOverride: caps, engineFallback: true });
    b.addUsage(60_000);
    expect(b.exceededTurnCap()).toBe(true);
  });
});

describe("★ the reply path (prod 2026-12-06: every tenant on v3; the fallback ran the 5M preflight)", () => {
  it("v3 throws, the tenant is over 5M: the fallback goes past the preflight (no budget refusal)", async () => {
    const res = await turn().then((r) => r, (e) => e);
    expect(res).toBeInstanceOf(Error);
    expect((res as Error).message).toBe(STOP); // reached the work after the preflight
    expect(usage.asked).toEqual([]);
  });

  it("a sandbox turn over the cap is still refused at the preflight", async () => {
    usage.conversation = 0;
    const res = await turn({ sandbox: { enabled: true, writes: "safe" } });
    expect(res.reply).toBeNull();
    expect(res.escalation?.reason).toBe("budget_exceeded:tenant_day");
  });
});
