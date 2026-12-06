/** The newest message first, and no re-ask of a given detail, through the engine (2026-12-04, Supervisor's dev demo). */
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
    aIAgent: { findUnique: vi.fn(async () => ({ id: "a1", tenantId: "t1", name: "Noa", role: "sales", model: null, style: H.style, customGuardrails: H.rules, ...((H as any).agent ?? {}) })) },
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

beforeEach(() => { H.history = []; H.company = { organizationName: "Demo Studio" }; H.rules = null; H.state = { ...H.state, facts: {} }; });

describe("★ the engine: the newest message is answered", () => {
  it("Strongful turn 3: the hours were the not-stated part; the leftover exchange half does not go as the answer", async () => {
    // As on dev: the draft used a banned phrase, the style re-ask came back no better and the first was kept.
    const draft = "שעות הפתיחה בגלילות לא מופיעות במידע שיש לי. אפשר להחליף דרך פורטל ההחלפות באתר, וההחלפה הראשונה בחינם.";
    const d = deps([respond({ reply: draft }), respond({ reply: draft }, "r2")]);
    // Turn 3 of a real conversation: an earlier ask and a bot reply came before.
    H.history = [
      { direction: "INBOUND", body: "איך מחליפים מידה?", createdAt: new Date(Date.now() - 20000) },
      { direction: "OUTBOUND", body: "אפשר להחליף דרך פורטל ההחלפות באתר.", createdAt: new Date(Date.now() - 10000) },
      { direction: "INBOUND", body: "מה שעות הפתיחה בגלילות?", createdAt: new Date() },
    ];
    const r = await runV3Turn({ ...IN, incomingMessage: "מה שעות הפתיחה בגלילות?" }, d);
    expect((r.trace as any).cutLostNewest).toBe(true);
    expect(r.reply ?? "").not.toMatch(/פורטל ההחלפות/);
    expect(r.handoff).not.toBeNull();
  });
});

describe("★ dev 3x of c04017327 (2026-12-05), c6e76097 turn 3: a colour answered in the variation's own name (as a product turn: \"יש בצבע חום?\")", () => {
  const history = () => [
    { direction: "INBOUND", body: "ליומיום ולפילאטיס", createdAt: new Date(Date.now() - 20000) },
    { direction: "OUTBOUND", body: "ל-Lisse טייץ מתרחב V יש בד אוורירי.", createdAt: new Date(Date.now() - 10000) },
    { direction: "INBOUND", body: "יש בצבע חום?", createdAt: new Date() },
  ];
  // As on dev: a draft that failed a check (the phrase the Strongful case used), the same draft back on the re-ask.
  const draft = "גוון חום לא מופיע במידע שיש לי. כן, יש את Lisse טייץ מתרחב V במוקה, במידות XXS עד XXL.";
  const run = async (option: string) => {
    const runTools = vi.fn(async (_env: any, calls: any[]) => calls.map((c) => ({ callId: c.id, tool: c.function.name, args: {}, decision: "allow", content: JSON.stringify({ ok: true, result: [{ id: 91, attributes: [{ name: "צבע", option }, { name: "מידה", option: "XXS" }], stock_status: "instock" }] }), ms: 5, outcome: "ok" })));
    const d = deps([toolCall("woocommerce.list_product_variations", { product_id: 2590 }), respond({ reply: draft }, "r2"), respond({ reply: draft }, "r3")], { runTools });
    H.history = history();
    return runV3Turn({ ...IN, incomingMessage: "יש בצבע חום?" }, d);
  };
  it("the variations read this turn hold the value the sent sentence names: it answers her, no 'leftover' hand-over", async () => {
    const r = await run("מוקה");
    expect((r.trace as any).cutLostNewest).toBeUndefined();
    expect(String((r.trace as any).handoffWhy ?? "")).not.toMatch(/leftover/);
    expect(r.reply ?? "").toMatch(/מוקה/);
  });
  it("a value the variations do not hold answers nothing, and a size named answers no colour: the leftover hand-over stands", async () => {
    const r = await run("שחור");
    expect((r.trace as any).cutLostNewest).toBe(true);
  });
});

