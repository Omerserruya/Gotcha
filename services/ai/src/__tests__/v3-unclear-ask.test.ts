/**
 * A short reply that names nothing, with no product in the conversation (2026-12-08, prod, audit cmxejbu9a: "שלום\nכמה?"
 * searched the store for its own words, the model read a random hit with get_product and quoted 190 for an item of 1600;
 * the claims check passed, the price was real). No product is read or offered; the employee asks what is meant.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const H = vi.hoisted(() => ({
  history: [] as any[],
  state: { stage: null, intent: null, facts: {}, offeredItems: [], pending: [], activeSkill: null, summary: null, summaryUpTo: null, turnCount: 0 } as any,
  stores: [{ integration: { slug: "woocommerce" } }] as any[],
}));
vi.mock("@chatcenter/shared", async (orig) => ({
  ...((await orig()) as any),
  prisma: {
    conversation: { findFirst: vi.fn(async () => ({ id: "c1", tenantId: "t1", channel: "WHATSAPP", customerExternalId: "972500000000", aiAgentId: "a1" })) },
    aIAgent: { findUnique: vi.fn(async () => ({ id: "a1", tenantId: "t1", name: "Noa", role: "sales", model: null, style: {}, customGuardrails: null })) },
    message: { findMany: vi.fn(async () => H.history) },
    tenantIntegration: { findMany: vi.fn(async () => H.stores) },
    approvalRequest: { findMany: vi.fn(async () => []) },
    contact: { findFirst: vi.fn(async () => ({ id: "ct1" })) },
    businessPolicy: { findUnique: vi.fn(async () => null) },
    auditLog: { create: vi.fn(async () => ({ id: "au1" })) },
  },
}));
vi.mock("../services/ai.service", async (orig) => ({ ...((await orig()) as any), generateResponse: vi.fn(), generateEmbeddings: vi.fn(), platformPaidScope: { run: (_: any, f: any) => f() } }));
vi.mock("../lib/agent-model", () => ({ resolveAgentModel: () => "main-model" }));
vi.mock("../services/conversation-history.service", async (orig) => ({ ...((await orig()) as any), loadRecentHistory: async () => H.history, historyChatMessages: (h: any[]) => h.map((m) => ({ role: m.direction === "INBOUND" ? "user" : "assistant", content: m.body })), earlierNote: () => "", isPersonOutbound: () => false }));
vi.mock("../services/company-context.service", async (orig) => ({ ...((await orig()) as any), getCompanyContext: async () => ({ organizationName: "Demo Studio" }) }));
vi.mock("../services/historical-intelligence/memory-block.service", async (orig) => ({ ...((await orig()) as any), renderHistoricalMemoryBlock: async () => "" }));
vi.mock("../services/reply-engine/state", async (orig) => ({ ...((await orig()) as any), loadState: async () => H.state, saveState: vi.fn(async () => {}) }));
vi.mock("../services/reply-engine/surface", async (orig) => ({ ...((await orig()) as any), buildSurface: async () => ({ tools: [{ type: "function", function: { name: "woocommerce.get_product" } }, { type: "function", function: { name: "woocommerce.list_products" } }, { type: "function", function: { name: "woocommerce.get_order" } }], names: [], dropped: { policy: [], cap: [] } }) }));
vi.mock("../services/reply-engine/skills", async (orig) => ({ ...((await orig()) as any), loadEngineSkills: async () => [] }));
vi.mock("../services/connectors/integration-framework", () => ({ executeAdapterTool: vi.fn(), registerAdapter: vi.fn() }));

import { runV3Turn, UNCLEAR_ASK_NOTE } from "../services/reply-engine/v3/engine";
import { CUE_PHRASES } from "../services/reply-engine/v3/cues";

const respond = (a: any, id = "r1") => ({ content: "", toolCalls: [{ id, type: "function", function: { name: "respond", arguments: JSON.stringify({ claims: [], handoff: null, ...a }) } }], usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120, cached_tokens: 80 } });
function deps() {
  const seen: any[] = [];
  const generate = vi.fn(async (o: any) => { seen.push(o); return respond({ reply: "על איזה מוצר מדובר?" }); });
  const adapter = vi.fn(async () => ({ ok: true, result: [{ id: 7, name: "Random hit", price: "190", stock_status: "instock" }] }));
  return { seen, d: { generate, knowledge: vi.fn(async () => ""), adapter, runTools: vi.fn(async () => []), markSideEffect: vi.fn(async () => {}), audit: vi.fn(async () => ({ id: "au1" })), embed: vi.fn(async (xs: string[]) => xs.map((x) => (Object.values(CUE_PHRASES).flat().includes(x) ? [1, 0] : [0, 1]))), now: () => Date.now(), storeNames: vi.fn(async () => ["שמלות"]) } };
}
const IN = { tenantId: "t1", conversationId: "c1", aiAgentId: "a1", turnId: "turn1" };
const toolNames = (o: any) => (o?.tools ?? []).map((t: any) => t?.function?.name);
const promptText = (o: any) => JSON.stringify(o?.messages ?? []);

beforeEach(() => { H.state = { ...H.state, facts: {}, offeredItems: [] }; });

describe("★ a short reply that names nothing", () => {
  it("★ 'שלום\\nכמה?' with no product in the conversation: no product cue, no product tools, the ask-what-is-meant note", async () => {
    H.history = [
      { direction: "OUTBOUND", body: "ההזמנה שלך יצאה למשלוח.", createdAt: new Date(Date.now() - 60_000) },
      { direction: "INBOUND", body: "שלום\nכמה?", createdAt: new Date() },
    ];
    const { seen, d } = deps();
    const r = await runV3Turn({ ...IN, incomingMessage: "שלום\nכמה?" }, d as any);
    expect((r.trace as any).cues.products).toBe(false);
    expect((r.trace as any).cues.why).toContain("short_follow_up:no_target");
    expect(toolNames(seen[0])).not.toContain("woocommerce.get_product");
    expect(toolNames(seen[0])).not.toContain("woocommerce.list_products");
    expect(toolNames(seen[0])).toContain("woocommerce.get_order");
    expect(promptText(seen[0])).toContain("What is the customer asking about?");
    expect(d.adapter).not.toHaveBeenCalled();
  });
  it("a short reply with a word of its own still reads the store ('לבן', as before)", async () => {
    H.history = [{ direction: "INBOUND", body: "לבן", createdAt: new Date() }];
    const { seen, d } = deps();
    const r = await runV3Turn({ ...IN, incomingMessage: "לבן" }, d as any);
    expect((r.trace as any).cues.products).toBe(true);
    expect(toolNames(seen[0])).toContain("woocommerce.get_product");
    expect(promptText(seen[0])).not.toContain("What is the customer asking about?");
  });
  it("a size in numbers still reads the store ('38')", async () => {
    H.history = [{ direction: "INBOUND", body: "38", createdAt: new Date() }];
    const { d } = deps();
    const r = await runV3Turn({ ...IN, incomingMessage: "38" }, d as any);
    expect((r.trace as any).cues.products).toBe(true);
  });
  it("★ 'כמה?' while a product is in play: read with that product, no note", async () => {
    H.state = { ...H.state, offeredItems: [{ ref: "1428", title: "Astra טייץ פס סיליקון" }] };
    H.history = [
      { direction: "OUTBOUND", body: "יש לנו את Astra טייץ פס סיליקון.", createdAt: new Date(Date.now() - 60_000) },
      { direction: "INBOUND", body: "כמה?", createdAt: new Date() },
    ];
    const { seen, d } = deps();
    const r = await runV3Turn({ ...IN, incomingMessage: "כמה?" }, d as any);
    expect((r.trace as any).cues.products).toBe(true);
    expect(toolNames(seen[0])).toContain("woocommerce.get_product");
    expect(promptText(seen[0])).not.toContain("What is the customer asking about?");
  });
  it("the note is generic: no store or tenant words", () => {
    expect(UNCLEAR_ASK_NOTE).not.toMatch(/[֐-׿]/);
    // Dev 3x of 8f259708e: "כמה עולה איזה מוצר או על איזה נושא מדובר?" echoed her word: a natural question, no echo.
    expect(UNCLEAR_ASK_NOTE).toContain("Do not repeat their words back");
    expect(UNCLEAR_ASK_NOTE).toContain("do not offer a list of choices");
  });
});
