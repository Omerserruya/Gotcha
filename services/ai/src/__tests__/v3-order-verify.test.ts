/**
 * Order verification by code in the v3 turn (2026-12-04): on a channel that proves no identity the reply gives
 * nothing of an order before the code, and reads the same whether or not the order exists.
 */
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
    aIAgent: { findUnique: vi.fn(async () => ({ id: "a1", tenantId: "t1", name: "Noa", role: "sales", model: null, style: {}, customGuardrails: (H as any).rules ?? null, interactiveMessages: H.im, escalationMessage: (H as any).esc ?? null })) },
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
import { ORDER_VERIFY_LINES } from "../services/order-verification.service";
import { orderRefIn } from "../services/reply-engine/v3/order-verify-gate";
import { isPairAskSentence, hasPairAsk, sparePairAsk } from "../services/reply-engine/v3/order-pair-gate";

const respond = (a: any, id = "r1") => ({ content: "", toolCalls: [{ id, type: "function", function: { name: "respond", arguments: JSON.stringify({ claims: [], handoff: null, ...a }) } }], usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120, cached_tokens: 80 } });

function gate(over: any = {}) {
  return {
    latest: vi.fn(async () => null as any),
    confirm: vi.fn(async () => "verified" as const),
    start: vi.fn(async () => "requested" as const),
    granted: vi.fn(async () => false),
    ...over,
  };
}
function deps(responses: any[], orderGate: any) {
  const generate = vi.fn(async () => { const r = responses.shift(); if (!r) throw new Error("no more model responses"); return r; });
  const adapter = vi.fn(async () => ({ ok: true, result: { id: 12345, status: "processing", total: "149", billing: { phone: "0541112222", email: "a@b.co" } } }));
  return {
    generate, adapter, orderGate,
    knowledge: vi.fn(async () => ""),
    runTools: vi.fn(async (_e: any, calls: any[]) => calls.map((c) => ({ callId: c.id, tool: c.function.name, args: {}, decision: "allow", content: "{\"status\":\"processing\"}", ms: 5, outcome: "ok" }))),
    markSideEffect: vi.fn(async () => {}), audit: vi.fn(async () => ({ id: "au1" })),
    embed: vi.fn(async (xs: string[]) => xs.map(() => [0, 1])), now: () => Date.now(),
  } as any;
}
const IN = { tenantId: "t1", conversationId: "c1", aiAgentId: "a1", turnId: "turn1" };
const say = (body: string, before: any[] = []) => { H.history = [...before, { direction: "INBOUND", body, createdAt: new Date() }]; return { ...IN, incomingMessage: body }; };

beforeEach(() => { H.conv = {}; H.im = { orderVerification: { enabled: true } }; H.stores = [{ integration: { slug: "woocommerce" } }]; (H as any).rules = null; });

