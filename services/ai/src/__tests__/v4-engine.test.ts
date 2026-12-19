import { describe, it, expect, vi, beforeEach } from "vitest";

const H = vi.hoisted(() => ({
  history: [] as any[],
  agent: {} as any,
  conv: {} as any,
  audits: [] as any[],
}));
vi.mock("@chatcenter/shared", async (orig) => ({
  ...((await orig()) as any),
  prisma: {
    conversation: { findFirst: vi.fn(async () => ({ id: "c1", tenantId: "t1", channel: "WHATSAPP", customerExternalId: "972500000000", assignedAiAgentId: "a1", channelAccountId: "ch1", ...H.conv })) },
    aIAgent: { findUnique: vi.fn(async () => ({ id: "a1", tenantId: "t1", name: "Noa", role: "sales", model: null, status: "ACTIVE", ...H.agent })) },
    message: { findMany: vi.fn(async (a: any) => {
      if (a?.where?.id?.in) return H.history.filter((m) => a.where.id.in.includes(m.id));
      const lte = a?.where?.createdAt?.lte ? new Date(a.where.createdAt.lte).getTime() : Infinity;
      return H.history.filter((m) => new Date(m.createdAt).getTime() <= lte).slice().reverse();
    }) },
    tenantIntegration: { findMany: vi.fn(async () => []) },
    contact: { findFirst: vi.fn(async () => ({ id: "ct1", name: "Dana" })) },
    businessPolicy: { findUnique: vi.fn(async () => null) },
    auditLog: { create: vi.fn(async (a: any) => { H.audits.push(a.data); return { id: "au1" }; }) },
  },
}));
vi.mock("../services/ai.service", async (orig) => ({ ...((await orig()) as any), generateResponse: vi.fn(), platformPaidScope: { run: (_: any, f: any) => f() } }));
vi.mock("../lib/agent-model", () => ({ resolveAgentModel: () => "main-model" }));
vi.mock("../services/conversation-history.service", async (orig) => ({ ...((await orig()) as any), loadRecentHistory: async () => H.history, historyChatMessages: (h: any[]) => h.map((m) => ({ role: m.direction === "INBOUND" ? "user" : "assistant", content: m.body })) }));
vi.mock("../services/company-context.service", async (orig) => ({ ...((await orig()) as any), getCompanyContext: async () => ({ organizationName: "Demo Store" }) }));
vi.mock("../services/reply-engine/state", async (orig) => ({ ...((await orig()) as any), loadState: async () => ({ stage: null, intent: null, facts: {}, offeredItems: [], pending: [], activeSkill: null, summary: null, summaryUpTo: null, turnCount: 0 }), saveState: vi.fn() }));
vi.mock("../services/reply-engine/skills", async (orig) => ({ ...((await orig()) as any), loadEngineSkills: async () => [] }));
vi.mock("../services/business-language", () => ({ businessLanguage: async () => "he" }));
vi.mock("../services/connectors/integration-framework", () => ({ executeAdapterTool: vi.fn(), registerAdapter: vi.fn() }));

import { runV4Turn, resultCount, cutAt } from "../services/reply-engine/v4/engine";
import { runV4Shadow } from "../services/reply-engine/v4/route";
import { FAILURE_LINE, SAFE_LINE } from "../services/reply-engine/v4/copy";

const respond = (o: any, id = "r1") => ({ content: "", toolCalls: [{ id, type: "function", function: { name: "v4_respond", arguments: JSON.stringify({ handoff_reason: null, handoff_details: null, owner_question: null, commitments: [], claims: [], awaiting_customer: false, status: "continue", ...o }) } }], usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120, cached_tokens: 0 } });
const toolCall = (name: string, args: any, id = "t1") => ({ content: "", toolCalls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }], usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110, cached_tokens: 0 } });
const hours: any = { enabled: true, timezone: "Asia/Jerusalem", schedule: { sunday: { enabled: true, open: "09:00", close: "18:00" }, monday: { enabled: true, open: "09:00", close: "18:00" }, tuesday: { enabled: true, open: "09:00", close: "18:00" }, wednesday: { enabled: true, open: "09:00", close: "18:00" }, thursday: { enabled: true, open: "09:00", close: "18:00" }, friday: { enabled: false }, saturday: { enabled: false } } };

