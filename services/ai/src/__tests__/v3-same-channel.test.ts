/**
 * Support gap 4 (2026-12-08, prod audit cmxeo3gi): on WhatsApp the reply said "you can send the team a WhatsApp". The
 * employee never sends the customer to the channel they are writing on.
 *
 * (Harness as in v3-unclear-ask.) A short reply that names nothing, with no product in the conversation (2026-12-08, prod, audit cmxejbu9a: "שלום\nכמה?"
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

import { runV3Turn } from "../services/reply-engine/v3/engine";
import { sameChannelRedirect } from "../services/reply-engine/v3/same-channel";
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

describe("★ sameChannelRedirect", () => {
  it("★ the prod sentence on WhatsApp", () => {
    const reply = "אין לי קישור ישיר לקטגוריה הזו. אפשר לשלוח הודעה לצוות בוואטסאפ ולבקש קישור.";
    expect(sameChannelRedirect(reply, "WHATSAPP")).toBe("אפשר לשלוח הודעה לצוות בוואטסאפ ולבקש קישור.");
  });
  it("the same sentence in the website chat is fine (another channel)", () => {
    expect(sameChannelRedirect("אפשר לשלוח הודעה לצוות בוואטסאפ ולבקש קישור.", "WEBCHAT")).toBeNull();
  });
  it("a wa.me link on WhatsApp, an email ask on email, the site chat on the site chat, English too", () => {
    expect(sameChannelRedirect("לפרטים: https://wa.me/972500000000", "WHATSAPP")).not.toBeNull();
    expect(sameChannelRedirect("אפשר לשלוח לנו מייל עם הפרטים.", "GMAIL")).not.toBeNull();
    expect(sameChannelRedirect("אפשר לכתוב לנו בצ'אט באתר.", "WEBCHAT")).not.toBeNull();
    expect(sameChannelRedirect("You can send us a WhatsApp message.", "WHATSAPP")).not.toBeNull();
  });
  it("mentioning the channel without sending them there is fine", () => {
    expect(sameChannelRedirect("ההודעות בוואטסאפ נענות עד 18:00.", "WHATSAPP")).toBeNull();
    expect(sameChannelRedirect("נציג ימשיך איתך כאן בשיחה.", "WHATSAPP")).toBeNull();
  });
});

describe("★ through the engine on WhatsApp", () => {
  it("★ the redirect is re-asked; a second draft that still does it loses that sentence", async () => {
    H.history = [{ direction: "INBOUND", body: "יש לכם קישור לדגים?", createdAt: new Date() }];
    const { seen, d } = deps();
    const bad = "אין לי קישור ישיר לקטגוריה הזו. אפשר לשלוח הודעה לצוות בוואטסאפ ולבקש קישור.";
    (d as any).generate = vi.fn(async (o: any) => { seen.push(o); return respond({ reply: bad }, `r${seen.length}`); });
    const r = await runV3Turn({ ...IN, incomingMessage: "יש לכם קישור לדגים?" }, d as any);
    expect((r.trace as any).firstDraft.reasons.join(" ")).toMatch(/already on Whatsapp/);
    expect(JSON.stringify(seen[1]?.messages ?? [])).toMatch(/never send them to the channel they are writing on/);
    expect(r.reply ?? "").not.toMatch(/וואטסאפ/);
  });
  it("the prefix tells the model about its channel", async () => {
    H.history = [{ direction: "INBOUND", body: "היי", createdAt: new Date() }];
    const { seen, d } = deps();
    await runV3Turn({ ...IN, incomingMessage: "יש לכם קישור לדגים?" }, d as any);
    expect(JSON.stringify(seen[0]?.messages ?? [])).toContain("Never tell them to write, send a message or");
  });
});