describe("★ no leftover on a first message (Supervisor's 3x replay of d8d0bb758, c58080fe turn 1)", () => {
  it("the same cut on the conversation's first message: no 'leftover' hand-over", async () => {
    const draft = "שעות הפתיחה בגלילות לא מופיעות במידע שיש לי. אפשר להחליף דרך פורטל ההחלפות באתר, וההחלפה הראשונה בחינם.";
    const d = deps([respond({ reply: draft }), respond({ reply: draft }, "r2")]);
    const r = await runV3Turn(say("מה שעות הפתיחה בגלילות?"), d);
    expect((r.trace as any).cutLostNewest).toBeUndefined();
    expect(String((r.trace as any).handoffWhy ?? "")).not.toMatch(/leftover/);
  });
});

describe("★ the engine: a detail already given is not asked again", () => {
  it("Medina turn 8: the re-ask names the detail on the card, and the second draft goes", async () => {
    H.state = { ...H.state, facts: { "מועד החתונה": "ספטמבר הבא" } };
    const d = deps([
      respond({ reply: "תודה 🤍 מה תאריך החתונה המשוער שלך?" }),
      respond({ reply: "תודה 🤍 באיזה סטודיו נוח לך, אשדוד או תל אביב?" }, "r2"),
    ]);
    const r = await runV3Turn(say("נועם"), d);
    expect(r.reply).toMatch(/באיזה סטודיו/);
    const sent = JSON.stringify((d.generate as any).mock.calls[1]?.[0] ?? (d.generate as any).mock.calls[1]);
    expect(sent).toContain("already gave it");
  });
  it("one re-ask at most: a second draft that still asks goes out as it is, never a hand-over", async () => {
    H.state = { ...H.state, facts: { "מועד החתונה": "ספטמבר הבא" } };
    const ask = "תודה 🤍 מה תאריך החתונה המשוער שלך?";
    const d = deps([respond({ reply: ask }), respond({ reply: ask }, "r2"), respond({ reply: "x" }, "r3")]);
    const r = await runV3Turn(say("נועם"), d);
    expect(r.handoff).toBeNull();
    expect(r.reply).toBe(ask);
    expect((d.generate as any).mock.calls.length).toBe(2);
  });
});

describe("★ the engine: the hand-over line is the agent's own", () => {
  it("a hand-over the engine writes uses the agent's escalationMessage", async () => {
    (H as any).agent = { escalationMessage: "אני מעבירה את השיחה לנציגה מהסטודיו, שתמשיך מכאן." };
    const d = deps([respond({ reply: "", handoff: "person_requested: the customer asks for a person" })]);
    const r = await runV3Turn(say("אני רוצה לדבר עם נציגה"), d);
    expect(r.handoff).not.toBeNull();
    expect(r.reply).toBe("אני מעבירה את השיחה לנציגה מהסטודיו, שתמשיך מכאן.");
    (H as any).agent = {};
  });
});


describe("★ the engine: her budget said back is no undeclared price", () => {
  it("Medina turn 4: the warm reply goes whole, with no re-ask", async () => {
    const warm = "וואו, מבינות לגמרי 🤍 בתקציב של עד 10,000 ש״ח כדאי לדבר עם הצוות בטלפון כדי למצוא יחד את הפתרון המתאים. איך קוראים לך ומה מספר הטלפון שלך?";
    const d = deps([respond({ reply: warm })]);
    const r = await runV3Turn(say("התקציב שלי עד 10 אלף"), d);
    expect(r.trace.reasked).toBe(false);
    expect(r.reply).toContain("בתקציב של עד 10,000");
  });
});

describe("★ the engine: 'here are' with no product named", () => {
  it("one soft re-ask: a second draft that still names none goes out, never a hand-over", async () => {
    const draft = "בטח! הנה כמה דגמים עם תחרה ומחוך שיכולים להתאים לך 🤍";
    const d = deps([respond({ reply: draft }), respond({ reply: draft }, "r2"), respond({ reply: "x" }, "r3")]);
    const r = await runV3Turn(say("אפשר לראות שמלות?"), d);
    expect(r.handoff).toBeNull();
    expect(r.reply).toBe(draft);
    expect((d.generate as any).mock.calls.length).toBe(2);
    expect(JSON.stringify((d.generate as any).mock.calls[1])).toContain("names none of the products");
  });
});