describe("★ before the code, nothing of the order (website chat, setting on)", () => {
  it("★ an order number: the neutral line, no model call, no store read; the challenge is opened for that order", async () => {
    const g = gate();
    const d = deps([], g);
    const r = await runV3Turn(say("מה הסטטוס של הזמנה 12345?"), d);
    expect(r.reply).toBe(ORDER_VERIFY_LINES.sent.he);
    expect(r.handoff).toBeNull();
    expect(d.generate).not.toHaveBeenCalled();
    expect(d.adapter).not.toHaveBeenCalled();
    expect(g.start).toHaveBeenCalledWith(expect.objectContaining({ provider: "woocommerce", ref: "12345", conversationId: "c1" }));
  });
  it("★ an order that exists and one that does not get the same reply: the turn never learns which", async () => {
    const a = await runV3Turn(say("מה הסטטוס של הזמנה 12345?"), deps([], gate()));
    const b = await runV3Turn(say("מה הסטטוס של הזמנה 99999?"), deps([], gate()));
    expect(a.reply).toBe(b.reply);
    expect(JSON.stringify(a.trace)).not.toMatch(/0541112222|processing/);
  });
  it("an order already verified in this conversation: the model answers (the guard opens it)", async () => {
    const d = deps([respond({ reply: "אשמח לעזור, מה תרצו לדעת על ההזמנה?" })], gate({ granted: vi.fn(async () => true) }));
    const r = await runV3Turn(say("מה הסטטוס של הזמנה 12345?"), d);
    expect(d.generate).toHaveBeenCalled();
    expect(r.reply).toBe("אשמח לעזור, מה תרצו לדעת על ההזמנה?");
  });
  it("past the hourly cap: line 4, handed over openly", async () => {
    const r = await runV3Turn(say("הזמנה 12345"), deps([], gate({ start: vi.fn(async () => "capped") })));
    expect(r.reply).toBe(ORDER_VERIFY_LINES.capped.he);
    expect(r.handoff).toEqual({ reason: "order_verification_capped" });
  });
  it("past the cap with the agent's own hand-over line: line 4's first half, then the agent's line", async () => {
    (H as any).esc = "אני מעבירה את השיחה לנציגה מהסטודיו, שתמשיך מכאן.";
    const r = await runV3Turn(say("הזמנה 12345"), deps([], gate({ start: vi.fn(async () => "capped") })));
    (H as any).esc = null;
    expect(r.reply).toBe(`${ORDER_VERIFY_LINES.cappedLead.he} אני מעבירה את השיחה לנציגה מהסטודיו, שתמשיך מכאן.`);
    expect(r.handoff).toEqual({ reason: "order_verification_capped" });
  });
});

describe("the code typed back", () => {
  const live = { state: "live", scope: "order:woocommerce:12345", createdAt: new Date(), id: "cv1" };
  const before = [{ direction: "INBOUND", body: "מה הסטטוס של הזמנה 12345?", createdAt: new Date(Date.now() - 60_000) }, { direction: "OUTBOUND", body: ORDER_VERIFY_LINES.sent.he, createdAt: new Date(Date.now() - 50_000) }];
  it("★ right: line 6, then the model's answer about that order (told to read it)", async () => {
    const d = deps([respond({ reply: "אשמח לעזור, מה תרצו לדעת על ההזמנה?" })], gate({ latest: vi.fn(async () => live) }));
    const r = await runV3Turn(say("483920", before), d);
    expect(r.reply).toBe(`${ORDER_VERIFY_LINES.verified.he} אשמח לעזור, מה תרצו לדעת על ההזמנה?`);
    const sys = (d.generate.mock.calls[0] as any)[0].messages.map((m: any) => m.content).join("\n");
    expect(sys).toMatch(/just verified order woocommerce:12345|just verified order 12345/);
  });
  it("★ a verified turn: the code tool is not offered, the order tools are (AMITTA c814e46b, 2026-12-14)", async () => {
    const d = deps([respond({ reply: "ההזמנה בטיפול." })], gate({ latest: vi.fn(async () => live) }));
    await runV3Turn(say("483920", before), d);
    const names = ((d.generate.mock.calls[0] as any)[0].tools ?? []).map((t: any) => t?.function?.name);
    expect(names).toContain("woocommerce.get_order");
    expect(names).not.toContain("submit_verification_code");
  });
  it("★ the code typed again after it was verified: still that order, never a new order number, no second \"verified\"", async () => {
    const verified = { ...live, state: "verified" };
    const g = gate({ latest: vi.fn(async () => verified) });
    const d = deps([respond({ reply: "ההזמנה בטיפול." })], g);
    const r = await runV3Turn(say("483920", [...before, { direction: "OUTBOUND", body: `${ORDER_VERIFY_LINES.verified.he} מה תרצו לדעת?`, createdAt: new Date() }]), d);
    expect(g.start).not.toHaveBeenCalled();
    expect(g.confirm).not.toHaveBeenCalled();
    expect(r.reply).toBe("ההזמנה בטיפול.");
    const sys = (d.generate.mock.calls[0] as any)[0].messages.map((m: any) => m.content).join("\n");
    expect(sys).toMatch(/just verified order/);
  });
  it("wrong: line 2, no model", async () => {
    const d = deps([], gate({ latest: vi.fn(async () => live), confirm: vi.fn(async () => "wrong") }));
    const r = await runV3Turn(say("111111", before), d);
    expect(r.reply).toBe(ORDER_VERIFY_LINES.wrong.he);
    expect(d.generate).not.toHaveBeenCalled();
  });
  it("used up or expired: line 3; \"כן\" to it opens a new challenge for the same order", async () => {
    const spent = { ...live, state: "spent" };
    const r = await runV3Turn(say("483920", before), deps([], gate({ latest: vi.fn(async () => spent) })));
    expect(r.reply).toBe(ORDER_VERIFY_LINES.spent.he);
    const g = gate({ latest: vi.fn(async () => spent) });
    const again = await runV3Turn(say("כן", [...before, { direction: "OUTBOUND", body: ORDER_VERIFY_LINES.spent.he, createdAt: new Date() }]), deps([], g));
    expect(again.reply).toBe(ORDER_VERIFY_LINES.sent.he);
    expect(g.start).toHaveBeenCalledWith(expect.objectContaining({ provider: "woocommerce", ref: "12345" }));
  });
});

