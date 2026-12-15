import { describe, it, expect, vi, beforeEach } from "vitest";

const H = vi.hoisted(() => ({
  history: [] as any[],
  state: { stage: null, intent: null, facts: {}, offeredItems: [], pending: [], activeSkill: null, summary: null, summaryUpTo: null, turnCount: 0 } as any,
  stores: [{ integration: { slug: "woocommerce" } }] as any[],
  conv: {} as any,
  im: { orderVerification: { enabled: true } } as any,
}));
vi.mock("@chatcenter/shared", async (orig) => ({
  ...((await orig()) as any),
  prisma: {
    conversation: { findFirst: vi.fn(async () => ({ id: "c1", tenantId: "t1", channel: "WEBCHAT", customerExternalId: "visitor_9f2", aiAgentId: "a1", ...H.conv })) },
    aIAgent: { findUnique: vi.fn(async () => ({ id: "a1", tenantId: "t1", name: "Noa", role: "sales", model: null, style: {}, customGuardrails: null, interactiveMessages: H.im, escalationMessage: (H as any).esc ?? null })) },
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
vi.mock("../services/company-context.service", async (orig) => ({ ...((await orig()) as any), getCompanyContext: async () => ({ organizationName: "Demo Store" }) }));
vi.mock("../services/historical-intelligence/memory-block.service", async (orig) => ({ ...((await orig()) as any), renderHistoricalMemoryBlock: async () => "" }));
vi.mock("../services/reply-engine/state", async (orig) => ({ ...((await orig()) as any), loadState: async () => H.state, saveState: vi.fn(async () => {}) }));
vi.mock("../services/reply-engine/surface", async (orig) => ({ ...((await orig()) as any), buildSurface: async () => ({ tools: [{ type: "function", function: { name: "woocommerce.get_order" } }, { type: "function", function: { name: "submit_verification_code" } }], names: [], dropped: { policy: [], cap: [] } }) }));
vi.mock("../services/reply-engine/skills", async (orig) => ({ ...((await orig()) as any), loadEngineSkills: async () => [] }));
vi.mock("../services/connectors/integration-framework", () => ({ executeAdapterTool: vi.fn(), registerAdapter: vi.fn() }));


import { runV3Turn } from "../services/reply-engine/v3/engine";
import { tagNote, pickedTag } from "../services/reply-engine/v3/conversation-tag";

const respond = (a: any, id = "r1") => ({ content: "", toolCalls: [{ id, type: "function", function: { name: "respond", arguments: JSON.stringify({ claims: [], handoff: null, answered: "asking", ...a }) } }], usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120, cached_tokens: 80 } });

function deps(responses: any[], names: string[] = ["Closed event", "Interested"]) {
  const generate = vi.fn(async () => { const r = responses.shift(); if (!r) throw new Error("no more model responses"); return r; });
  const tags = { names: vi.fn(async () => names), add: vi.fn(async () => ({ outcome: "added" })) };
  return {
    generate, tags,
    knowledge: vi.fn(async () => ""),
    runTools: vi.fn(async () => []),
    markSideEffect: vi.fn(async () => {}), audit: vi.fn(async () => ({ id: "au1" })),
    embed: vi.fn(async (xs: string[]) => xs.map(() => [0, 1])), now: () => Date.now(),
  } as any;
}
const IN = { tenantId: "t1", conversationId: "c1", aiAgentId: "a1", turnId: "turn1" };
const say = (body: string) => { H.history = [{ direction: "INBOUND", body, createdAt: new Date() }]; return { ...IN, incomingMessage: body }; };

beforeEach(() => { H.conv = {}; H.im = {}; H.stores = []; });

describe("the AI employee tags a conversation with one of the business's own tags", () => {
  it("a name the business has: added through the conversation service, the trace says so", async () => {
    const d = deps([respond({ reply: "שמחה לשמוע! מתי האירוע?", tag: "Interested" })]);
    const r = await runV3Turn(say("אני רוצה לסגור אירוע"), d);
    expect(r.reply).toBeTruthy();
    console.log("DBG", JSON.stringify({ names: d.tags.names.mock.calls.length, trace: (r.trace as any).tag, outcome: (r.trace as any).outcome, router: (r.trace as any).router, lane: (r.trace as any).lane, edge: (r.trace as any).edgeAction }));
    expect(d.tags.add).toHaveBeenCalledWith("t1", "c1", "Interested");
    expect((r.trace as any).tag).toEqual({ asked: "Interested", outcome: "added" });
  });

  it("a name the business does not have: nothing is written (never a new tag), the trace keeps what was asked", async () => {
    const d = deps([respond({ reply: "שמחה לשמוע! מתי האירוע?", tag: "VIP" })]);
    const r = await runV3Turn(say("אני רוצה לסגור אירוע"), d);
    expect(d.tags.add).not.toHaveBeenCalled();
    expect((r.trace as any).tag).toEqual({ asked: "VIP", outcome: "unknown" });
  });

  it("an archived tag is not in the list the engine gets, so it is an unknown name", async () => {
    // The conversation service lists only non-archived conversation tags (conversationTagNames).
    const d = deps([respond({ reply: "שמחה לשמוע! מתי האירוע?", tag: "Old tag" })], ["Interested"]);
    const r = await runV3Turn(say("אני רוצה לסגור אירוע"), d);
    expect(d.tags.add).not.toHaveBeenCalled();
    expect((r.trace as any).tag.outcome).toBe("unknown");
  });

  it("a tag and a hand-over in one turn: both happen", async () => {
    const d = deps([respond({ reply: "מעבירה לצוות שיחזור אליך עם הצעה.", handoff: "owner_rule: a closed event goes to the team", tag: "Closed event" })]);
    const r = await runV3Turn(say("סגרנו, תשלחו חוזה"), d);
    expect(r.handoff).not.toBeNull();
    expect(d.tags.add).toHaveBeenCalledWith("t1", "c1", "Closed event");
    expect((r.trace as any).tag.outcome).toBe("added");
  });

  it("no tag asked: no write, no trace entry; the model sees the names and that the owner's rules decide", async () => {
    const d = deps([respond({ reply: "היי! במה אפשר לעזור?", tag: null })]);
    const r = await runV3Turn(say("היי"), d);
    expect(d.tags.add).not.toHaveBeenCalled();
    expect((r.trace as any).tag).toBeUndefined();
    const sys = JSON.stringify(d.generate.mock.calls[0]);
    expect(sys).toContain("## Conversation tags this business uses");
    expect(sys).toContain("- Closed event");
  });

  it("a business with no tags: no block, and a tag the model names anyway is unknown", async () => {
    const d = deps([respond({ reply: "היי! במה אפשר לעזור?", tag: "Interested" })], []);
    const r = await runV3Turn(say("היי"), d);
    expect(JSON.stringify(d.generate.mock.calls[0])).not.toContain("## Conversation tags this business uses");
    expect(d.tags.add).not.toHaveBeenCalled();
    expect((r.trace as any).tag.outcome).toBe("unknown");
  });
});

describe("tag helpers", () => {
  it("pickedTag matches exactly (trimmed), nothing looser", () => {
    expect(pickedTag(" Interested ", ["Interested"])).toBe("Interested");
    expect(pickedTag("interested", ["Interested"])).toBeNull();
    expect(pickedTag("Interest", ["Interested"])).toBeNull();
    expect(pickedTag(null, ["Interested"])).toBeNull();
  });
  it("tagNote: null without names; with names it lists them and ties tagging to the owner's rules", () => {
    expect(tagNote([])).toBeNull();
    const n = tagNote(["אירוע סגור", "מתעניין"])!;
    expect(n).toContain("- אירוע סגור");
    expect(n).toContain("owner's rules");
    expect(n).toContain("never a new tag");
  });
});