function deps(gen: any[], extra: any = {}) {
  const generate = vi.fn();
  const seen: any[][] = [];
  for (const g of gen) generate.mockImplementationOnce(async (args: any) => { seen.push(JSON.parse(JSON.stringify(args.messages))); if (g instanceof Error) throw g; return g; });
  return {
    seen,
    generate,
    adapter: vi.fn(async () => ({ ok: true, result: { products: [] } })),
    runTools: vi.fn(async (_env: any, calls: any[]) => calls.map((c) => ({ callId: c.id, tool: c.function.name, args: {}, content: extra.toolContent ?? '{"products":[{"title":"מגבת חוף","price":"49"}]}', decision: "allow", ms: 5, ...(extra.toolFail ? { outcome: "timeout" } : {}), ...(extra.record ?? {}) }))),
    surface: vi.fn(async () => ({ tools: [{ type: "function", function: { name: "search_knowledge" } }, { type: "function", function: { name: "woocommerce.list_products" } }], names: [], dropped: { policy: [], cap: [] } })),
    knowledge: vi.fn(async () => extra.kb ?? "החזרות: עד 14 יום מיום הקנייה."),
    hours: vi.fn(async () => hours),
    handoverMode: vi.fn(async () => extra.handover ?? null),
    audit: vi.fn(async (data: any) => { H.audits.push(data); return { id: "au1" }; }),
    budget: { allow: vi.fn(async () => ({ ok: extra.budgetOk ?? true, used: 0, cap: 1 })), spend: vi.fn(async () => {}) },
    now: () => new Date("2026-12-17T08:57:00Z"),
  } as any;
}
const turn = (d: any, mode: "shadow" | "on" = "shadow") => runV4Turn({ tenantId: "t1", conversationId: "c1", inboundIds: ["m1"], turnId: "tu1", mode }, d);

const T0 = Date.parse("2026-12-17T08:56:00Z");
beforeEach(() => {
  H.history = [{ id: "m1", direction: "INBOUND", body: "כמה עולה מגבת חוף?", messageType: "text", metadata: {}, createdAt: new Date(T0) }];
  H.agent = {}; H.conv = {}; H.audits = [];
});