describe("where it does not run", () => {
  it("WhatsApp proves the customer: the model runs, no challenge", async () => {
    H.conv = { channel: "WHATSAPP", customerExternalId: "972541112222" };
    const g = gate();
    const d = deps([respond({ reply: "ההזמנה בטיפול." })], g);
    await runV3Turn(say("מה הסטטוס של הזמנה 12345?"), d);
    expect(g.start).not.toHaveBeenCalled();
    expect(d.generate).toHaveBeenCalled();
  });
  it("the setting off: as before", async () => {
    H.im = {};
    const g = gate();
    await runV3Turn(say("מה הסטטוס של הזמנה 12345?"), deps([respond({ reply: "אבדוק." })], g));
    expect(g.start).not.toHaveBeenCalled();
  });
  it("order refs: a 5-12 digit number or a Shopify #name; never a phone", () => {
    expect(orderRefIn("הזמנה 12345")).toBe("12345");
    expect(orderRefIn("order #1001 please")).toBe("1001");
    expect(orderRefIn("0541112222")).toBeNull();
  });
});

describe("★ an order question with no order number, on a chat that proves no identity (support audit item 2)", () => {
  const sys = (d: any) => ((d.generate.mock.calls[0] as any)[0].messages as any[]).filter((m) => m.role === "system").map((m) => String(m.content)).join("\n");
  it("setting on: the model is told, before it writes, to ask only for the order number", async () => {
    const d = deps([respond({ reply: "מה מספר ההזמנה?" })], gate());
    await runV3Turn(say("הזמנתי לפני שבוע, איפה ההזמנה שלי?"), d);
    expect(sys(d)).toContain("Ask only for the order number");
    expect(sys(d)).toContain("Never ask for a phone number or an email address");
  });
  // Omer 2026-12-15 (item 2): with the setting off the bot no longer hands the order to the team; it asks for the
  // order number and the phone or email it was placed with, in one question, and the engine checks the pair.
  it("setting off: the model is told to ask for the order number and its phone or email, in one question", async () => {
    H.im = {};
    const d = deps([respond({ reply: "מה מספר ההזמנה, ומה הטלפון או המייל שאיתם הוזמנה?" })], gate());
    await runV3Turn(say("הזמנתי לפני שבוע, איפה ההזמנה שלי?"), d);
    expect(sys(d)).toContain("Ask for both in one question");
  });
  it("setting off: a pair turn (the number, no phone or email yet) reads no products", async () => {
    H.im = {};
    const d = deps([respond({ reply: "מה הטלפון או המייל שאיתם בוצעה הזמנה 12345?" })], gate());
    d.pairGate = { check: vi.fn(async () => ({ outcome: "mismatch" })), granted: vi.fn(async () => false), open: vi.fn(async () => []) };
    const r = await runV3Turn(say("מה הסטטוס של הזמנה 12345?"), d);
    expect((r.trace as any).orderPair?.kind).toBe("ask_contact");
    expect((r.trace as any).cues.products).toBe(false);
    expect((r.trace as any).cues.why).toContain("products:order_turn");
    expect(sys(d)).not.toContain("Do not ask for an order number, a phone number or an email address");
  });
  it("WhatsApp, a question that is not about an order, or no store: no such note", async () => {
    for (const [conv, text, stores] of [
      [{ channel: "WHATSAPP", customerExternalId: "972541112222" }, "איפה ההזמנה שלי?", [{ integration: { slug: "woocommerce" } }]],
      [{}, "יש לכם כוסות?", [{ integration: { slug: "woocommerce" } }]],
      [{}, "איפה ההזמנה שלי?", []],
    ] as const) {
      H.conv = conv; H.stores = stores as any;
      const d = deps([respond({ reply: "בטח." })], gate());
      // The harness's embed gives every text one vector, so every cue would match: here her text matches none.
      d.embed = vi.fn(async (xs: string[]) => xs.map((x) => (x === text ? [1, 0] : [0, 1])));
      await runV3Turn(say(text), d);
      expect([text, (sys(d).match(/This chat cannot prove who the customer is/) ?? [])[0] ?? null]).toEqual([text, null]);
    }
  });
});

