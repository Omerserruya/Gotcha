/** The Medina turn through the engine (2026-12-04, P0): a promise of a person is handed over, and the judge failing is counted. */
import { describe, it, expect, vi, beforeEach } from "vitest";

const H = vi.hoisted(() => ({
  history: [] as any[],
  state: { stage: null, intent: null, facts: {}, offeredItems: [], pending: [], activeSkill: null, summary: null, summaryUpTo: null, turnCount: 0 } as any,
  saved: [] as any[],
  stores: [] as any[],
  style: {} as any,
  conv: {} as any,
  rules: null as any,
  company: { organizationName: "Demo Store" } as any,
}));
vi.mock("@chatcenter/shared", async (orig) => ({
  ...((await orig()) as any),
  prisma: {
    conversation: { findFirst: vi.fn(async () => ({ id: "c1", tenantId: "t1", channel: "WHATSAPP", customerExternalId: "972500000000", aiAgentId: "a1", ...H.conv })) },
    aIAgent: { findUnique: vi.fn(async () => ({ id: "a1", tenantId: "t1", name: "Noa", role: "sales", model: null, style: H.style, customGuardrails: H.rules })) },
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
vi.mock("../services/company-context.service", async (orig) => ({ ...((await orig()) as any), getCompanyContext: async () => H.company }));
vi.mock("../services/historical-intelligence/memory-block.service", async (orig) => ({ ...((await orig()) as any), renderHistoricalMemoryBlock: async () => "" }));
vi.mock("../services/reply-engine/state", async (orig) => ({ ...((await orig()) as any), loadState: async () => H.state, saveState: vi.fn(async (...a: any[]) => { H.saved.push(a[4]); }) }));
vi.mock("../services/reply-engine/surface", async (orig) => ({ ...((await orig()) as any), buildSurface: async () => ({ tools: [{ type: "function", function: { name: "woocommerce.cancel_order" } }, { type: "function", function: { name: "woocommerce.get_order" } }, { type: "function", function: { name: "woocommerce.list_products" } }], names: [], dropped: { policy: [], cap: [] } }) }));
vi.mock("../services/reply-engine/skills", async (orig) => ({ ...((await orig()) as any), loadEngineSkills: async () => [] }));
vi.mock("../services/connectors/integration-framework", () => ({ executeAdapterTool: vi.fn(), registerAdapter: vi.fn() }));

import { runV3Turn } from "../services/reply-engine/v3/engine";
import { v3Enabled } from "../services/reply-engine/v3/flags";
import { keywordCues, taskType, smallTalk, CUE_PHRASES, embeddingCues, resetCueCache } from "../services/reply-engine/v3/cues";
import { verifyTurn } from "../services/reply-engine/v3/verify";
import { nextCard, saidByCustomer } from "../services/reply-engine/v3/card";
import { buildV3Prefix } from "../services/reply-engine/v3/prompt";

const HAND = "מעבירים אותך עכשיו לטיפול של נציג אנושי שימשיך מכאן.";
const respond = (a: any, id = "r1") => ({ content: "", toolCalls: [{ id, type: "function", function: { name: "respond", arguments: JSON.stringify({ claims: [], handoff: null, ...a }) } }], usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120, cached_tokens: 80 } });
const toolCall = (name: string, args: any, id = "t1") => ({ content: "", toolCalls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }], usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110, cached_tokens: 0 } });

function deps(responses: any[], extra: any = {}) {
  const generate = vi.fn(async () => { const r = responses.shift(); if (!r) throw new Error("no more model responses"); return r; });
  const knowledge = vi.fn(async () => "מדיניות: החלפה תוך 14 יום. בסיס : פרספקס.");
  const adapter = vi.fn(async (o: any) => (/list_products/.test(o.toolFunctionName) ? { ok: true, result: [{ id: 7, name: "משטח הזזה", price: "149", stock_status: "instock", description: "בסיס : פרספקס" }] } : { ok: true, result: [{ id: 97837, status: "processing", total: "149" }] }));
  const runTools = vi.fn(async (_env: any, calls: any[]) => calls.map((c) => ({ callId: c.id, tool: c.function.name, args: {}, decision: "allow", content: /cancel/.test(c.function.name) ? "{\"ok\":true,\"status\":\"cancelled\"}" : "{\"status\":\"processing\"}", ms: 5, outcome: "ok" })));
  const markSideEffect = vi.fn(async () => {});
  const audit = vi.fn(async () => ({ id: "au1" }));
  return { generate, knowledge, adapter, runTools, markSideEffect, audit, embed: vi.fn(async (xs: string[]) => xs.map((x) => (Object.values(CUE_PHRASES).flat().includes(x) ? [1, 0] : [0, 1]))), now: () => Date.now(), ...extra };
}
const IN = { tenantId: "t1", conversationId: "c1", aiAgentId: "a1", turnId: "turn1" };
const say = (body: string) => { H.history = [{ direction: "INBOUND", body, createdAt: new Date() }]; return { ...IN, incomingMessage: body }; };

beforeEach(() => { H.history = []; H.company = { organizationName: "Demo Studio" }; H.rules = null; });

describe("★ the engine: a promised person is a hand-over", () => {
  it("the Medina line with handoff null: handed over as promised_person, the reply kept", async () => {
    const line = "תודה רבה, קיבלתי את השם והטלפון. נציגת הסטודיו תמשיך איתך לתיאום הפגישה.";
    const d = deps([respond({ reply: line })]);
    const r = await runV3Turn(say("דנה, 0541112222"), d);
    expect(r.handoff).toEqual({ reason: "promised_person" });
    expect(r.reply).toBe(line);
    expect(r.trace.outcome).toBe("handoff");
    expect((r.trace as any).personPromise).toBe("promised_person");
    expect(r.result.escalation).toMatchObject({ reason: "promised_person", customerLine: line });
  });
  it("an invitation to contact the team stays an answer", async () => {
    const d = deps([respond({ reply: "אפשר לפנות לצוות שלנו בכל שאלה, ונשמח לעזור." })]);
    const r = await runV3Turn(say("תודה"), d);
    expect(r.handoff).toBeNull();
  });
  it("★ the owner-rule judge failing is counted in the trace", async () => {
    H.rules = ["לא להמליץ על חנויות מתחרות"];
    const d = deps([respond({ reply: "יש לנו שמלות כלה בכמה סגנונות שונים." })], { ruleCheck: async () => { throw Object.assign(new Error("judge timeout"), { name: "CallTimeout" }); } });
    const r = await runV3Turn(say("אילו שמלות יש לכם?"), d);
    expect((r.trace as any).ownerRuleCheck).toMatchObject({ ok: false, why: "late" });
    expect((r.trace as any).checksFailed).toEqual(["owner_rule_check:late"]);
  });
});