describe("v4 engine", () => {
  it("answers from a lookup, cites it, and writes one trace with the IL offset", async () => {
    const d = deps([toolCall("woocommerce.list_products", { query: "מגבת חוף" }), respond({ reply: "מגבת חוף עולה 49 ₪", claims: [{ kind: "price", value: "49 ₪", sourceId: "tool:1" }] })]);
    const r = await turn(d);
    expect(r.trace.outcome).toBe("answered");
    expect(r.reply).toBe("מגבת חוף עולה 49 ₪");
    expect(r.trace.context.now).toBe("2026-12-17T10:57:00+02:00");
    expect(r.trace.context.openNow).toBe(true);
    expect(r.trace.tools[0]).toMatchObject({ id: "tool:1", ok: true, results: 1 });
    expect(r.trace.sent).toEqual([expect.objectContaining({ kind: "text", text: "מגבת חוף עולה 49 ₪" })]);
    expect(r.trace.inbound[0]).toMatchObject({ id: "m1", text: "כמה עולה מגבת חוף?" });
    expect(d.audit).toHaveBeenCalledTimes(1);
    expect(d.audit.mock.calls[0][0]).toMatchObject({ action: "ai.v4.turn", targetId: "c1" });
    expect(d.budget.spend).toHaveBeenCalledWith("t1", expect.any(Number));
  });

  it("a damaged item the model answered is handed over (rewritten by the model, details kept)", async () => {
    H.history = [{ id: "m1", direction: "INBOUND", body: "ההזמנה הגיעה שבורה", messageType: "text", metadata: {}, createdAt: new Date(T0) }];
    const d = deps([respond({ reply: "אוי, מצטערים!", status: "resolved" }), respond({ reply: "מצטערים מאוד! מעבירה לצוות, יחזרו אלייך היום.", status: "handoff", handoff_reason: "damage", handoff_details: "הזמנה הגיעה שבורה" }, "r2")]);
    const r = await turn(d);
    expect(r.status).toBe("handoff");
    expect(r.handoff?.reason).toBe("damage");
    expect(r.trace.policy).toMatchObject({ rule: "needs_human_action", overrodeModel: true });
    expect(r.reply).toContain("מעבירה לצוות");
  });

  it("an unsourced price gets one targeted retry", async () => {
    const d = deps([respond({ reply: "עולה 59 ₪" }), respond({ reply: "אבדוק את המחיר ואחזור אלייך", owner_question: "מה המחיר של מגבת חוף?" }, "r2")]);
    const r = await turn(d);
    expect(r.trace.guards.find((g) => g.guard === "facts")?.pass).toBe(false);
    expect(r.trace.guardsRetry?.every((g) => g.pass)).toBe(true);
    expect(r.trace.outcome).toBe("owner_question");
  });

  it("two failed guard passes: the safe answer + owner question", async () => {
    const d = deps([respond({ reply: "עולה 59 ₪" }), respond({ reply: "עולה 69 ₪" }, "r2")]);
    const r = await turn(d);
    expect(r.trace.outcome).toBe("safe_answer");
    expect(r.reply).toBe(SAFE_LINE.he);
    expect(r.ownerQuestion).toBeTruthy();
  });

  it("a paused employee sends nothing and calls no model", async () => {
    H.agent = { status: "PAUSED" };
    H.history = [{ id: "m1", direction: "INBOUND", body: "❤️", messageType: "text", metadata: {}, createdAt: new Date(T0) }];
    const d = deps([]);
    const r = await turn(d);
    expect(r.trace).toMatchObject({ outcome: "silent", silentReason: "agent_paused" });
    expect(r.reply).toBeNull();
    expect(d.generate).not.toHaveBeenCalled();
    expect(d.audit).toHaveBeenCalledTimes(1);
  });

  it("the model failing twice: the honest line + owner question, error kept, no hand-over", async () => {
    const d = deps([new Error("upstream 500"), new Error("upstream 500")]);
    const r = await turn(d);
    expect(r.trace.outcome).toBe("safe_answer");
    expect(r.trace.failure).toMatchObject({ stage: "model", attempts: 2 });
    expect(r.reply).toBe(FAILURE_LINE.he);
    expect(r.handoff).toBeNull();
    expect(r.ownerQuestion).toBe("כמה עולה מגבת חוף?");
  });

  it("one model failure is retried and the turn answers", async () => {
    const d = deps([new Error("timeout"), respond({ reply: "היי! במה אפשר לעזור?" })]);
    H.history = [{ id: "m1", direction: "INBOUND", body: "היי", messageType: "text", metadata: {}, createdAt: new Date(T0) }];
    const r = await turn(d);
    expect(r.trace.outcome).toBe("answered");
    expect((r.trace as any).modelRetry).toContain("timeout");
  });

  it("search first: an owner question with no search is sent back once", async () => {
    H.history = [{ id: "m1", direction: "INBOUND", body: "המוצר כשר?", messageType: "text", metadata: {}, createdAt: new Date(T0) }];
    const d = deps([
      respond({ reply: "אבדוק", owner_question: "כשר?" }),
      toolCall("search_knowledge", { query: "כשרות" }, "t2"),
      respond({ reply: "כן, כשר.", claims: [{ kind: "policy", value: "כשר", sourceId: "tool:1" }] }, "r3"),
    ], { toolContent: "כל המוצרים בכשרות בד\"ץ." });
    const r = await turn(d);
    expect((r.trace as any).searchFirst).toBe(true);
    expect(r.trace.outcome).toBe("answered");
    expect(r.reply).toBe("כן, כשר.");
  });

  it("thanks never hands over and never waits", async () => {
    H.history = [{ id: "m1", direction: "INBOUND", body: "תודה רבה!", messageType: "text", metadata: {}, createdAt: new Date(T0) }];
    const d = deps([respond({ reply: "בשמחה!", status: "handoff", awaiting_customer: true })]);
    const r = await turn(d);
    expect(r.status).not.toBe("handoff");
    expect(r.awaitingCustomer).toBe(false);
    expect(r.trace.policy.rule).toBe("small_talk");
  });

  it("resolved always sets the close minutes", async () => {
    const d = deps([toolCall("woocommerce.list_products", { query: "מגבת" }), respond({ reply: "49 ₪", status: "resolved", claims: [{ kind: "price", value: "49 ₪", sourceId: "tool:1" }] })]);
    const r = await turn(d);
    expect(r.status).toBe("resolved");
    expect(r.closeAfterMinutes).toBe(10);
  });

  it("a failed search is retried once, and its \"not carried\" fails the guard", async () => {
    H.history = [{ id: "m1", direction: "INBOUND", body: "יש מסכת שנורקל?", messageType: "text", metadata: {}, createdAt: new Date(T0) }];
    const d = deps([toolCall("woocommerce.list_products", { query: "מסכת שנורקל" }), respond({ reply: "אין לנו מסכות שנורקל", claims: [{ kind: "not_carried", value: "אין לנו", sourceId: "tool:1" }] }), respond({ reply: "לא הצלחתי לבדוק כרגע, אבדוק ואחזור.", owner_question: "יש מסכת שנורקל?", commitments: [{ kind: "follow_up", text: "אבדוק ואחזור", dueAt: null, backedBy: "owner_question" }] }, "r3")], { toolFail: true });
    const r = await turn(d);
    expect(d.runTools).toHaveBeenCalledTimes(2);
    expect(r.trace.tools[0]).toMatchObject({ ok: false, retried: true });
    expect(r.trace.guards[0].pass).toBe(false);
    expect(r.trace.outcome).toBe("owner_question");
    expect(r.reply).not.toMatch(/אין לנו/);
  });

  it("shadow respects the daily cap (no model call over it)", async () => {
    const d = deps([respond({ reply: "x" })], { budgetOk: false });
    await runV4Shadow({ tenantId: "t1", conversationId: "c1", inboundIds: ["m1"], turnId: "tu1", v3: null }, d);
    expect(d.generate).not.toHaveBeenCalled();
    expect(d.audit).not.toHaveBeenCalled();
  });

  it("the shadow never sees v3's reply or a later message: history is cut at the turn's inbound", async () => {
    H.history = [
      { id: "m0", direction: "OUTBOUND", body: "היי! איך אפשר לעזור?", messageType: "text", metadata: {}, createdAt: new Date(T0 - 60_000) },
      { id: "m1", direction: "INBOUND", body: "יש מגבות חוף?", messageType: "text", metadata: {}, createdAt: new Date(T0) },
      { id: "m2", direction: "OUTBOUND", body: "V3 REPLY: כן, יש!", messageType: "text", metadata: {}, createdAt: new Date(T0 + 5_000) },
      { id: "m3", direction: "INBOUND", body: "LATER: ובכחול?", messageType: "text", metadata: {}, createdAt: new Date(T0 + 30_000) },
    ];
    const d = deps([respond({ reply: "בודקת!" })]);
    await turn(d);
    const msgs: any[] = d.seen[0];
    const all = JSON.stringify(msgs);
    expect(msgs.at(-1)).toEqual({ role: "user", content: "יש מגבות חוף?" });
    expect(all).not.toContain("V3 REPLY");
    expect(all).not.toContain("LATER");
    expect(all).toContain("היי! איך אפשר לעזור?");
  });

  it("store tools reach the store on the shadow lane for reads only; a write never does", async () => {
    const d = deps([toolCall("woocommerce.list_products", { query: "מגבת" }), respond({ reply: "יש!", claims: [{ kind: "product", value: "מגבת חוף", sourceId: "tool:1" }] })]);
    await turn(d);
    const env: any = d.runTools.mock.calls[0][0];
    expect(typeof env.ctx.runAdapterTool).toBe("function");
    const w = await env.ctx.runAdapterTool({ toolFunctionName: "woocommerce.create_order", args: { x: 1 } });
    expect(w).toMatchObject({ simulated: true });
    expect(d.adapter).not.toHaveBeenCalled();
    await env.ctx.runAdapterTool({ toolFunctionName: "woocommerce.list_products", args: { query: "מגבת" } });
    expect(d.adapter).toHaveBeenCalledTimes(1);
    expect(d.adapter.mock.calls[0][0]).toMatchObject({ toolFunctionName: "woocommerce.list_products", accessScope: "customer", args: { query: "מגבת", lang: "he" } });
  });

  it("a store search's count and state come from the runner (the keyed summary is not JSON)", async () => {
    const d = deps([toolCall("woocommerce.list_products", { query: "מגבת חוף" }), respond({ reply: "לא מצאתי אצלנו מגבות חוף.", claims: [{ kind: "not_carried", value: "מגבות חוף", sourceId: "tool:1" }] })],
      { toolContent: "PRODUCT_1: כובע קש", record: { resultCount: 8, searchState: "miss" } });
    const r = await turn(d);
    expect(r.trace.tools[0]).toMatchObject({ results: 8, searchState: "miss", ok: true });
    expect(r.trace.guards.every((g: any) => g.pass)).toBe(true);
    expect(r.trace.outcome).toBe("answered");
  });

  it("a lookup that failed after its retry always opens an owner question (never resolved)", async () => {
    const d = deps([toolCall("woocommerce.list_products", { query: "מגבת" }), respond({ reply: "לא הצלחתי לבדוק כרגע, נבדוק ונחזור.", status: "resolved", owner_question: null })], { toolFail: true });
    const r = await turn(d);
    expect(r.trace.tools[0].ok).toBe(false);
    expect(r.trace.final.ownerQuestion).toBeTruthy();
    expect(r.trace.final.status).toBe("continue");
  });

  it("a clean miss tells the model the store answered without the item", async () => {
    const d = deps([toolCall("woocommerce.list_products", { query: "מגבת חוף" }), respond({ reply: "אין לנו מגבות חוף.", claims: [{ kind: "not_carried", value: "מגבות חוף", sourceId: "tool:1" }] })],
      { toolContent: "PRODUCT_1: כובע קש", record: { resultCount: 7, searchState: "miss" } });
    const r = await turn(d);
    expect(JSON.stringify(d.seen[1])).toContain("The store answered: 7 products came back");
    expect(r.trace.final.ownerQuestion).toBeNull();
    expect(r.trace.outcome).toBe("answered");
  });

  it("cutAt keeps rows up to the cut, same instant by id", () => {
    const t = new Date(T0);
    const rows = [{ id: "b", createdAt: t }, { id: "a", createdAt: t }, { id: "c", createdAt: t }, { id: "z", createdAt: new Date(T0 - 1) }];
    expect(cutAt(rows, { id: "b", createdAt: t }).map((r) => r.id)).toEqual(["z", "a", "b"]);
  });

  it("counts search results", () => {
    expect(resultCount("woocommerce.list_products", '{"products":[]}')).toBe(0);
    expect(resultCount("woocommerce.list_products", '{"ok":false}')).toBeNull();
    expect(resultCount("search_knowledge", "")).toBe(0);
  });
});