describe("the pair ask is never cut by a rule (2026-12-15, demo2 c57ef0ba: only \"זה נדרש לשמירה על הפרטיות.\" went out)", () => {
  const R9 = "סטטוס הזמנה או הזמנה שלא הגיעה: בצ'אט אין אימות זהות. לבקש בהודעה אחת מספר הזמנה, ואת הטלפון או המייל שאיתם בוצעה ההזמנה, ולהסביר שזה לשמירה על הפרטיות.";
  const ASK = "כדי לבדוק איפה ההזמנה, כתבו את מספר ההזמנה ואת מספר הטלפון או כתובת המייל ששימשו לביצוע ההזמנה.";
  it("the judge marks the ask as breaking the owner's own rule: the ask and the reason both go out", async () => {
    H.im = {};
    (H as any).rules = [R9];
    const d = deps([respond({ reply: `${ASK} זה נדרש לשמירה על הפרטיות.`, answered: "asking" })], gate());
    d.ruleCheck = async (i: any) => ({ broken: [{ rule: i.rules[0], sentences: [ASK], needsPerson: false }] });
    const r = await runV3Turn(say("איפה ההזמנה שלי? הזמנתי לפני שבוע"), d);
    expect(r.reply).toContain("מספר ההזמנה");
    expect(r.reply).toContain("הטלפון");
    expect((r.trace as any).ownerRuleCheck?.pairAskSpared).toBe(1);
  });
  it("a turn that need not ask for the pair is cut as before", async () => {
    (H as any).rules = ["לא לבקש טלפון"];
    const d = deps([respond({ reply: "מה הטלפון שלך? נשמח לעזור עם כל שאלה על המוצרים.", answered: "asking" })], gate());
    d.ruleCheck = async (i: any) => ({ broken: [{ rule: i.rules[0], sentences: ["מה הטלפון שלך?"], needsPerson: false }] });
    const r = await runV3Turn(say("יש לכם חולצות לבנות?"), d);
    expect(r.reply ?? "").not.toContain("הטלפון");
  });
  it("helpers: the ask is the order words with a phone or email word", () => {
    expect(isPairAskSentence(ASK)).toBe(true);
    expect(isPairAskSentence("זה נדרש לשמירה על הפרטיות.")).toBe(false);
    expect(isPairAskSentence("מה מספר ההזמנה?")).toBe(false);
    expect(hasPairAsk(`שלום. ${ASK}`)).toBe(true);
    const out = sparePairAsk([{ sentences: [ASK], needsPerson: false }, { sentences: [ASK, "משהו אחר."], needsPerson: false }, { sentences: [ASK], needsPerson: true }]);
    expect(out.spared).toBe(3);
    expect(out.broken).toEqual([{ sentences: ["משהו אחר."], needsPerson: false }, { sentences: [], needsPerson: true }]);
  });
});
