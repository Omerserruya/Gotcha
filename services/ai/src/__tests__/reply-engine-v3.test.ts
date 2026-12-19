/**
 * Reply engine v3, at the seam (2026-11-23): the model is a double, so these run with no LLM. What is pinned: the
 * switch, the cues ("היי" fetches nothing), one call by default, the router, the budget, the verifier (one re-ask,
 * then a hand-over; nothing deleted), the done-action rule, the card, the abort until the first side effect.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const H = vi.hoisted(() => ({
  history: [] as any[],
  state: { stage: null, intent: null, facts: {}, offeredItems: [], pending: [], activeSkill: null, summary: null, summaryUpTo: null, turnCount: 0 } as any,
  saved: [] as any[],
  stores: [] as any[],
  style: {} as any,
  company: null as any,
  conv: {} as any,
  rules: null as any,
  agent: {} as any,
}));
vi.mock("@chatcenter/shared", async (orig) => ({
  ...((await orig()) as any),
  prisma: {
    conversation: { findFirst: vi.fn(async () => ({ id: "c1", tenantId: "t1", channel: "WHATSAPP", customerExternalId: "972500000000", aiAgentId: "a1", ...H.conv })) },
    aIAgent: { findUnique: vi.fn(async () => ({ id: "a1", tenantId: "t1", name: "Noa", role: "sales", model: null, style: H.style, customGuardrails: H.rules, ...H.agent })) },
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
vi.mock("../services/conversation-history.service", async (orig) => ({ ...((await orig()) as any), loadRecentHistory: async () => H.history, historyChatMessages: (h: any[], o?: { attached?: ReadonlySet<string> }) => h.map((m) => ({ role: m.direction === "INBOUND" ? "user" : "assistant", content: m.id && o?.attached?.has(m.id) ? `[ATTACHED ${m.id}] ${m.body}` : m.metadata?.transcript?.text ? `[Voice message, transcribed automatically: names, numbers and places may be misheard] ${m.metadata.transcript.text}` : m.body })), earlierNote: () => "", isPersonOutbound: () => false }));
vi.mock("../services/company-context.service", async (orig) => ({ ...((await orig()) as any), getCompanyContext: async () => (H.company ?? { organizationName: "Demo Store" }) }));
vi.mock("../services/historical-intelligence/memory-block.service", async (orig) => ({ ...((await orig()) as any), renderHistoricalMemoryBlock: async () => "" }));
vi.mock("../services/reply-engine/state", async (orig) => ({ ...((await orig()) as any), loadState: async () => H.state, saveState: vi.fn(async (...a: any[]) => { H.saved.push(a[4]); }) }));
vi.mock("../services/reply-engine/surface", async (orig) => ({ ...((await orig()) as any), buildSurface: async () => ({ tools: [{ type: "function", function: { name: "woocommerce.cancel_order" } }, { type: "function", function: { name: "woocommerce.get_order" } }, { type: "function", function: { name: "woocommerce.list_products" } }], names: [], dropped: { policy: [], cap: [] } }) }));
vi.mock("../services/reply-engine/skills", async (orig) => ({ ...((await orig()) as any), loadEngineSkills: async () => [] }));
vi.mock("../services/connectors/integration-framework", () => ({ executeAdapterTool: vi.fn(), registerAdapter: vi.fn() }));

import { personDecides } from "../services/reply-engine/v3/owner-rule-check";
import { runV3Turn, STORE_DECIDES, withoutCardTalk, isFragment, withoutNotKnown, passesOn, wrongScript, withoutStrayLetter, ownerRuleNotMet, variantAnswered, selfPromise, repeatsPrevious, resolvableHandoff, resolveInstruction, commitsOnClaim, maskPhones, bindingMissingFact, styleOnlyFailure, maskPersonal, allowedHandoffReason, standaloneQuery, factHandoff, V3_FOLLOW_UP_MS, SHIPPING_ASK, SHIPPING_NOTE, repeatsRecent, SHARED_MEDIA_NOTE, IG_CONTEXT_NOTES, shippingFollowUp, asksAgain, namedAcrossScripts } from "../services/reply-engine/v3/engine";
import { v3Enabled } from "../services/reply-engine/v3/flags";
import { keywordCues, taskType, smallTalk, CUE_PHRASES, embeddingCues, resetCueCache } from "../services/reply-engine/v3/cues";
import { verifyTurn, sizesAreTheCustomers } from "../services/reply-engine/v3/verify";
import { nextCard, saidByCustomer } from "../services/reply-engine/v3/card";
import { buildV3Prefix, V3_OWNER_HANDOVER_HOW, V3_RULES } from "../services/reply-engine/v3/prompt";
import { cardRefs, productSlug, stageV3Cards, V3_CARD_CAP, pickCards, namedByWord } from "../services/reply-engine/v3/cards";
import { heldCatalogue, primeCatalogCache, namesStoreWord } from "../services/connectors/woocommerce.adapter";
import { defersCheck, materialClaimContradicted } from "../services/reply-engine/gates";
import { cleanSearchArgs, conversationLocale } from "../services/reply-engine/engine";
import * as surfaceModule from "../services/reply-engine/surface";
import * as skillsModule from "../services/reply-engine/skills";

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
  // The picture match (P2) answers "none" unless a test gives its own: the real one reads the DB and the model.
  const visual = { match: vi.fn(async () => ({ confidence: "none", products: [], reason: "test", described: null, candidates: 0, usage: { calls: 0, inputTokens: 0, outputTokens: 0, ms: 0 } })), confirmed: vi.fn(async () => []) };
  return { generate, knowledge, adapter, runTools, markSideEffect, audit, visual, embed: vi.fn(async (xs: string[]) => xs.map((x) => (Object.values(CUE_PHRASES).flat().includes(x) ? [1, 0] : [0, 1]))), now: () => Date.now(), ...extra };
}
const IN = { tenantId: "t1", conversationId: "c1", aiAgentId: "a1", turnId: "turn1" };
const say = (body: string) => { H.history = [{ direction: "INBOUND", body, createdAt: new Date() }]; return { ...IN, incomingMessage: body }; };

beforeEach(() => {
  resetCueCache();
  H.style = {};
  H.company = null;
  H.conv = {};
  H.rules = null;
  H.agent = {};
  H.history = []; H.saved = []; H.stores = [{ integration: { slug: "woocommerce" } }];
  H.state = { stage: null, intent: null, facts: {}, offeredItems: [], pending: [], activeSkill: null, summary: null, summaryUpTo: null, turnCount: 0 };
});

describe("the switch", () => {
  it("★ every tenant runs v3, a fresh one too, unless ENGINE_V3_EXCLUDE names it ('*' = everyone off)", () => {
    expect(v3Enabled("cm_fresh_tenant", {} as any)).toBe(true);
    expect(v3Enabled("t1", { ENGINE_V3_EXCLUDE: "t1,t2" } as any)).toBe(false);
    expect(v3Enabled("t3", { ENGINE_V3_EXCLUDE: "t1,t2" } as any)).toBe(true);
    expect(v3Enabled("t1", { ENGINE_V3_EXCLUDE: "*" } as any)).toBe(false);
    expect(v3Enabled("t3", { ENGINE_V3_TENANTS: "t1" } as any)).toBe(true);
  });
});

describe("cues and the router", () => {
  it("היי fetches nothing and is small talk", () => {
    expect(keywordCues("היי")).toMatchObject({ knowledge: false, products: false, orders: false });
    expect(smallTalk("היי!")).toBe(true);
    expect(smallTalk("תודה רבה 🙏")).toBe(true);
    expect(smallTalk("כמה עולה המשטח?")).toBe(false);
  });
  it("the embedding adds a cue the keywords missed, and never removes one", async () => {
    const near = async (xs: string[]) => xs.map((x) => (x === "איפה החבילה שלי" || x === "נו מתי זה אצלי" ? [1, 0] : [0, 1]));
    const c = await embeddingCues("נו מתי זה אצלי", keywordCues("נו מתי זה אצלי"), near, 500);
    expect(c.orders).toBe(true);
    expect(c.why).toContain("orders:emb");
    const late = await embeddingCues("נו מתי זה אצלי", keywordCues("נו מתי זה אצלי"), () => new Promise(() => {}), 50);
    expect(late.orders).toBe(false);
  });
  it("an order, a product, a policy cue", () => {
    expect(keywordCues("איפה ההזמנה שלי?").orders).toBe(true);
    expect(keywordCues("יש לכם את זה בשחור?").products).toBe(true);
    expect(keywordCues("מה המדיניות של החזרות?").knowledge).toBe(true);
    expect(taskType("אני רוצה לבטל את ההזמנה", keywordCues("אני רוצה לבטל את ההזמנה"))).toBe("action");
    expect(taskType("יש במידה M?", keywordCues("יש במידה M?"))).toBe("fit");
  });
  it("a greeting: one call, on the micro model, no prefetch", async () => {
    const d = deps([respond({ reply: "היי, איך אפשר לעזור?" })]);
    const r = await runV3Turn(say("היי"), d);
    expect(r.reply).toBe("היי, איך אפשר לעזור?");
    expect(d.generate).toHaveBeenCalledTimes(1);
    expect((d.generate.mock.calls[0] as any)[0].model).toBe("gpt-6-luna"); // gpt-5-nano retired 2026-12-11
    expect(d.knowledge).not.toHaveBeenCalled();
    expect(d.adapter).not.toHaveBeenCalled();
    expect(r.trace).toMatchObject({ engine: "v3", router: "micro", taskType: "simple", outcome: "answered" });
    expect(r.trace.calls[0].cached).toBe(80);
  });
});

describe("one call, verified claims", () => {
  it("a product question: the product is prefetched and the answer, with its claims, goes in ONE main call", async () => {
    const d = deps([respond({ reply: "המשטח עולה 149 ₪ והבסיס עשוי מפרספקס.", claims: [{ kind: "price", value: "149", sourceId: "P1" }, { kind: "material", value: "פרספקס", sourceId: "P1" }] })]);
    const r = await runV3Turn(say("כמה עולה המשטח ומה החומר?"), d);
    expect(d.generate).toHaveBeenCalledTimes(1);
    expect((d.generate.mock.calls[0] as any)[0].model).toBe("main-model");
    expect(r.reply).toBe("המשטח עולה 149 ₪ והבסיס עשוי מפרספקס.");
    expect(r.trace.claims).toMatchObject({ declared: 2, verified: 2, failed: 0 });
    expect(r.handoff).toBeNull();
  });
  it("a wrong claim: ONE re-ask with the reason; fixed, it goes out", async () => {
    const d = deps([
      respond({ reply: "הוא עשוי מעץ.", claims: [{ kind: "material", value: "עץ", sourceId: "P1" }] }),
      respond({ reply: "הבסיס עשוי מפרספקס.", claims: [{ kind: "material", value: "פרספקס", sourceId: "P1" }] }, "r2"),
    ]);
    const r = await runV3Turn(say("המשטח עשוי מעץ?"), d);
    expect(d.generate).toHaveBeenCalledTimes(2);
    const reask = (d.generate.mock.calls[1] as any)[0].messages.at(-1).content;
    expect(reask).toMatch(/עץ.*not in P1/);
    expect(r.reply).toBe("הבסיס עשוי מפרספקס.");
    expect(r.trace.reasked).toBe(true);
  });
  it("wrong twice: a hand-over with the approved line, nothing of the wrong text", async () => {
    const bad = { reply: "הוא עשוי מעץ.", claims: [{ kind: "material", value: "עץ", sourceId: "P1" }] };
    const r = await runV3Turn(say("המשטח עשוי מעץ?"), deps([respond(bad), respond(bad, "r2")]));
    expect(r.reply).toBe(HAND);
    expect(r.handoff?.reason).toMatch(/did not check out/);
    expect(r.result.escalation).toMatchObject({ customerLine: HAND, announce: true });
  });
  it("an undeclared price fails; the customer's own words are no source", () => {
    const sources = new Map([["P1", { id: "P1", kind: "product" as const, text: "{\"price\":\"149\"}" }]]);
    expect(verifyTurn({ reply: "זה 99 ₪", claims: [], sources, handoff: false }).ok).toBe(false);
    expect(verifyTurn({ reply: "זה 99 ₪", claims: [{ kind: "price", value: "99", sourceId: "P1" }], sources, handoff: false }).ok).toBe(false);
    expect(verifyTurn({ reply: "זה 149 ₪", claims: [{ kind: "price", value: "149", sourceId: "P1" }], sources, handoff: false }).ok).toBe(true);
    expect(verifyTurn({ reply: "כן", claims: [{ kind: "material", value: "עץ", sourceId: "customer" }], sources, handoff: false }).ok).toBe(false);
  });
  it("'ביטלתי' only after a real tool result", () => {
    const tool = new Map([["T1", { id: "T1", kind: "tool" as const, text: "cancel ok", action: true, ok: true }]]);
    expect(verifyTurn({ reply: "ביטלתי את ההזמנה.", claims: [], sources: new Map(), handoff: false }).ok).toBe(false);
    expect(verifyTurn({ reply: "ביטלתי את ההזמנה.", claims: [{ kind: "action", value: "cancelled", sourceId: "T1" }], sources: tool, handoff: false }).ok).toBe(true);
    expect(verifyTurn({ reply: "העברתי לנציג.", claims: [], sources: new Map(), handoff: true }).ok).toBe(true);
  });
});

describe("tools, budget, side effects", () => {
  it("an action: the model asks the tool, the pipeline is told BEFORE it runs, then the second call answers", async () => {
    const d = deps([toolCall("woocommerce.cancel_order", { order_id: 97837 }), respond({ reply: "ביטלתי את הזמנה 97837.", claims: [{ kind: "action", value: "ההזמנה בוטלה", sourceId: "T1" }] }, "r2")]);
    const r = await runV3Turn(say("תבטלו בבקשה את הזמנה 97837"), d);
    expect(d.markSideEffect).toHaveBeenCalledWith("turn1", "tool_write");
    expect(d.markSideEffect.mock.invocationCallOrder[0]).toBeLessThan(d.runTools.mock.invocationCallOrder[0]);
    expect(r.sideEffect).toBe(true);
    expect(r.reply).toBe("ביטלתי את הזמנה 97837.");
    expect(r.actions).toEqual([{ tool: "woocommerce.cancel_order", status: "executed", approvalRequestId: undefined }]);
  });
  it("a cancelled turn (the guard throws) writes nothing", async () => {
    const d = deps([toolCall("woocommerce.cancel_order", { order_id: 97837 })], { markSideEffect: vi.fn(async () => { throw Object.assign(new Error("cancelled"), { code: "v3_turn_cancelled" }); }) });
    await expect(runV3Turn(say("תבטלו את הזמנה 97837"), d)).rejects.toMatchObject({ code: "v3_turn_cancelled" });
    expect(d.runTools).not.toHaveBeenCalled();
    expect(H.saved).toHaveLength(0);
  });
  it("a simple turn asking a tool is over budget: a hand-over, the tool never runs", async () => {
    const d = deps([toolCall("woocommerce.get_order", { order_id: 1 })]);
    const r = await runV3Turn(say("מה שעות הפעילות?"), d);
    expect(d.runTools).not.toHaveBeenCalled();
    expect(r.trace.overBudget).toBe(true);
    expect(r.reply).toBe(HAND);
  });
  it("aborted before any side effect: throws, writes nothing", async () => {
    const ac = new AbortController(); ac.abort();
    await expect(runV3Turn({ ...say("היי"), signal: ac.signal }, deps([respond({ reply: "היי" })]))).rejects.toMatchObject({ name: "AbortError" });
    expect(H.saved).toHaveLength(0);
  });
  it("the pipeline's queue and lock times are in the trace", async () => {
    const r = await runV3Turn({ ...say("היי"), pipelineMs: { queue: 12, lock: 3 } }, deps([respond({ reply: "היי, איך אפשר לעזור?" })]));
    expect(r.trace.stageMs).toMatchObject({ queue: 12, lock: 3 });
    expect(r.auditId).toBe("au1");
  });
});

describe("★ the first dev turns (2026-11-23)", () => {
  it("#1 a model call past its ceiling, twice (one retry since 2026-12-15): a hand-over, never an abort (the reply was dropped as superseded)", async () => {
    process.env.ENGINE_V3_CALL_TIMEOUT_MS = "1000";
    process.env.ENGINE_V3_RETRY_TIMEOUT_MS = "1000";
    try {
      const slow = vi.fn((p: any) => new Promise((_, rej) => p.signal.addEventListener("abort", () => rej(Object.assign(new Error("Request was aborted."), { name: "APIUserAbortError" })))));
      const r = await runV3Turn(say("יש לכם משלוח חינם? ומה זמני המשלוח?"), deps([], { generate: slow }));
      expect(r.reply).toBe(HAND);
      expect(r.trace.overBudget).toBe(true);
      expect(r.handoff?.reason).toMatch(/ran past 1000 ms/);
      expect(slow).toHaveBeenCalledTimes(2);
    } finally { delete process.env.ENGINE_V3_CALL_TIMEOUT_MS; delete process.env.ENGINE_V3_RETRY_TIMEOUT_MS; }
  });
  it("#2 a slash form is a re-ask reason; twice on a greeting: the fixed short line", async () => {
    const long = "היי! איך אפשר לעזור היום? אם יש לך שאלה על משלוח, הזמנה, החזר או כל דבר אחר, ספר/י לי ואנסה לעזור מיד.";
    const d = deps([respond({ reply: long }), respond({ reply: long }, "r2")]);
    const r = await runV3Turn(say("היי"), d);
    const reask = (d.generate.mock.calls[1] as any)[0].messages.at(-1).content;
    expect(reask).toMatch(/slash form/);
    expect(reask).toMatch(/one short line/);
    expect(r.reply).toBe("היי, איך אפשר לעזור?");
    expect(r.handoff).toBeNull();
  });
  it("#2 a slash form in a real answer is re-asked, and the clean second draft goes", async () => {
    const d = deps([respond({ reply: "אפשר לשלוח לנו את מספר ההזמנה ואבדוק, ספר/י לי." }), respond({ reply: "אפשר לשלוח את מספר ההזמנה?" }, "r2")]);
    const r = await runV3Turn(say("מה עם המשלוח שלי?"), d);
    expect(r.reply).toBe("אפשר לשלוח את מספר ההזמנה?");
  });
  it("#3 the micro route carries a small prefix and only the respond tool", async () => {
    const d = deps([respond({ reply: "היי, איך אפשר לעזור?" })]);
    await runV3Turn(say("היי"), d);
    const p: any = (d.generate.mock.calls[0] as any)[0];
    expect(p.messages[0].content.length).toBeLessThan(2000);
    expect(p.messages[0].content).toMatch(/micro/);
    expect(p.tools.map((t: any) => t.function.name)).toEqual(["respond"]);
  });
  it("a thanks that fails twice gets an acknowledgement, not a greeting", async () => {
    const bad = "תודה רבה לך! שמחים לעזור, אם יש לך עוד שאלה על משלוח הזמנה החזר או כל דבר אחר ספר/י לנו";
    const r = await runV3Turn(say("תודה"), deps([respond({ reply: bad }), respond({ reply: bad }, "r2")]));
    expect(r.reply).toBe("בשמחה!");
  });
});

describe("★ the first queue turn (2026-11-23, Urban dev)", () => {
  it("hours, open, address, phone and delivery always cue the knowledge", () => {
    for (const m of ["מה שעות הפעילות שלכם?", "אתם פתוחים בשישי?", "מה הכתובת?", "יש משלוח לאילת?", "מה הטלפון שלכם", "באיזה ימים אתם עובדים"]) expect(keywordCues(m).knowledge, m).toBe(true);
  });
  it("the prefetch gets its own window, not what the 3 s budget leaves: a 2 s knowledge search is in", async () => {
    const d = deps([respond({ reply: "אנחנו פתוחים א-ה 9:00 עד 18:00." })], { knowledge: vi.fn(() => new Promise((r) => setTimeout(() => r("שעות פעילות: ראשון עד חמישי 9:00 עד 18:00"), 2000))) });
    const r = await runV3Turn(say("מה שעות הפעילות שלכם?"), d);
    expect(r.trace.prefetchLate).toEqual([]);
    expect((d.generate.mock.calls[0] as any)[0].messages.some((m: any) => /ראשון עד חמישי/.test(String(m.content)))).toBe(true);
  });
  it("★ the hours were the 8th source of a 10,074-char context cut at 6,000: every source is its own block, all of it reaches the model", async () => {
    const filler = (n: number) => `### Source ${n}: Doc ${n}\n${"מידע כללי על המוצרים. ".repeat(60)}`;
    const ctx = `## KNOWLEDGE BASE CONTEXT (HIGH PRIORITY)\n\nRules...\n---BEGIN KNOWLEDGE---\n\n${[1, 2, 3, 4, 5, 6, 7].map(filler).join("\n\n---\n\n")}\n\n---\n\n### Source 8: HALVO-knowledge-base-he\nשעות שירות אנושי: ראשון עד חמישי, 09:00 עד 17:00.\n\n---END KNOWLEDGE---`;
    expect(ctx.length).toBeGreaterThan(6000);
    const d = deps([respond({ reply: "השירות זמין בימים ראשון עד חמישי, 09:00 עד 17:00." })], { knowledge: vi.fn(async () => ctx) });
    const r = await runV3Turn(say("מה שעות הפעילות שלכם?"), d);
    const sent = (d.generate.mock.calls[0] as any)[0].messages.map((m: any) => String(m.content)).join("\n");
    expect(sent).toMatch(/\[K8\] Knowledge: HALVO-knowledge-base-he\nשעות שירות אנושי/);
    expect(sent).not.toMatch(/END KNOWLEDGE/);
    expect(r.trace.knowledge.map((k) => k.id)).toEqual(["K1", "K2", "K3", "K4", "K5", "K6", "K7", "K8"]);
    expect(r.trace.knowledge[7]).toMatchObject({ title: "HALVO-knowledge-base-he", head: "שעות שירות אנושי: ראשון עד חמישי, 09:00 עד 17:00." });
  });
  it("a hand-over asks nothing: with a question in the text, the approved line alone", async () => {
    const r = await runV3Turn(say("מה שעות הפעילות שלכם?"), deps([respond({ reply: "לא מופיעות לי שעות. אפשר לבדוק אם הכוונה לסטודיו?", handoff: "hours unknown" })]));
    expect(r.reply).toBe(HAND);
    expect(r.result.escalation?.customerLine).toBe(HAND);
  });
  it("the audit row carries the pipeline's turnId at its top", async () => {
    const d = deps([respond({ reply: "היי, איך אפשר לעזור?" })]);
    await runV3Turn({ ...say("היי"), turnId: "c2a8839b", inboundIds: [] }, d);
    expect((d.audit.mock.calls[0] as any)[0].metadata).toMatchObject({ turnId: "c2a8839b", trace: { turnId: "c2a8839b" } });
  });
});

describe("★ discovery first in v3 (2026-11-23, the Medina rerun)", () => {
  const sayAll = (msgs: string[]) => { H.history = msgs.map((body) => ({ direction: "INBOUND", body, createdAt: new Date() })); return { ...IN, incomingMessage: msgs.at(-1)! }; };
  it("held: no product prefetch, no product tool offered, the discovery note in the context", async () => {
    H.style = { discoveryFirst: true };
    const d = deps([respond({ reply: "ואיזה סגנון מחפשים?" })]);
    const r = await runV3Turn(sayAll(["אני מחפשת שמלת כלה", "באוגוסט"]), d);
    const p: any = (d.generate.mock.calls[0] as any)[0];
    expect(p.tools.map((t: any) => t.function.name)).not.toContain("woocommerce.list_products");
    expect(p.messages.map((m: any) => String(m.content)).join("\n")).toMatch(/## Discovery first/);
    expect(d.adapter.mock.calls.filter((c: any) => /list_products/.test(c[0].toolFunctionName))).toHaveLength(0);
    expect(r.reply).toBe("ואיזה סגנון מחפשים?");
  });
  it("held with a product word in the message ('במידה M', one answer): still no product prefetch", async () => {
    H.style = { discoveryFirst: true };
    const d = deps([respond({ reply: "ולאיזה אירוע?" })]);
    await runV3Turn(sayAll(["אני מחפשת שמלת כלה", "משהו במידה M"]), d);
    expect(d.adapter.mock.calls.filter((c: any) => /list_products/.test(c[0].toolFunctionName))).toHaveLength(0);
  });
  it("a held reply that points 'below' becomes the discovery question", async () => {
    H.style = { discoveryFirst: true };
    const r = await runV3Turn(sayAll(["אני מחפשת שמלת כלה", "באוגוסט"]), deps([respond({ reply: "כאן למטה שתי אפשרויות: שמלת נסיכה ושמלת בת ים." })]));
    expect(r.reply).toBe("כדי למצוא את המתאים: מה הכי חשוב לך, ולאיזה שימוש?");
  });
  it("★ no product asked yet (dev rerun, Medina ccf5d0f0 turn 2: 'בספטמבר הבא' after 'אני מתחתנת!'): nothing of the store is fetched or offered", async () => {
    H.style = { discoveryFirst: true };
    const d = deps([respond({ reply: "איזה כיף 🤍 איזה סגנון שמלה את אוהבת?" })]);
    const r = await runV3Turn(sayAll(["היי, אני מתחתנת!", "בספטמבר הבא"]), d);
    const p: any = (d.generate.mock.calls[0] as any)[0];
    expect(p.tools.map((t: any) => t.function.name)).not.toContain("woocommerce.list_products");
    expect(d.adapter.mock.calls.filter((c: any) => /list_products/.test(c[0].toolFunctionName))).toHaveLength(0);
    expect(r.reply).toMatch(/איזה סגנון/);
  });
  it.each([
    [["היי, אני מתחתנת!", "בספטמבר הבא", "אוהבת תחרה ומחוך"]],
    [["היי, אני מתחתנת!", "בספטמבר הבא", "אוהבת תחרה ומחוך", "אפשר לראות שמלות?"]],
    [["היי, אני מתחתנת!", "אוהבת שמלות בת ים"]],
  ])("★ opens once a style, a preference or an ask to see is given (dev rerun of 45e6f2351, Medina cbb8a32b, c0d818f5): %j", async (msgs) => {
    H.style = { discoveryFirst: true };
    const d = deps([respond({ reply: "יש כמה דגמים." })]);
    await runV3Turn(sayAll(msgs as string[]), d);
    expect((d.generate.mock.calls[0] as any)[0].tools.map((t: any) => t.function.name)).toContain("woocommerce.list_products");
  });
  it("off: the product tool is offered as before", async () => {
    const d = deps([respond({ reply: "יש לנו כמה שמלות." })]);
    await runV3Turn(sayAll(["אני מחפשת שמלת כלה", "באוגוסט"]), d);
    expect((d.generate.mock.calls[0] as any)[0].tools.map((t: any) => t.function.name)).toContain("woocommerce.list_products");
  });
});

describe("P6: the edge cases in code, before the model", () => {
  it("★ the conversation's state NOW never silences a turn (2026-11-23, prod replay: 32 business turns silent): the worker gates those", async () => {
    for (const conv of [{ relevanceCategory: "personal", relevanceConfidence: 0.4 }, { relevanceCategory: "marketing" }, { handledBy: "human", isHandedOver: true }]) {
      H.conv = conv;
      const d = deps([respond({ reply: "אפשר לשלם בביט, כן." , claims: [] })]);
      const r = await runV3Turn(say("האם אפשר לשלם בביט?"), d);
      expect(d.generate, JSON.stringify(conv)).toHaveBeenCalled();
      expect(r.trace.outcome).not.toBe("silent");
    }
  });
  it("an automated message is still silent", async () => {
    const { beforeModel } = await import("../services/reply-engine/v3/edges");
    expect(beforeModel({ incoming: "x", conversation: { channel: "GMAIL", customerExternalId: "noreply@accounts.example.com" }, lastInbound: { body: "Reset your password" } })).toMatchObject({ action: "silent" });
  });
  it("a person or a call asked for, a legal word: the approved line, no model call", async () => {
    for (const m of ["אני רוצה לדבר עם נציג", "תתקשרו אליי בבקשה", "אני אתבע אתכם"]) {
      const d = deps([]);
      const r = await runV3Turn(say(m), d);
      expect(r.reply, m).toBe(HAND);
      expect(d.generate).not.toHaveBeenCalled();
    }
  });
  it("a note to the team: the thanks and a person", async () => {
    const r = await runV3Turn(say("לצוות - שימו לב שהשליח השאיר את החבילה אצל השכנה. תודה."), deps([]));
    expect(r.reply).toBe(`תודה על העדכון. ${HAND}`);
  });
  it("a damaged delivery: the answer and a person, no stop-use line (2026-12-15, Support's audit: a cracked tray, a cut rug)", async () => {
    const r = await runV3Turn(say("המשטח הגיע שבור"), deps([respond({ reply: "מצטערים לשמוע. יש אחריות לשנה על המוצר." })]));
    expect(r.reply).toBe(`מצטערים לשמוע. יש אחריות לשנה על המוצר. ${HAND}`);
    expect(r.handoff).not.toBeNull();
    expect((r.trace as any).damaged).toBe(true);
  });
  it("★ the business's rules explain warranty or repair: the answer under them, no forced hand-over (Pandora demo 12-15)", async () => {
    const e = await import("../services/reply-engine/v3/engine");
    expect([e.rulesCoverDamage("צמיד שנשבר: להסביר את האחריות"), e.harmBeyondBreak(["הסוגר של הצמיד שלי נשבר אחרי חודשיים, מה עושים?"]), e.harmBeyondBreak(["הצמיד נשבר וחתך לי את היד"])]).toEqual([true, false, true]);
    H.agent = { customInstructions: "צמיד שנשבר: להסביר את האחריות (שנתיים על פגמי ייצור) ואת תהליך התיקון בחנות, ולהעביר לנציג רק אם הלקוחה מבקשת." };
    const r = await runV3Turn(say("הסוגר של הצמיד שלי נשבר אחרי חודשיים, מה עושים?"), deps([respond({ reply: "מצטערים לשמוע. על הצמיד יש אחריות לשנתיים על פגמי ייצור, ואפשר להביא אותו לתיקון בחנות." })]));
    expect(r.handoff).toBeNull();
    expect(r.reply).toBe("מצטערים לשמוע. על הצמיד יש אחריות לשנתיים על פגמי ייצור, ואפשר להביא אותו לתיקון בחנות.");
    expect((r.trace as any).damagedByRules).toBe(true);
  });
  it("rules that cover damage: the model's own hand-over stands; harm is a person's whatever the rules say", async () => {
    H.agent = { customInstructions: "על כל מוצר פגום: להסביר את האחריות ואת התיקון." };
    const asked = await runV3Turn(say("הסוגר נשבר, אני רוצה לדבר עם נציג"), deps([respond({ reply: "", claims: [], handoff: { reason: "customer_asked" } } as any)]));
    expect(asked.handoff).not.toBeNull();
    const harm = await runV3Turn(say("המכשיר התחמם מאוד ויצא ממנו עשן"), deps([respond({ reply: "מצטערים לשמוע. יש אחריות לשנה על המוצר." })]));
    expect(harm.handoff).not.toBeNull();
    expect((harm.trace as any).damaged).toBe(true);
  });
  it("★ harm or a risk in use: the answer, the stop-use line, a person", async () => {
    const r = await runV3Turn(say("המכשיר התחמם מאוד ויצא ממנו עשן"), deps([respond({ reply: "מצטערים לשמוע. יש אחריות לשנה על המוצר." })]));
    expect(r.reply).toBe(`מצטערים לשמוע. יש אחריות לשנה על המוצר. בינתיים מומלץ להפסיק להשתמש בזה. ${HAND}`);
  });
});

describe("P5: the card, enforced in code", () => {
  it("asking again for a detail the card holds is a re-ask reason", async () => {
    H.state = { ...H.state, facts: { order_number: "97837" } };
    const d = deps([respond({ reply: "מה מספר ההזמנה?" }), respond({ reply: "מה השאלה על הזמנה 97837?", claims: [] }, "r2")]);
    const r = await runV3Turn(say("מה עם המשלוח?"), d);
    expect((d.generate.mock.calls[1] as any)[0].messages.at(-1).content).toMatch(/order_number=97837/);
    expect(r.reply).toBe("מה השאלה על הזמנה 97837?");
  });
  it("an action already waiting is refused before it runs", async () => {
    H.state = { ...H.state, pending: [{ kind: "pending", text: "woocommerce.cancel_order: waiting for approval" }] };
    const d = deps([toolCall("woocommerce.cancel_order", { order_id: 97837 }), respond({ reply: "בקשת הביטול כבר ממתינה לאישור." }, "r2")]);
    await runV3Turn(say("תבטלו את הזמנה 97837"), d);
    const env = (d.runTools.mock.calls[0] as any)[0];
    expect(env.refuse("woocommerce.cancel_order", {})).toMatch(/already sent/);
  });
});

describe("★ prod replay --engine both, c30d7395 (2026-11-23)", () => {
  it("#1 a pass line is a re-ask reason; the clean second draft goes", async () => {
    const d = deps([respond({ reply: "צריך בירור מול הצוות לגבי מקור השיער." }), respond({ reply: "המברשות נעשו בעבודת יד." }, "r2")]);
    const r = await runV3Turn(say("מאיזה שיער המברשות?"), d);
    expect((d.generate.mock.calls[1] as any)[0].messages.at(-1).content).toMatch(/team or a person will check/);
    expect(r.reply).toBe("המברשות נעשו בעבודת יד.");
  });
  it("#1 twice: the approved line alone, no team sentence", async () => {
    const bad = { reply: "הבקשה כבר הועברה לצוות להמשך טיפול כאן בצ׳אט." };
    const r = await runV3Turn(say("מה עם ההחזר שלי?"), deps([respond(bad), respond(bad, "r2")]));
    expect(r.reply).toBe(HAND);
  });
  it("#4 the push to customer service or the contact page is a pass line", async () => {
    const d = deps([respond({ reply: "שירות הלקוחות זמין בוואטסאפ בלבד. אפשר גם לשלוח פנייה דרך עמוד «צור קשר» באתר כדי שנציג יחזור." }), respond({ reply: "אפשר לכתוב כאן ונמשיך מכאן." }, "r2")]);
    const r = await runV3Turn(say("איך יוצרים קשר?"), d);
    expect(d.generate).toHaveBeenCalledTimes(2);
    expect(r.reply).toBe("אפשר לכתוב כאן ונמשיך מכאן.");
  });
  it("a clarifying question with a hand-over: the question goes, the hand-over does not", async () => {
    const r = await runV3Turn(say("איזה גוון יתאים לי?"), deps([respond({ reply: "איזה מייקאפ מדובר, Cover Me או טינט?", handoff: "shade match" })]));
    expect(r.reply).toBe("איזה מייקאפ מדובר, Cover Me או טינט?");
    expect(r.handoff).toBeNull();
    expect((r.trace as any).handoffDroppedForQuestion).toBe("shade match");
  });
  it("#2 a hand-over with no lookup: the engine looks on her last messages and the model answers from it", async () => {
    H.history = [{ direction: "INBOUND", body: "אני מחפשת משטח למיקסר", createdAt: new Date() }, { direction: "OUTBOUND", body: "מה המידות של הבסיס?", createdAt: new Date() }, { direction: "INBOUND", body: "רוחב 18 ס״מ ועומק 35 ס״מ", createdAt: new Date() }];
    const adapter = vi.fn().mockResolvedValueOnce({ ok: true, result: [] }).mockResolvedValue({ ok: true, result: [{ id: 7, name: "משטח הזזה 40x23", price: "149", stock_status: "instock", description: "רוחב 23 ס\"מ, אורך 40 ס\"מ" }] });
    const d = deps([respond({ reply: "אבדוק איזה משטח מתאים.", handoff: "which board fits" }), respond({ reply: "משטח הזזה 40x23 מתאים לבסיס כזה.", claims: [] }, "r2")], { adapter, knowledge: vi.fn(async () => "") });
    const r = await runV3Turn({ ...IN, incomingMessage: "רוחב 18 ס״מ ועומק 35 ס״מ" }, d);
    expect(adapter.mock.calls.length).toBe(2);
    expect(String(adapter.mock.calls[1][0].args.query ?? "")).toMatch(/משטח/);
    expect(r.reply).toBe("משטח הזזה 40x23 מתאים לבסיס כזה.");
    expect(r.handoff).toBeNull();
    expect((r.trace as any).lookedBeforeHandoff).toMatchObject({ products: true, found: 1 });
  });
  it("#3 an undeclared stock, material, status or size is a re-ask reason", () => {
    const none = new Map();
    for (const reply of ["המוצר במלאי.", "הוא עשוי מעץ.", "ההזמנה שלך נשלחה.", "הרוחב 40 ס\"מ."]) expect(verifyTurn({ reply, claims: [], sources: none, handoff: false }).ok, reply).toBe(false);
    expect(verifyTurn({ reply: "אשמח לעזור במה שצריך.", claims: [], sources: none, handoff: false }).ok).toBe(true);
  });
  it("a 'not known' about what she asked: a person takes it, beside the sentence", async () => {
    // What she asked is the part not known: no re-ask, a person takes it (2026-11-24, missingWhatSheAsked).
    const bad = { reply: "לא מופיע לי מידע אם יש תמונה נפרדת לכל גוון." };
    const d = deps([respond(bad), respond(bad, "r2")]);
    const r = await runV3Turn(say("יש תמונה לכל גוון?"), d);
    // 2026-11-27: one resolve round first; the same bare "not known" again leaves nothing to answer with: a person.
    expect(d.generate).toHaveBeenCalledTimes(2);
    expect((r.trace as any).resolveRound).toBeTruthy();
    expect(r.reply).toBe(`${HAND}`);
  });
  it("a long dash, an en dash or a non-breaking hyphen: normalised to \"-\" on every outbound text, no re-ask", async () => {
    const d = deps([respond({ reply: "עובי החומר 2.2\u20132.5 מ\"מ \u2014 לפי הדגם\u2011ים.", claims: [{ kind: "size", value: "2.2", sourceId: "K1" }] })], { knowledge: vi.fn(async () => "### Source 1: מפרט\nעובי החומר 2.2 עד 2.5 מ\"מ") });
    const r = await runV3Turn(say("מה עובי השטיח?"), d);
    expect(d.generate).toHaveBeenCalledTimes(1);
    // A dash between words reads as a pause: a comma (2026-12-01); the range stays.
    expect(r.reply).toBe("עובי החומר 2.2-2.5 מ\"מ, לפי הדגם-ים.");
  });
});

describe("★ v3 tool bounds (2026-11-23, prod timeouts)", () => {
  it("a model tool round runs under at least 3 s, and the trace keeps each call's ms and bound", async () => {
    const runTools = vi.fn(async (_env: any, calls: any[]) => calls.map((c) => ({ callId: c.id, tool: c.function.name, args: {}, decision: "allow", content: "{}", ms: 42, outcome: "ok", boundMs: 10000 })));
    const d = deps([toolCall("woocommerce.get_order", { order_id: 1 }), respond({ reply: "ההזמנה בדרך.", claims: [{ kind: "status", value: "בדרך", sourceId: "T1" }] }, "r2")], { runTools });
    const r = await runV3Turn(say("איפה ההזמנה 1 שלי? מתי תגיע"), d);
    expect((runTools.mock.calls[0] as any)[0].toolTimeoutMs).toBeGreaterThanOrEqual(3000);
    expect(r.trace.tools[0]).toMatchObject({ tool: "woocommerce.get_order", ms: 42, boundMs: 10000 });
  });
  it("late in the turn (the model took 3.5 s of the fit budget): still 3 s, not what is left", async () => {
    let clock = 1_000_000;
    const runTools = vi.fn(async (_env: any, calls: any[]) => calls.map((c) => ({ callId: c.id, tool: c.function.name, args: {}, decision: "allow", content: "{}", ms: 5, outcome: "ok" })));
    const answers = [toolCall("woocommerce.list_products", { query: "משטח" }), respond({ reply: "יש משטח מתאים." }, "r2")];
    const generate = vi.fn(async () => { clock += 3500; return answers.shift(); });
    await runV3Turn(say("יש לכם משטח במידה 40 על 23?"), deps([], { runTools, generate, now: () => clock }));
    expect((runTools.mock.calls[0] as any)[0].toolTimeoutMs).toBe(3000);
  });
});

describe("★ prod replay of 79ff72ab (240 turns): hand over less, answer from what is there", () => {
  it("'עוד' is no lawyer: 'ועוד שאלה', 'עוד 1', 'עוד לא קיבלתי' reach the model", async () => {
    const { beforeModel } = await import("../services/reply-engine/v3/edges");
    for (const m of ["ועוד שאלה מודדים מהצד הרחב יותר את הרוחב", "אני צריכה עוד 1 עבור הנינג'ה", "זה הדגם עוד לא קיבלתי אותו", "I have an issue with the size"]) expect(beforeModel({ incoming: m, conversation: {} }).action, m).toBe("model");
    for (const m of ["אני אפנה לעו\"ד", "אני אתבע אתכם", "I will sue you"]) expect(beforeModel({ incoming: m, conversation: {} }).action, m).toBe("handoff");
  });
  it("a question reads the knowledge even when it also cues orders", () => {
    const c = keywordCues("נשמח להגיע לנשר, האם שם אפשר?");
    expect(c.orders).toBe(true);
    expect(c.knowledge).toBe(true);
  });
  it("a policy declared as an 'action' is checked as a fact against its source, not failed", async () => {
    const d = deps([respond({ reply: "התשלום מתבצע דרך האתר בלבד, לא ניתן לשלם במקום.", claims: [{ kind: "action", value: "התשלום מתבצע דרך האתר בלבד", sourceId: "K1" }] })], { knowledge: vi.fn(async () => "### Source 1: מדיניות\nהתשלום מתבצע דרך האתר בלבד. איסוף עצמי מהמחסן בנשר בתיאום מראש.") });
    const r = await runV3Turn(say("נשמח להגיע לנשר, האם שם ניתן לשלם במקום?"), d);
    expect(r.reply).toBe("התשלום מתבצע דרך האתר בלבד, לא ניתן לשלם במקום.");
    expect(r.handoff).toBeNull();
  });
  it("a hand-over after a knowledge search only: the engine reads the store too", async () => {
    H.history = [{ direction: "INBOUND", body: "אני מחפשת משטח למיקסר בורמן", createdAt: new Date() }, { direction: "INBOUND", body: "עומק 35 ס״מ ורוחב 18.", createdAt: new Date() }];
    const adapter = vi.fn().mockResolvedValueOnce({ ok: true, result: [] }).mockResolvedValue({ ok: true, result: [{ id: 7, name: "משטח הזזה 40x23", price: "149", stock_status: "instock", description: "רוחב 23, עומק 40" }] });
    const runTools = vi.fn(async (_env: any, calls: any[]) => calls.map((c) => ({ callId: c.id, tool: c.function.name, args: {}, decision: "allow", content: "nothing", ms: 5, outcome: "ok" })));
    const d = deps([toolCall("search_knowledge", { query: "משטח" }), respond({ reply: "בדיקת ההתאמה הועברה.", handoff: "fit check" }, "r2"), respond({ reply: "משטח הזזה 40x23 מתאים לבסיס כזה.", claims: [] }, "r3")], { adapter, runTools, knowledge: vi.fn(async () => "") });
    const r = await runV3Turn({ ...IN, incomingMessage: "עומק 35 ס״מ ורוחב 18." }, d);
    expect(r.reply).toBe("משטח הזזה 40x23 מתאים לבסיס כזה.");
    expect((r.trace as any).lookedBeforeHandoff).toMatchObject({ products: true });
  });
  it("a partial answer is no re-ask; what she asked not stated: the answer and a person (Omer, 2026-11-24)", async () => {
    const partial = { reply: "המידות המדויקות לא מצוינות; התיק מתואר כקומפקטי ונוח לנשיאה.", claims: [] };
    const d = deps([respond(partial), respond(partial, "r2")]);
    const r = await runV3Turn(say("מה המידות של תיק האיפור?"), d);
    // 2026-11-27 (Omer: a partial answer beats a hand-over): after the resolve round the model keeps the partial answer
    // with no missing_fact, and it is sent as it is.
    expect(d.generate).toHaveBeenCalledTimes(2);
    // The "not stated" clause goes (notStatedCut), the answer stays, and no hand-over.
    expect(r.reply).toBe("התיק מתואר כקומפקטי ונוח לנשיאה.");
    expect(r.handoff).toBeNull();
  });
  it("the card no longer tells the model the conversation was handed over", async () => {
    H.state = { ...H.state, facts: { "_v3.handoff": "handed over 2026-11-23: legal word or threat" } };
    const d = deps([respond({ reply: "היי, איך אפשר לעזור?" })]);
    await runV3Turn(say("היי"), d);
    expect((d.generate.mock.calls[0] as any)[0].messages.map((m: any) => String(m.content)).join("\n")).not.toMatch(/handed over|hand-over:/);
  });
});

describe("★ product attributes read the product (79ff72ab replay, item 1)", () => {
  it("shade, colour, size, material, a picture: product questions", () => {
    for (const m of ["איזה גוון מייקאפ יתאים לעור שלי?", "יש תמונה של הגלגלים?", "המשטח בגוון במבוק כהה זה עץ?", "רק תיק איפור קטן?"]) expect(keywordCues(m).products, m).toBe(true);
    // Each word on its own.
    for (const m of ["ובאיזה גוון?", "יש צילום?", "זה במבוק?"]) expect(keywordCues(m).products, m).toBe(true);
  });
  it("the product in focus is read by its id, and its data is in the context", async () => {
    H.state = { ...H.state, facts: { "_v3.focus": "משטח הזזה שקוף" }, offeredItems: [{ ref: "7", title: "משטח הזזה שקוף" }] };
    const adapter = vi.fn(async (o: any) => (o.toolFunctionName === "woocommerce.get_product" ? { ok: true, result: { id: 7, name: "משטח הזזה שקוף", description: "בסיס : פרספקס שקוף" } } : { ok: true, result: [] }));
    const d = deps([respond({ reply: "כן, הבסיס עשוי מפרספקס שקוף.", claims: [{ kind: "material", value: "פרספקס שקוף", sourceId: "P1" }] })], { adapter });
    const r = await runV3Turn(say("והוא שקוף?"), d);
    expect(adapter.mock.calls.find((c: any) => c[0].toolFunctionName === "woocommerce.get_product")?.[0].args).toMatchObject({ product_id: "7" });
    expect((d.generate.mock.calls[0] as any)[0].messages.map((m: any) => String(m.content)).join("\n")).toMatch(/\[P1\] Product: משטח הזזה שקוף/);
    expect(r.reply).toBe("כן, הבסיס עשוי מפרספקס שקוף.");
  });
});

describe("★ the bamboo turn (79ff72ab replay: \"משטח הבמבוק עשוי מעץ\" was SENT; the product says perspex)", () => {
  const P = { id: "P1", kind: "product" as const, text: JSON.stringify({ name: "משטח הזזה במבוק כהה", description: "משטח במראה עץ במבוק כהה. מפרט טכני בסיס : פרספקס גלגלים : פלדת אל חלד" }) };
  it("a material the product data contradicts fails, even declared against a source that has the word", () => {
    const sources = new Map([["P1", P]]);
    const v = verifyTurn({ reply: "כן, משטח הבמבוק עשוי מעץ.", claims: [{ kind: "material", value: "עץ", sourceId: "P1" }], sources, handoff: false });
    expect(v.ok).toBe(false);
    expect(v.failed.map((f) => f.reason).join(" ")).toMatch(/not the one the product's data gives/);
    expect(verifyTurn({ reply: "הבסיס עשוי מפרספקס.", claims: [{ kind: "material", value: "פרספקס", sourceId: "P1" }], sources, handoff: false }).ok).toBe(true);
  });
  it("through a turn: re-asked, and the second draft says perspex", async () => {
    const adapter = vi.fn(async () => ({ ok: true, result: [JSON.parse(P.text)] }));
    const d = deps([respond({ reply: "כן, משטח הבמבוק עשוי מעץ.", claims: [{ kind: "material", value: "עץ", sourceId: "P1" }] }), respond({ reply: "הבסיס עשוי מפרספקס; המראה הוא של עץ במבוק.", claims: [{ kind: "material", value: "פרספקס", sourceId: "P1" }] }, "r2")], { adapter });
    const r = await runV3Turn(say("המשטח בגוון במבוק כהה זה עץ?"), d);
    expect(r.reply).toBe("הבסיס עשוי מפרספקס; המראה הוא של עץ במבוק.");
  });
});

describe("★ replay 4 (d2e91aa3): never send a failing draft; sources the model cites", () => {
  it("out of time for the re-ask: the failing sentence goes, the rest stands", async () => {
    let clock = 1_000_000;
    const generate = vi.fn(async () => { clock += 9000; return respond({ reply: "יש לנו שטיחים בעובי 2.2 מ\"מ. אנחנו הספק הגדול ביותר בארץ.", claims: [{ kind: "size", value: "2.2", sourceId: "K1" }, { kind: "fact", value: "הספק הגדול ביותר בארץ", sourceId: "K1" }] }); });
    const r = await runV3Turn(say("האם יש לכם שטיחים עבים יותר?"), deps([], { generate, now: () => clock, knowledge: vi.fn(async () => "### Source 1: מפרט\nעובי החומר 2.2 עד 2.5 מ\"מ") }));
    expect(generate).toHaveBeenCalledTimes(1);
    expect(r.reply).toBe("יש לנו שטיחים בעובי 2.2 מ\"מ.");
    expect(r.reply).not.toMatch(/הגדול ביותר/);
  });
  it("second failure with nothing left to answer: the hand-over line, never the draft", async () => {
    const bad = { reply: "אנחנו הספק הגדול ביותר בארץ.", claims: [{ kind: "fact", value: "הספק הגדול ביותר בארץ", sourceId: "K1" }] };
    const r = await runV3Turn(say("מי אתם?"), deps([respond(bad), respond(bad, "r2")], { knowledge: vi.fn(async () => "### Source 1: אודות\nחנות משטחים") }));
    expect(r.reply).toBe(HAND);
  });
  it("a fact cited with a wrong id is verified by the source that holds it; previous_reply and business are sources", () => {
    const sources = new Map<string, any>([["K5", { id: "K5", kind: "knowledge", text: "מודדים רוחב ועומק של הבסיס" }], ["previous_reply", { id: "previous_reply", kind: "knowledge", text: "שלחנו לך את מדריך המדידה" }]]);
    expect(verifyTurn({ reply: "מודדים רוחב ועומק.", claims: [{ kind: "fact", value: "מודדים רוחב ועומק של הבסיס", sourceId: "K2" }], sources, handoff: false }).ok).toBe(true);
    expect(verifyTurn({ reply: "כמו ששלחנו.", claims: [{ kind: "fact", value: "מדריך המדידה", sourceId: "previous_reply" }], sources, handoff: false }).ok).toBe(true);
  });
  it("an undeclared price that a source holds is not a re-ask; one no source holds still is", () => {
    const sources = new Map<string, any>([["P1", { id: "P1", kind: "product", text: "{\"price\":\"149\"}" }]]);
    expect(verifyTurn({ reply: "הוא עולה 149 ₪.", claims: [], sources, handoff: false }).ok).toBe(true);
    expect(verifyTurn({ reply: "הוא עולה 99 ₪.", claims: [], sources, handoff: false }).ok).toBe(false);
  });
  it("'no product fits' with no store search: re-asked to search", async () => {
    const d = deps([respond({ reply: "לפי המידות לא נמצא משטח מתאים." }), respond({ reply: "מה הרוחב והעומק של הבסיס?" }, "r2")], { adapter: vi.fn(async () => ({ ok: true, result: [] })) });
    H.stores = [];
    const r = await runV3Turn(say("רוחב 19.5 ועומק 47.7"), d);
    expect((d.generate.mock.calls[1] as any)[0].messages.at(-1).content).toMatch(/store was not searched/);
    expect(r.reply).toBe("מה הרוחב והעומק של הבסיס?");
  });
});

describe("★ replay 6 (1cfd7abb): a salvaged reply is clean in the trace; the business's rules are a source", () => {
  it("second draft fails, salvage succeeds: the trace's claims are the sent text's, the drafts kept apart", async () => {
    const bad = { reply: "יש לנו שטיחים בעובי 2.2 מ\"מ. אנחנו הספק הגדול ביותר בארץ.", claims: [{ kind: "size", value: "2.2", sourceId: "K1" }, { kind: "fact", value: "הספק הגדול ביותר בארץ", sourceId: "K1" }] };
    const r = await runV3Turn(say("האם יש לכם שטיחים עבים יותר?"), deps([respond(bad), respond(bad, "r2")], { knowledge: vi.fn(async () => "### Source 1: מפרט\nעובי החומר 2.2 עד 2.5 מ\"מ") }));
    expect(r.reply).toBe("יש לנו שטיחים בעובי 2.2 מ\"מ.");
    expect(r.trace.claims.failed).toBe(0);
    expect((r.trace as any).claimsDrafts.some((x: any) => x.failed > 0)).toBe(true);
    const { inventedSentV3 } = await import("../scripts/replay-v2");
    expect(inventedSentV3(r)).toBeNull();
  });
  it("a fact the business's own rules hold passes (the measurement guide's link)", async () => {
    H.rules = ["כשלא מצליחים למצוא מוצר מתאים לפי המידות, שלח את המדריך https://smoovee-ltd.com/guide"];
    const d = deps([respond({ reply: "הנה מדריך המדידה: https://smoovee-ltd.com/guide", claims: [{ kind: "fact", value: "https://smoovee-ltd.com/guide", sourceId: "business rules" }] })], { knowledge: vi.fn(async () => "") });
    const r = await runV3Turn(say("איך מודדים?"), d);
    expect(r.trace.claims.failed).toBe(0);
    expect(d.generate).toHaveBeenCalledTimes(1);
  });
});

describe("★ final replay (5c28fc53), NE'A: the product's own text, the product in play, answer over hand-over", () => {
  it("a long description reaches the model whole enough to hold the shades", async () => {
    const desc = "פודרה מינרלית. ".repeat(30) + "גוונים: Light עם אנדרטון ורוד, Medium עם אנדרטון ניטרלי, Tan עם אנדרטון חם.";
    const adapter = vi.fn(async () => ({ ok: true, result: [{ id: 9, name: "מייקאפ פודרה Cover Me", description: desc }] }));
    const d = deps([respond({ reply: "יש שלושה גוונים: Light, Medium ו-Tan.", claims: [] })], { adapter });
    await runV3Turn(say("איזה גוון מייקאפ יתאים לעור שלי?"), d);
    expect((d.generate.mock.calls[0] as any)[0].messages.map((m: any) => String(m.content)).join("\n")).toMatch(/Tan עם אנדרטון חם/);
  });
  it("no focus set: the last product shown is read by its id", async () => {
    H.state = { ...H.state, offeredItems: [{ ref: "1046", title: "שפתוני מט-ליפ ולתיק! - Liptik" }] };
    const adapter = vi.fn(async (o: any) => (o.toolFunctionName === "woocommerce.get_product" ? { ok: true, result: { id: 1046, name: "שפתוני מט-ליפ ולתיק! - Liptik", description: "Classtik ורוד-חום טבעי, Cocotik חום אדמדם" } } : { ok: true, result: [] }));
    const d = deps([respond({ reply: "לפי תיאור הגוונים: Classtik ורוד-חום טבעי ו-Cocotik חום אדמדם.", claims: [] })], { adapter });
    const r = await runV3Turn(say("אני רוצה לראות איך נראה כל צבע"), d);
    expect(adapter.mock.calls.some((c: any) => c[0].toolFunctionName === "woocommerce.get_product" && c[0].args.product_id === "1046")).toBe(true);
    expect(r.handoff).toBeNull();
  });
  it("a grounded answer with a side detail not stated: the answer goes, the hand-over does not", async () => {
    const d = deps([respond({ reply: "הטינט עמיד לאורך כל היום ולא נמרח. על עמידות הגלוס לא מצוין.", handoff: "gloss durability", claims: [] })], { knowledge: vi.fn(async () => "### Source 1: טינט\nהטינט עמיד לאורך כל היום ולא נמרח") });
    const r = await runV3Turn(say("האם המוצרים עמידים?"), d);
    expect(r.handoff).toBeNull();
    // The "not stated" side detail is never the customer's answer (2026-11-25): the answer goes alone.
    expect(r.reply).toBe("הטינט עמיד לאורך כל היום ולא נמרח.");
  });
  it("★ Omer: missing what she asked stays a hand-over, beside the answer (\"מה המידות של הקייס?\")", async () => {
    const d = deps([respond({ reply: "המידות המדויקות לא מצוינות; הקייס מתואר כקומפקטי ונוח לנשיאה בתיק היד.", handoff: "dimensions not listed", claims: [] })], { knowledge: vi.fn(async () => "### Source 1: קייס\nקייס עור קומפקטי ונוח לנשיאה בתיק היד") });
    const r = await runV3Turn(say("מה המידות של הקייס?"), d);
    expect(r.handoff).not.toBeNull();
    expect(r.reply).toBe(`הקייס מתואר כקומפקטי ונוח לנשיאה בתיק היד. ${HAND}`);
  });
  it("missingWhatSheAsked: the asked word unanswered, or answered by another sentence", async () => {
    const { missingWhatSheAsked } = await import("../services/reply-engine/v3/engine");
    expect(missingWhatSheAsked("המידות המדויקות לא מצוינות; הקייס מתואר כקומפקטי.", "מה המידות של הקייס?")).toBe(true);
    expect(missingWhatSheAsked("הטינט עמיד לאורך היום. על עמידות הגלוס לא מצוין.", "האם המוצרים עמידים?")).toBe(false);
    expect(missingWhatSheAsked("הטינט עמיד לאורך היום. על המשלוח לא מצוין.", "הטינט עמיד?")).toBe(false);
  });
  it("an ungrounded reply with a hand-over keeps the hand-over", async () => {
    const r = await runV3Turn(say("יש לכם מבצע לחג?"), deps([respond({ reply: "בודקים את זה בשבילך כעת עם הנהלה.", handoff: "holiday sale" })], { knowledge: vi.fn(async () => "") }));
    expect(r.reply).toBe(HAND);
  });
});

describe("★ replay 8 (c28a2a0e): missing what she asked goes to a person both ways; the template is clean", () => {
  it("no hand-over set, the asked thing not stated: answer + the approved line", async () => {
    // Beside the line only a whole answer sentence stays; a sentence holding a "not stated" clause goes whole (2026-11-25,
    // Supervisor: a comma cut left fragments, "איך עובד הקמפיין.").
    const cases: Array<[string, string, string]> = [
      ["האם יש משטח שקוף", "המשטחים מגיעים בשחור ולבן, ולא מצוין אם יש דגם שקוף.", ""],
      ["יש הנחה למשרתי מילואים?", "לא מצוין שיש הנחה ייעודית למשרתי מילואים. יש 5% הנחה לחברי המועדון.", "יש 5% הנחה לחברי המועדון."],
    ];
    for (const [ask, ans, kept] of cases) {
      const d = deps([respond({ reply: ans, claims: [] })], { knowledge: vi.fn(async () => "### Source 1: מידע\nהמשטחים מגיעים בשחור ולבן. 5% הנחה לחברי המועדון.") });
      const r = await runV3Turn(say(ask), d);
      expect(r.handoff, ask).not.toBeNull();
      expect(r.reply, ask).toBe(kept ? `${kept} ${HAND}` : HAND);
    }
  });
  it("a side detail not stated, the question answered: no hand-over added", async () => {
    const d = deps([respond({ reply: "הטינט עמיד לאורך כל היום ולא נמרח. על עמידות הגלוס לא מצוין.", claims: [] })], { knowledge: vi.fn(async () => "### Source 1: טינט\nהטינט עמיד לאורך כל היום ולא נמרח") });
    const r = await runV3Turn(say("האם המוצרים עמידים?"), d);
    expect(r.handoff).toBeNull();
  });
  it("the small-talk template after two failures: trace.claims is the template's, never invented sent", async () => {
    const bad = "תודה רבה לך! שמחים לעזור, אם יש לך עוד שאלה על משלוח הזמנה החזר או כל דבר אחר ספר/י לנו";
    const r = await runV3Turn(say("תודה"), deps([respond({ reply: bad }), respond({ reply: bad }, "r2")]));
    expect(r.reply).toBe("בשמחה!");
    expect(r.trace.claims.failed).toBe(0);
    const { inventedSentV3 } = await import("../scripts/replay-v2");
    expect(inventedSentV3(r)).toBeNull();
  });
});

describe("★ the final replay's blocker (189f3658): a fake transfer never goes out as an answer", () => {
  it("re-asked; twice: the approved line with a real hand-over", async () => {
    const bad = { reply: "אין לי זמן חזרה מדויק. העברתי את הפנייה לבדיקה, וכרגע אין עדכון על מועד חזרה." };
    const d = deps([respond(bad), respond(bad, "r2")]);
    const r = await runV3Turn(say("מתי יחזרו אליי בבקשה?"), d);
    expect((d.generate.mock.calls[1] as any)[0].messages.at(-1).content).toMatch(/team or a person will check/);
    expect(r.reply).toBe(HAND);
    expect(r.handoff).not.toBeNull();
  });
  it("salvage drops the transfer sentence when a real answer remains", async () => {
    const bad = { reply: "הגדול ביותר במלאי הוא משטח 60x40 במידות הכי רחבות. העברתי את השאלה לבדיקה מול הצוות.", claims: [{ kind: "size", value: "60x40", sourceId: "P1" }, { kind: "stock", value: "במלאי", sourceId: "P1" }] };
    const adapter = vi.fn(async () => ({ ok: true, result: [{ id: 3, name: "משטח 60x40", stock_status: "instock", description: "60x40" }] }));
    const r = await runV3Turn(say("מה המשטח הכי גדול שיש לכם?"), deps([respond(bad), respond(bad, "r2")], { adapter }));
    expect(r.reply).toBe("הגדול ביותר במלאי הוא משטח 60x40 במידות הכי רחבות.");
  });
});

describe("★ replay 10 (a525533a): a 'כן' to the bot's question is the main model's", () => {
  it("routed main, cued from the bot's question, and a team promise in it is re-asked", async () => {
    H.history = [{ direction: "OUTBOUND", body: "רוצה לשמוע על הנחות כמות?", createdAt: new Date() }, { direction: "INBOUND", body: "כן", createdAt: new Date() }];
    const knowledge = vi.fn(async () => "### Source 1: הנחות\nהנחת כמות: 10% מ-3 משטחים");
    const d = deps([respond({ reply: "אעלה בקשה מול הצוות לבדיקה מהירה של הנחות כמות." }), respond({ reply: "יש הנחת כמות של 10% מ-3 משטחים.", claims: [{ kind: "fact", value: "10% מ-3 משטחים", sourceId: "K1" }] }, "r2")], { knowledge });
    const r = await runV3Turn({ ...IN, incomingMessage: "כן" }, d);
    expect(r.trace.router).toBe("main");
    expect((d.generate.mock.calls[0] as any)[0].model).toBe("main-model");
    expect(knowledge).toHaveBeenCalled();
    expect(r.reply).toBe("יש הנחת כמות של 10% מ-3 משטחים.");
  });
  it("a greeting that opens the conversation stays micro", async () => {
    const d = deps([respond({ reply: "היי, איך אפשר לעזור?" })]);
    const r = await runV3Turn(say("היי"), d);
    expect(r.trace.router).toBe("micro");
  });
  it("a thanks after the bot asked something is the main model's", async () => {
    H.history = [{ direction: "OUTBOUND", body: "מה המידות של הבסיס?", createdAt: new Date() }, { direction: "INBOUND", body: "תודה", createdAt: new Date() }];
    const r = await runV3Turn({ ...IN, incomingMessage: "תודה" }, deps([respond({ reply: "בשמחה! כשיהיו המידות, אפשר לכתוב אותן כאן." })]));
    expect(r.trace.router).toBe("main");
  });
});

describe("★ replay 11 (664142b1), Tehila: never sent elsewhere; what is known, then a person", () => {
  it("beside the hand-over line, a 'check with the business by phone' sentence is stripped", async () => {
    const d = deps([respond({ reply: "לא מצוין באתר אם יש הנחה למשרתי מילואים. אפשר לבדוק מול העסק בטלפון 050-6668088.", handoff: "reserve-duty discount not stated", claims: [] })], { knowledge: vi.fn(async () => "") });
    const r = await runV3Turn(say("יש הנחה למשרתי מילואים?"), d);
    expect(r.reply).toBe(`${HAND}`);
    expect(r.reply).not.toMatch(/050|מול העסק/);
  });
  it("as an answer, the push to the business's phone or e-mail is re-asked", async () => {
    const d = deps([respond({ reply: "אפשר לפנות לגבי הנחת מילואים לכתובת המייל של העסק: info@tehila.co.il." }), respond({ reply: "יש 5% הנחה לחברי המועדון. על הנחת מילואים לא מצוין.", claims: [{ kind: "fact", value: "5% הנחה לחברי המועדון", sourceId: "K1" }] }, "r2")], { knowledge: vi.fn(async () => "### Source 1: הנחות\n5% הנחה לחברי המועדון") });
    const r = await runV3Turn(say("יש הנחה למשרתי מילואים?"), d);
    expect((d.generate.mock.calls[1] as any)[0].messages.at(-1).content).toMatch(/team or a person will check|get back/);
    expect(r.reply).toBe(`יש 5% הנחה לחברי המועדון. ${HAND}`);
  });
  it("the bubon: the known part, no re-ask for an absence claim, then the line", async () => {
    const d = deps([respond({ reply: "הבובון עשוי קטיפה עם רצועות גמישות, ולא מצוין אם יש יותר ממידה אחת.", claims: [{ kind: "material", value: "קטיפה", sourceId: "P1" }, { kind: "fact", value: "הדף מציג את הבובון בלי לציין מידות", sourceId: "P1" }] })], { adapter: vi.fn(async () => ({ ok: true, result: [{ id: 5, name: "בובון קטיפה", description: "בובון קטיפה עם רצועות גמישות" }] })) });
    const r = await runV3Turn(say("האם הבובון הוא רק במידה אחת?"), d);
    expect(d.generate).toHaveBeenCalledTimes(2);
    // One sentence holding the "not stated" clause: it goes whole, the line alone (2026-11-25).
    expect(r.reply).toBe(HAND);
  });
  it("'מול העסק' alone is a push away, re-asked on an answer", async () => {
    const d = deps([respond({ reply: "את זה כדאי לברר מול העסק ישירות." }), respond({ reply: "יש 5% הנחה לחברי המועדון.", claims: [{ kind: "fact", value: "5% הנחה לחברי המועדון", sourceId: "K1" }] }, "r2")], { knowledge: vi.fn(async () => "### Source 1: הנחות\n5% הנחה לחברי המועדון") });
    const r = await runV3Turn(say("יש הנחה לחברי מועדון?"), d);
    expect(d.generate).toHaveBeenCalledTimes(2);
    expect(r.reply).toBe("יש 5% הנחה לחברי המועדון.");
  });
  it("the prompt asks for the related known fact, and never sends her elsewhere", async () => {
    const { V3_RULES } = await import("../services/reply-engine/v3/prompt");
    expect(V3_RULES).toMatch(/related fact/);
    expect(V3_RULES).toMatch(/Never send her elsewhere/);
  });
});

describe("★ replay 12 (6c6455dc): the last gate on every outgoing text", () => {
  const K = { knowledge: vi.fn(async () => "### Source 1: שירות\nאם הקוד לא הגיע, לבדוק בספאם. החלפת מידה בתיאום.") };
  it("an answer with a transfer and a question: the transfer sentence goes, the rest stands", async () => {
    const reply = "שגיאת 422 אחרי חיוב בביט לא מוסברת במידע שיש לי, אז העברתי את המקרה לבדיקה. שלחו כאן צילום מסך של השגיאה?";
    const r = await runV3Turn(say("יש לי שגיאה 422 אחרי חיוב בביט"), deps([respond({ reply, handoff: "422" })], K));
    expect(r.reply).not.toMatch(/העברתי/);
  });
  it("the real path: a hand-over the grounded answer drops, with a push-back or a transfer in it, never goes out as is", async () => {
    const KS = { knowledge: vi.fn(async () => "### Source 1: שירות\nאם הקוד לא הגיע, לבדוק בתיקיית הספאם ולבקש קוד חדש. החלפת מידה בתיאום, תוך 14 יום מקבלת ההזמנה.") };
    for (const reply of [
      "בוקר טוב, אם הקוד לא הגיע גם לספאם, כדאי לבקש קוד חדש. כדאי לפנות לשירות הלקוחות כדי לבדוק.",
      "החלפת מידה אפשרית תוך 14 יום מקבלת ההזמנה. אפשר לתאם החלפה מול שירות הלקוחות.",
      "החלפת מידה אפשרית תוך 14 יום מקבלת ההזמנה. אז העברתי את המקרה לבדיקה.",
    ]) {
      const r = await runV3Turn(say("איך מחליפים מידה?"), deps([respond({ reply, handoff: "coordination" })], KS));
      expect(r.reply, reply).not.toMatch(/שירות הלקוחות|העברתי/);
      expect(r.reply!.split(/\s+/).length, reply).toBeGreaterThan(3);
    }
  });
  it("beside the line, a transfer or a 'they will get back' sentence is stripped", async () => {
    for (const reply of ["אין לי זמן מדויק לטיפול, אז העברתי את הבירור לנציג. אפשר להתעדכן כאן בצ'אט.", "אין לי מידע מתי בדיוק יחזרו במקרה שלך."]) {
      const r = await runV3Turn(say("מתי תחזרו אליי?"), deps([respond({ reply, handoff: "follow-up" })], K));
      expect(r.reply, reply).not.toMatch(/העברתי|יחזרו/);
      expect(r.reply!.endsWith(HAND)).toBe(true);
    }
  });
  it("a product back in stock is no team promise", async () => {
    const { claimsTeam } = await import("../services/reply-engine/gates");
    expect(claimsTeam("הדגם יחזור למלאי בשבוע הבא.")).toBe(false);
    expect(claimsTeam("מתי בדיוק יחזרו במקרה שלך.")).toBe(true);
  });
});

describe("the card and the prefix", () => {
  it("keeps only details the customer said; a new intent resets the stage", () => {
    expect(saidByCustomer("40x23", ["המידות 40x23 בשחור"])).toBe(true);
    expect(saidByCustomer("לבן", ["המידות 40x23 בשחור"])).toBe(false);
    const prev = { ...H.state, intent: "buy", stage: "choosing" };
    const c = nextCard(prev, { intent: "return", collected: { size: "40x23", color: "לבן" } }, { inbound: ["המידות 40x23 בשחור"], shown: [], actions: [], handoff: null, at: "x" });
    expect(c.facts).toMatchObject({ size: "40x23" });
    expect((c.facts as any).color).toBeUndefined();
    expect(c.stage).toBeNull();
  });
  it("the prefix is byte-stable for the same input", () => {
    const p = { agent: { name: "Noa", role: "sales" }, company: { organizationName: "X" } as any, locale: "he" as const, skills: [], channel: "WHATSAPP", cardsChannel: false };
    expect(buildV3Prefix(p as any)).toBe(buildV3Prefix(p as any));
    expect(buildV3Prefix(p as any)).toMatch(/reply engine v3/);
  });
});

describe("★ product cards (2026-11-24, prod Smoovee web chat: a bare link and no card; v2 sends the card)", () => {
  const ASK = "היי מה מתאים לי לתמי 4?";
  const REPLY = "היי! לתמי 4 מתאים סמובי אלכסה, במידות 35×28 ס״מ. יש במלאי: https://smoovee-ltd.com/he/product/alexa/";
  const ALEXA = { id: 812, name: "סמובי אלכסה", price: "227", stock_status: "instock", permalink: "https://smoovee-ltd.com/he/product/alexa/", slug: "alexa", description: "35×28 ס״מ" };
  const HOSTS = new Set(["smoovee-ltd.com"]);
  const KCLAIMS = [{ kind: "size", value: "35×28", sourceId: "K1" }, { kind: "stock", value: "במלאי", sourceId: "K1" }];
  function cardTurn(ok = true) {
    const staged: any[] = [];
    const sendShopifyProducts = vi.fn(async ({ products }: any) => {
      if (!ok) return { ok: false, reason: "no_matching_products" };
      staged.push({ messageType: products.length > 1 ? "woo_product_carousel" : "woo_product", body: "סמובי אלכסה", metadata: { source: "ai_bot", commerce: { kind: "woo_commerce", products } } });
      return { ok: true };
    });
    return { staged, sendShopifyProducts };
  }
  const webchat = (adapterProducts: any[], turn: any, responses: any[]) => {
    H.conv = { channel: "WEBCHAT" };
    const d = deps(responses, { productTurn: vi.fn(async () => turn), storeHosts: vi.fn(async () => HOSTS) });
    d.adapter = vi.fn(async (o: any) => (/list_products/.test(o.toolFunctionName) ? { ok: true, result: adapterProducts } : { ok: true, result: [] }));
    // The catalogue text the prod answer came from.
    // The catalogue text with the product's own link, as the store's knowledge carries it (a link is never composed).
    d.knowledge = vi.fn(async () => "### Source 1: קטלוג\nתמי 4: סמובי אלכסה. מידות 35×28 ס״מ. במלאי. https://smoovee-ltd.com/he/product/alexa/");
    return d;
  };

  it("the prod turn: the product the reply names and links gets ONE card, in v2's shape; the text is as the model wrote it", async () => {
    const t = cardTurn();
    const d = webchat([ALEXA], t, [respond({ reply: REPLY, claims: [{ kind: "size", value: "35×28", sourceId: "P1" }, { kind: "stock", value: "instock", sourceId: "P1" }] })]);
    const r = await runV3Turn(say(ASK), d);
    expect(t.sendShopifyProducts).toHaveBeenCalledTimes(1);
    expect((t.sendShopifyProducts.mock.calls[0] as any)[0].products).toEqual([{ productId: "812" }]);
    expect(r.structuredMessages).toHaveLength(1);
    expect(r.structuredMessages[0]).toMatchObject({ messageType: "woo_product", metadata: { source: "ai_bot", commerce: { kind: "woo_commerce" } } });
    expect(r.result.structuredMessages).toEqual(r.structuredMessages);
    expect(r.reply).toBe(REPLY);
    expect((r.trace as any).productCards).toMatchObject({ staged: 1, why: null, titles: ["סמובי אלכסה"] });
    expect((r.trace as any).cards).toBeUndefined();
  });
  it("the product was not prefetched (the answer came from the catalogue text): the card from the link's slug", async () => {
    const t = cardTurn();
    // No stock from the catalogue's text (2026-11-29: stock is the store's own read of the turn): the size only.
    const NO_STOCK = REPLY.replace("יש במלאי: ", "");
    const r = await runV3Turn(say(ASK), webchat([], t, [respond({ reply: NO_STOCK, claims: [KCLAIMS[0]] })]));
    expect((t.sendShopifyProducts.mock.calls[0] as any)[0].products).toEqual([{ handle: "alexa" }]);
    expect(r.structuredMessages).toHaveLength(1);
  });
  it("a hand-over, a channel with no cards (WhatsApp), a store that refuses: no card, the reply as it is", async () => {
    const t1 = cardTurn();
    // A hand-over that keeps the answer beside the line: the product is named, still no card.
    const h = await runV3Turn(say("מה מתאים לי לתמי 4 ומה המשקל?"), webchat([ALEXA], t1, [respond({ reply: "לתמי 4 מתאים סמובי אלכסה https://smoovee-ltd.com/he/product/alexa/ . המשקל לא מצוין.", handoff: "the weight is not stated" })]));
    expect(h.handoff).not.toBeNull();
    expect(h.reply).toContain("סמובי אלכסה");
    expect(t1.sendShopifyProducts).not.toHaveBeenCalled();
    expect(h.structuredMessages).toEqual([]);
    const wa = await runV3Turn(say(ASK), webchat([ALEXA], null, [respond({ reply: REPLY, claims: KCLAIMS })]));
    expect(wa.structuredMessages).toEqual([]);
    expect((wa.trace as any).productCards.why).toBe("no_card_channel");
    const bad = await runV3Turn(say(ASK), webchat([ALEXA], cardTurn(false), [respond({ reply: REPLY, claims: KCLAIMS })]));
    expect(bad.structuredMessages).toEqual([]);
    expect(bad.reply).toBe(REPLY);
    expect(bad.result.structuredMessages).toBeUndefined();
  });
  it("which products: named, cited or linked on the store; each once; never another site's page; capped like v2", () => {
    const shown = [{ ref: "812", title: "סמובי אלכסה", url: ALEXA.permalink }, { ref: "9", title: "משטח הזזה", url: null }];
    expect(cardRefs({ reply: REPLY, shown, claims: [], sources: new Map(), hosts: HOSTS })).toEqual([{ productId: "812" }]);
    expect(cardRefs({ reply: "ראי כאן https://other-shop.co.il/product/alexa/", shown: [], claims: [], sources: new Map(), hosts: HOSTS })).toEqual([]);
    expect(cardRefs({ reply: "שלום, איך אפשר לעזור?", shown, claims: [], sources: new Map(), hosts: HOSTS })).toEqual([]);
    const cited = new Map([["P2", { id: "P2", kind: "product" as const, text: JSON.stringify({ id: 9, name: "משטח הזזה" }) }]]);
    expect(cardRefs({ reply: "המחיר 149 ₪.", shown: [], claims: [{ kind: "price", value: "149", sourceId: "P2" }], sources: cited, hosts: HOSTS })).toEqual([{ productId: "9" }]);
    expect(cardRefs({ reply: "המחיר 149 ₪.", shown: [], claims: [{ kind: "action", value: "149", sourceId: "P2" }], sources: cited, hosts: HOSTS })).toEqual([]);
    const many = Array.from({ length: 9 }, (_, i) => ({ ref: String(i + 1), title: `דגם מספר ${i + 1}x` }));
    expect(cardRefs({ reply: many.map((m) => m.title).join(", "), shown: many, claims: [], sources: new Map(), hosts: HOSTS })).toHaveLength(V3_CARD_CAP);
    expect(V3_CARD_CAP).toBe(6);
    expect(productSlug("https://alea.co.il/products/silk-scarf?variant=1", new Set(["alea.co.il"]))).toBe("silk-scarf");
    expect(productSlug("https://www.smoovee-ltd.com/he/product/%D7%90%D7%9C%D7%9B%D7%A1%D7%94/", HOSTS)).toBe("אלכסה");
    expect(productSlug("https://smoovee-ltd.com/he/shop/", HOSTS)).toBeNull();
  });
  it("★ the model is told the channel shows cards only where cards are staged (v2's rule: name it, no link in the text)", async () => {
    const d = webchat([ALEXA], cardTurn(), [respond({ reply: REPLY, claims: KCLAIMS })]);
    await runV3Turn(say(ASK), d);
    const prefix = String((d.generate.mock.calls[0] as any)[0].messages[0].content);
    expect(prefix).toContain("Channel: WEBCHAT (shows product cards).");
    expect(prefix).toContain("do not write its link or list prices in the text");
    const wa = webchat([ALEXA], null, [respond({ reply: REPLY, claims: KCLAIMS })]);
    await runV3Turn(say(ASK), wa);
    expect(String((wa.generate.mock.calls[0] as any)[0].messages[0].content)).toContain("(text only, no cards).");
  });
  it("a slow store: no card, past the wait", async () => {
    const slow = { staged: [], sendShopifyProducts: () => new Promise<any>(() => {}) };
    expect(await stageV3Cards(slow as any, [{ productId: "812" }], 20)).toEqual({ cards: [], why: "late" });
  });
});

describe("★ a product named with no link gets its card (2026-11-24, prod Smoovee widget 19:34Z: no_product)", () => {
  // The store's names as Smoovee's catalogue writes them: brand, model, "משטח הזזה", size.
  const CAT = [
    ["801", "סמובי אלכסה - משטח הזזה 35*28 ס\"מ"], ["802", "סמובי אדם - משטח הזזה 50*30 ס\"מ"], ["803", "סמובי אריאל - משטח הזזה 45*30 ס\"מ"],
    ["804", "סמובי אליס - משטח הזזה 31*41 ס\"מ"], ["805", "סמובי אסף - משטח הזזה 46*33 ס\"מ"], ["806", "סמובי נועה - משטח הזזה 40*30 ס\"מ"],
    ["807", "סמובי בר פרו - משטח הזזה 60*40 ס\"מ"], ["808", "סמובי טל פרו - משטח הזזה 55*35 ס\"מ"],
  ].map(([ref, title]) => ({ ref, title, url: null, handle: null }));
  const PROD_REPLY = "לתמי 4 מתאים משטח אלכסה, במידות 35×28 ס״מ. הוא מתאים גם לדגמי תמי 4 השונים.";
  const none = { claims: [] as any[], sources: new Map(), hosts: new Set<string>() };

  it("the prod reply: the Alexa card from the catalogue, by its distinctive word", () => {
    expect(pickCards({ reply: PROD_REPLY, shown: [], catalogue: CAT, ...none })).toEqual({ refs: [{ productId: "801" }], pool: 8, named: [CAT[0].title] });
  });
  it("the same, when only the search hits hold it (no catalogue)", () => {
    expect(cardRefs({ reply: PROD_REPLY, shown: [CAT[0], CAT[5]], ...none })).toEqual([{ productId: "801" }]);
  });
  it("two named: two cards, in the reply's order", () => {
    expect(cardRefs({ reply: "יש את סמובי אדם או סמובי אריאל, שניהם מתאימים לבר מים.", shown: [], catalogue: CAT, ...none })).toEqual([{ productId: "802" }, { productId: "803" }]);
  });
  it("a generic word, the brand, a size or a word two names share never makes a card", () => {
    for (const reply of ["יש לנו משטח הזזה מעולה.", "סמובי מתאים לכל מכשיר.", "במידות 35×28 ס״מ.", "דגם פרו מתאים לך.", "אין משטח מתאים בדיוק."]) {
      expect([reply, cardRefs({ reply, shown: [], catalogue: CAT, ...none })]).toEqual([reply, []]);
    }
    // A word inside another word is not the name ("אליסון" is not "אליס").
    expect(namedByWord("המשטח של אליסון", CAT)).toEqual([]);
    // With a prefix letter it is ("ולאלכסה" no; "ואלכסה" yes).
    // Model words said bare name their main items (not ordinary words); with the brand too, prefix letter and all.
    expect(namedByWord("יש אסף ואלכסה", CAT).map((x) => x.p.ref).sort()).toEqual(["801", "805"]);
    expect(cardRefs({ reply: "יש סמובי אסף וסמובי אלכסה", shown: [], catalogue: CAT, ...none })).toEqual([{ productId: "805" }, { productId: "801" }]);
  });
  it("★ on the turn: the catalogue the process holds names it, and the trace says what it chose from", async () => {
    const staged: any[] = [];
    const turn = { provider: "woocommerce", storeUrl: "https://smoovee-ltd.com", staged, sendShopifyProducts: vi.fn(async ({ products }: any) => { staged.push({ messageType: "woo_product", body: "סמובי אלכסה", metadata: { commerce: { products } } }); return { ok: true }; }) };
    H.conv = { channel: "WEBCHAT" };
    const d = deps([respond({ reply: PROD_REPLY, claims: [{ kind: "size", value: "35×28", sourceId: "K1" }] })], { productTurn: vi.fn(async () => turn), storeHosts: vi.fn(async () => new Set(["smoovee-ltd.com"])), catalogue: vi.fn(() => CAT) });
    d.adapter = vi.fn(async () => ({ ok: true, result: [] }));
    d.knowledge = vi.fn(async () => "### Source 1: קטלוג\nתמי 4: סמובי אלכסה. מידות 35×28 ס״מ.");
    const r = await runV3Turn(say("היי מה מתאים לי לתמי 4?"), d);
    expect((turn.sendShopifyProducts.mock.calls[0] as any)[0].products).toEqual([{ productId: "801" }]);
    expect(r.structuredMessages).toHaveLength(1);
    expect((r.trace as any).productCards).toMatchObject({ staged: 1, why: null, pool: 8, catalogue: 8, named: [CAT[0].title] });
  });
  it("the held catalogue: no store read, the asked language first, null when not held", () => {
    const base = "https://held-cat.example.com/wp-json/wc/v3";
    expect(heldCatalogue("https://held-cat.example.com", "he")).toBeNull();
    primeCatalogCache(base, "", [{ id: 1, name: "Default list", permalink: "https://held-cat.example.com/p/1", slug: "one" }]);
    expect(heldCatalogue("https://held-cat.example.com/", "he")).toEqual([{ id: "1", name: "Default list", permalink: "https://held-cat.example.com/p/1", slug: "one" }]);
    primeCatalogCache(base, "he", [{ id: 2, name: "סמובי אלכסה" }, { id: null, name: "x" }]);
    expect(heldCatalogue("https://held-cat.example.com", "he")).toEqual([{ id: "2", name: "סמובי אלכסה", permalink: null, slug: null }]);
  });
});

describe("★ a check left undone is a real hand-over (2026-11-24, prod Smoovee WhatsApp cmwv38nq: a dead end after the measurements)", () => {
  const KB = "### Source 1: התאמת משטח\nשואלים את רוחב ועומק בסיס המכשיר ומחפשים בחנות עם המידות. החנות בוחרת את המשטח המתאים. לא מחשבים מידות לבד.";
  const thread = () => {
    const t = (m: number) => new Date(Date.parse("2026-11-24T19:29:00Z") + m * 1000);
    H.history = [
      { direction: "INBOUND", body: "היי, יש משטח בגודל 40*40?", createdAt: t(0) },
      { direction: "OUTBOUND", body: "אין 40×40 בדיוק. יש אליס 31×41: https://smoovee-ltd.com/he/product/alice/", createdAt: t(10) },
      { direction: "INBOUND", body: "אני חייב מינימום 40*40, אין משהו גדול יותר?", createdAt: t(30) },
      { direction: "OUTBOUND", body: "יש אסף 46×33 אבל לא מגיע ל-40×40. אפשר לשלוח רוחב ועומק בסיס המכשיר...", createdAt: t(40) },
      { direction: "INBOUND", body: "38*38", createdAt: t(60) },
    ];
    return { ...IN, incomingMessage: "38*38" };
  };
  it("the prod turn: the undone check goes, the rest stays beside the approved line, and the hand-over is set", async () => {
    const d = deps([respond({ reply: "תודה, קיבלתי את המידות. צריך לבדוק בחנות איזה משטח מתאים." })]);
    d.knowledge = vi.fn(async () => KB);
    const r = await runV3Turn(thread(), d);
    expect(r.handoff).not.toBeNull();
    expect(r.result.escalation).not.toBeNull();
    expect(r.reply).toBe(`תודה, קיבלתי את המידות. ${HAND}`);
    expect(r.sideEffect).toBe(true);
    expect((r.trace as any).deferralHandoff).toBe(1);
    expect(r.trace.outcome).toBe("handoff");
  });
  it("the undone check alone: the approved line alone", async () => {
    const d = deps([respond({ reply: "צריך לבדוק בחנות איזה משטח מתאים." })]);
    d.knowledge = vi.fn(async () => KB);
    const r = await runV3Turn(thread(), d);
    expect(r.reply).toBe(HAND);
    expect(r.handoff).not.toBeNull();
  });
  it("a question that asks for the measurements BEFORE they were given (turn 2): no hand-over", async () => {
    const d = deps([respond({ reply: "כדי למצוא משטח מתאים, אפשר לשלוח רוחב ועומק של בסיס המכשיר?" })]);
    d.knowledge = vi.fn(async () => KB);
    H.history = [
      { direction: "INBOUND", body: "היי, יש משטח בגודל 40*40?", createdAt: new Date("2026-11-24T19:29:00Z") },
      { direction: "OUTBOUND", body: "אין 40×40 בדיוק. יש אליס 31×41: https://smoovee-ltd.com/he/product/alice/", createdAt: new Date("2026-11-24T19:29:10Z") },
      { direction: "INBOUND", body: "אני חייב מינימום 40*40, אין משהו גדול יותר?", createdAt: new Date("2026-11-24T19:29:30Z") },
    ];
    const r = await runV3Turn({ ...IN, incomingMessage: "אני חייב מינימום 40*40, אין משהו גדול יותר?" }, d);
    expect(r.handoff).toBeNull();
    expect((r.trace as any).deferralHandoff).toBeUndefined();
  });
  it("the detector, on real phrasing", () => {
    for (const x of ["צריך לבדוק בחנות איזה משטח מתאים.", "נצטרך לברר איזה דגם מתאים לך", "אבדוק איזה משטח מתאים", "צריך לבדוק אם יש במלאי", "צריכה לוודא מול המחסן", "We will check which one fits."]) expect([x, defersCheck(x)]).toEqual([x, true]);
    for (const x of ["כדי לבחור צריך לבדוק את רוחב ועומק הבסיס של המכשיר.", "כדאי לבדוק שהמשטח יציב", "יש אסף 46×33 אבל לא מגיע ל-40×40.", "אפשר לשלוח רוחב ועומק בסיס המכשיר?", "תודה, קיבלתי את המידות.", "בדקתי במלאי: יש."]) expect([x, defersCheck(x)]).toEqual([x, false]);
  });
});

describe("★ the prompt stage loads beside the prefetch (2026-11-24, prod: 2.0 s of skills then surface after a 1.2 s prefetch)", () => {
  it("the tool surface and the playbooks are loaded while the knowledge search still runs, and each has its own time", async () => {
    const order: string[] = [];
    const surf = vi.spyOn(surfaceModule, "buildSurface").mockImplementation(async () => { order.push("surface"); return { tools: [], names: [], dropped: { policy: [], cap: [] } } as any; });
    const sk = vi.spyOn(skillsModule, "loadEngineSkills").mockImplementation(async () => { order.push("skills"); return [] as any; });
    try {
      const d = deps([respond({ reply: "החלפה תוך 14 יום.", claims: [{ kind: "fact", value: "החלפה תוך 14 יום", sourceId: "K1" }] })]);
      d.knowledge = vi.fn(async () => { await new Promise((r) => setTimeout(r, 40)); order.push("knowledge"); return "### Source 1: מדיניות\nהחלפה תוך 14 יום."; });
      const r = await runV3Turn(say("מה מדיניות ההחלפות?"), d);
      expect(order.indexOf("surface")).toBeGreaterThanOrEqual(0);
      expect(order.indexOf("surface")).toBeLessThan(order.indexOf("knowledge"));
      expect(order.indexOf("skills")).toBeLessThan(order.indexOf("knowledge"));
      expect(r.trace.stageMs).toHaveProperty("surface_ms");
      expect(r.trace.stageMs).toHaveProperty("skills_ms");
    } finally {
      surf.mockRestore();
      sk.mockRestore();
    }
  });
  it("small talk builds no tool surface", async () => {
    const surf = vi.spyOn(surfaceModule, "buildSurface");
    try {
      await runV3Turn(say("היי"), deps([respond({ reply: "היי, איך אפשר לעזור?" })]));
      expect(surf).not.toHaveBeenCalled();
    } finally { surf.mockRestore(); }
  });
});

describe("★ the replay of 23c1e3e7 (2026-11-24): a short follow-up is read, and the store's own choice is a hand-over", () => {
  const KB = "### Source 1: התאמת משטח\nשואלים את רוחב ועומק בסיס המכשיר ומחפשים בחנות עם המידות. החנות בוחרת את המשטח המתאים. לא מחשבים מידות לבד. מדריך המדידה: https://smoovee-ltd.com/he/guide/\n### Source 2: קטלוג\nתמי 4 באבלס: סמובי אלכסה.";
  const withHistory = (rows: Array<[string, string]>, incoming: string) => {
    const t0 = Date.parse("2026-11-24T19:00:00Z");
    H.history = rows.map(([dir, body], k) => ({ direction: dir, body, createdAt: new Date(t0 + k * 10_000) }));
    H.history.push({ direction: "INBOUND", body: incoming, createdAt: new Date(t0 + rows.length * 10_000) });
    return { ...IN, incomingMessage: incoming };
  };
  it("★ \"תמי 4\" alone after the bot asked: the knowledge and the store are read for it", async () => {
    const d = deps([respond({ reply: "לתמי 4 מתאימה סמובי אלכסה.", claims: [{ kind: "fact", value: "תמי 4 באבלס: סמובי אלכסה", sourceId: "K2" }] })]);
    d.knowledge = vi.fn(async () => KB);
    const r = await runV3Turn(withHistory([["INBOUND", "היי, איזה משטח מתאים לי?"], ["OUTBOUND", "לאיזה מכשיר?"]], "תמי 4"), d);
    expect(r.trace.cues).toMatchObject({ knowledge: true, products: true });
    // A named model cues both reads itself since 2026-12-09 (model-terms.ts); before, the short follow-up did.
    expect((r.trace.cues.why ?? []).some((w: string) => /short_follow_up|model/.test(w)), JSON.stringify(r.trace.cues)).toBe(true);
    expect(d.knowledge).toHaveBeenCalled();
    expect(String((d.knowledge.mock.calls[0] as any)[1])).toContain("תמי 4");
  });
  it("small talk and a yes still are not read as a product question", async () => {
    const d = deps([respond({ reply: "בשמחה!" })]);
    const r = await runV3Turn(withHistory([["OUTBOUND", "אפשר לעזור במשהו נוסף?"]], "תודה רבה"), d);
    expect(r.trace.cues.why ?? []).not.toContain("short_follow_up");
  });
  it("★ after \"38*38\" (the bot asked for the measurements; the texts say the store picks): a real hand-over, the line alone", async () => {
    const d = deps([respond({ reply: "אין משטח מתאים בדיוק ל-38×38. מדריך המדידה: https://smoovee-ltd.com/he/guide/" })]);
    d.knowledge = vi.fn(async () => KB);
    const r = await runV3Turn(withHistory([["INBOUND", "אני חייב מינימום 40*40, אין משהו גדול יותר?"], ["OUTBOUND", "יש אסף 46×33 אבל לא מגיע ל-40×40. אפשר לשלוח רוחב ועומק בסיס המכשיר..."]], "38*38"), d);
    expect(r.handoff).not.toBeNull();
    expect(r.reply).toBe(HAND);
    expect((r.trace as any).storeDecidesHandoff).toBe(true);
  });
  it("no hand-over: the first ask with a size (nothing asked yet), texts that do not say the store picks, a reply that asks", async () => {
    const first = deps([respond({ reply: "אין 40×40 בדיוק. יש אליס 31×41." })]);
    first.knowledge = vi.fn(async () => KB);
    expect((await runV3Turn(withHistory([], "היי, יש משטח בגודל 40*40?"), first)).handoff).toBeNull();
    const plain = deps([respond({ reply: "אין משטח מתאים בדיוק ל-38×38." })]);
    plain.knowledge = vi.fn(async () => "### Source 1: משלוחים\nמשלוח תוך 3 ימי עסקים.");
    expect((await runV3Turn(withHistory([["OUTBOUND", "מה המידות של הבסיס?"]], "38*38"), plain)).handoff).toBeNull();
    const asks = deps([respond({ reply: "קיבלתי. ומה הגובה של המכשיר?" })]);
    asks.knowledge = vi.fn(async () => KB);
    expect((await runV3Turn(withHistory([["OUTBOUND", "מה המידות של הבסיס?"]], "38*38"), asks)).handoff).toBeNull();
  });
  it("the store-decides words, on real texts", () => {
    for (const x of ["החנות בוחרת את המשטח המתאים.", "לא מחשבים מידות לבד.", "הצוות יבחר עבורך את הדגם", "The store picks the right one."]) expect([x, STORE_DECIDES.test(x)]).toEqual([x, true]);
    for (const x of ["שואלים את רוחב ועומק בסיס המכשיר ומחפשים בחנות עם המידות.", "אפשר לבחור צבע בחנות.", "משלוח תוך 3 ימי עסקים."]) expect([x, STORE_DECIDES.test(x)]).toEqual([x, false]);
  });
});

describe("★ a customer's text never ends in silence (2026-11-24, prod Smoovee ...e39853 turn eea915d9)", () => {
  it("the prod turn: \"תמי 4\", the model answered with an empty reply and no hand-over: the approved line, a real hand-over", async () => {
    H.history = [
      { direction: "INBOUND", body: "היי מה מתאים לי לתמי 4?", createdAt: new Date("2026-11-24T18:01:00Z") },
      { direction: "OUTBOUND", body: "לתמי 4 מתאים סמובי אלכסה.", createdAt: new Date("2026-11-24T18:01:17Z") },
      { direction: "INBOUND", body: "תמי 4", createdAt: new Date("2026-11-24T18:01:31Z") },
    ];
    const r = await runV3Turn({ ...IN, incomingMessage: "תמי 4" }, deps([respond({ reply: "", claims: [], card: { intent: "fit", stage: "advice" } })]));
    expect(r.reply).toBe(HAND);
    expect(r.handoff).not.toBeNull();
    expect(r.result.escalation).not.toBeNull();
    expect(r.trace.outcome).toBe("handoff");
    expect((r.trace as any).emptyReplyHandoff).toBe(true);
  });
  it("small talk on the micro route may still go without words (unchanged)", async () => {
    const r = await runV3Turn(say("תודה"), deps([respond({ reply: "" })]));
    expect(r.trace.router).toBe("micro");
    expect((r.trace as any).emptyReplyHandoff).toBeUndefined();
  });
});

describe("★ the replay of b5c26559 (2026-11-24): the re-ask of what she gave, and a card the search did not return", () => {
  const KB = "### Source 1: התאמת משטח\nשואלים את רוחב ועומק בסיס המכשיר ומחפשים בחנות עם המידות. החנות בוחרת את המשטח המתאים. לא מחשבים מידות לבד.\n### Source 2: קטלוג\nאליס 31×41 ס״מ. אסף 46×33 ס״מ.";
  const thread = () => {
    const t0 = Date.parse("2026-11-24T19:29:00Z");
    H.history = [
      ["INBOUND", "היי, יש משטח בגודל 40*40?"], ["OUTBOUND", "אין 40×40 בדיוק. יש אליס 31×41: https://smoovee-ltd.com/he/product/alice/"],
      ["INBOUND", "אני חייב מינימום 40*40, אין משהו גדול יותר?"], ["OUTBOUND", "יש אסף 46×33 אבל לא מגיע ל-40×40. אפשר לשלוח רוחב ועומק בסיס המכשיר..."],
      ["INBOUND", "38*38"],
    ].map(([direction, body], k) => ({ direction, body, createdAt: new Date(t0 + k * 10_000) }));
    return { ...IN, incomingMessage: "38*38" };
  };
  it("★ the exact 3-turn conversation: the reply asks again for the base's width and depth: a real hand-over, the line alone", async () => {
    const d = deps([respond({ reply: "המשטח הכי קרוב הוא אליס, 31×41 ס״מ, אבל הוא לא מגיע ל־38×38. מה רוחב ועומק בסיס המכשיר?", claims: [{ kind: "size", value: "31×41", sourceId: "K2" }] })]);
    d.knowledge = vi.fn(async () => KB);
    const r = await runV3Turn(thread(), d);
    expect(r.handoff).not.toBeNull();
    expect(r.reply).toBe(HAND);
    expect((r.trace as any).reaskedGiven).toBe(true);
  });
  it("★ the echo-confirm of what she gave (replay of 3ad80a1d: \"הבסיס הוא 38×38 ס״מ?\" after \"38*38\") is the same re-ask", async () => {
    // As on prod: the catalogue text holds a 38 (Ariel 34×38), so the size claim checks out and only the echo is left.
    const d = deps([respond({ reply: "הבסיס הוא 38×38 ס״מ?", claims: [{ kind: "size", value: "38", sourceId: "K3" }] })]);
    d.knowledge = vi.fn(async () => `${KB}\n### Source 3: קטלוג\nסמובי אריאל 34×38 ס״מ.`);
    const r = await runV3Turn(thread(), d);
    expect(r.handoff).not.toBeNull();
    expect(r.reply).toBe(HAND);
    expect((r.trace as any).reaskedGiven).toBe(true);
  });
  it("a question about other numbers than she gave is no echo", async () => {
    const d = deps([respond({ reply: "ומה הגובה, 20 על 30 בערך?" })]);
    d.knowledge = vi.fn(async () => "### Source 1: משלוחים\nמשלוח תוך 3 ימי עסקים.");
    const r = await runV3Turn(thread(), d);
    expect((r.trace as any).reaskedGiven).toBeUndefined();
  });
  it("the re-ask alone is the defect, even where the texts do not say the store picks", async () => {
    const d = deps([respond({ reply: "תודה. מה המידות של הבסיס?" })]);
    d.knowledge = vi.fn(async () => "### Source 1: משלוחים\nמשלוח תוך 3 ימי עסקים.");
    const r = await runV3Turn(thread(), d);
    expect(r.reply).toBe(HAND);
    expect((r.trace as any).reaskedGiven).toBe(true);
  });
  const CAT = [["801", "סמובי אלכסה - משטח הזזה 35*28 ס\"מ"], ["802", "סמובי אדם - משטח הזזה 50*30 ס\"מ"], ["803", "סמובי אריאל - משטח הזזה 45*30 ס\"מ"], ["804", "סמובי אליס - משטח הזזה 31*41 ס\"מ"]]
    .map(([ref, title]) => ({ ref, title, url: null, handle: null }));
  const widget = (readCatalogue: any) => {
    const staged: any[] = [];
    const turn = { provider: "woocommerce", storeUrl: "https://smoovee-ltd.com", staged, sendShopifyProducts: vi.fn(async ({ products }: any) => { staged.push({ messageType: "woo_product", body: "סמובי אלכסה", metadata: { commerce: { products } } }); return { ok: true }; }) };
    H.conv = { channel: "WEBCHAT" };
    const d = deps([respond({ reply: "לתמי 4 מתאים סמובי אלכסה, במידות 35×28 ס״מ.", claims: [{ kind: "size", value: "35×28", sourceId: "K1" }] })], { productTurn: vi.fn(async () => turn), storeHosts: vi.fn(async () => new Set(["smoovee-ltd.com"])), catalogue: vi.fn(() => null), readCatalogue });
    d.adapter = vi.fn(async () => ({ ok: true, result: [] }));
    d.knowledge = vi.fn(async () => "### Source 1: קטלוג\nתמי 4: סמובי אלכסה. מידות 35×28 ס״מ.");
    return { d, turn };
  };
  it("★ WhatsApp sends at most 2 cards (Omer 12-15): three named, two carded, the third's own link in the text", async () => {
    const CATU = CAT.map((p) => ({ ...p, url: `https://smoovee-ltd.com/product/${p.ref}/` }));
    const staged: any[] = [];
    const turn = { provider: "woocommerce", storeUrl: "https://smoovee-ltd.com", carouselSize: 2, staged, sendShopifyProducts: vi.fn(async ({ products }: any) => { staged.push({ messageType: "woo_product", body: "x", metadata: { commerce: { products } } }); return { ok: true }; }) };
    H.conv = { channel: "WHATSAPP" };
    const said = "יש שלוש אפשרויות: סמובי אלכסה - משטח הזזה 35*28 ס\"מ, סמובי אדם - משטח הזזה 50*30 ס\"מ וסמובי אריאל - משטח הזזה 45*30 ס\"מ.";
    const d = deps([respond({ reply: said, claims: [] })], { productTurn: vi.fn(async () => turn), storeHosts: vi.fn(async () => new Set(["smoovee-ltd.com"])), catalogue: vi.fn(() => CATU) });
    d.adapter = vi.fn(async () => ({ ok: true, result: [] }));
    d.knowledge = vi.fn(async () => "### Source 1: קטלוג\n" + CAT.map((p) => p.title).join("\n"));
    const r = await runV3Turn(say("איזה משטחים יש לכם?"), d);
    expect((turn.sendShopifyProducts.mock.calls[0] as any)[0].products).toHaveLength(2);
    expect((r.trace as any).cardsOverLimit).toMatchObject({ cap: 2 });
    expect(r.reply).toContain("https://smoovee-ltd.com/product/803/");
    expect(r.reply).not.toContain("https://smoovee-ltd.com/product/801/");
  });
  it("★ the search did not return it and the process holds no catalogue: one bounded read, and the card", async () => {
    const readCatalogue = vi.fn(async () => CAT);
    const { d, turn } = widget(readCatalogue);
    const r = await runV3Turn(say("היי מה מתאים לי לתמי 4?"), d);
    expect(readCatalogue).toHaveBeenCalledTimes(1);
    expect((turn.sendShopifyProducts.mock.calls[0] as any)[0].products).toEqual([{ productId: "801" }]);
    expect((r.trace as any).productCards).toMatchObject({ staged: 1, catalogueRead: true, catalogue: 4, ids: ["801"] });
  });
  it("a store that does not answer the read: no card past its wait, the reply as it is", async () => {
    const { d } = widget(vi.fn(() => new Promise(() => {})));
    const t0 = Date.now();
    const r = await runV3Turn(say("היי מה מתאים לי לתמי 4?"), d);
    expect(Date.now() - t0).toBeLessThan(4000);
    expect(r.structuredMessages).toEqual([]);
    expect(r.reply).toContain("סמובי אלכסה");
  });
});

describe("★ the replay of 0c800804 (2026-11-24): never a wrong card", () => {
  const P = (ref: string, title: string) => ({ ref, title, url: null, handle: null });
  const POOL = [
    P("1433", "סמובי אלכסה - משטח הזזה 35*28 ס\"מ"), P("1878", "אלכסה מציאון - משטח הזזה לבר מים 35*28 ס\"מ"),
    P("1501", "סמובי אדם - משטח הזזה לבר מים 50*30 ס\"מ"), P("1502", "סמובי אריאל - משטח הזזה לבר מים 45*30 ס\"מ"),
    P("3614", "גלגלים"), P("1504", "סמובי אליס - משטח הזזה 31*41 ס\"מ"), P("1505", "סמובי אסף - משטח הזזה 46*33 ס\"מ"),
  ];
  const none = { claims: [] as any[], sources: new Map(), hosts: new Set<string>() };
  const ids = (reply: string) => cardRefs({ reply, shown: [], catalogue: POOL, ...none }).map((r) => r.productId);
  it("★ \"סמובי אלכסה\" names Alexa, though \"אלכסה\" is in the outlet item's name too", () => {
    expect(ids("לתמי 4 מתאים סמובי אלכסה, במידות 35×28 ס״מ.")).toEqual(["1433"]);
    expect(ids("לתמי 4 מתאים משטח אלכסה, במידות 35×28 ס״מ.")).toEqual(["1433"]);
  });
  it("★ the water-bar reply: אדם and אריאל only; the item it sets aside and the wheels are no cards", () => {
    expect(ids("לבר מים מתאימים סמובי אדם או סמובי אריאל, בניגוד לאלכסה שמתאים לבסיס קטן. הגלגלים שלהם מסתובבים בקלות.")).toEqual(["1501", "1502"]);
  });
  it("★ a common word never names a product: \"הגלגלים מסתובבים\", \"עם גלגלים\"", () => {
    expect(ids("הגלגלים מסתובבים בקלות על כל משטח.")).toEqual([]);
    expect(ids("המשטח מגיע עם גלגלים.")).toEqual([]);
    // Even right after a product noun: a one-word name is never named by its word alone.
    expect(ids("זה משטח גלגלים יציב.")).toEqual([]);
  });
  it("a product the reply sets aside is never a card", () => {
    expect(ids("סמובי אליס לא מגיע ל-38×38.")).toEqual([]);
    expect(ids("במקום סמובי אסף, כדאי סמובי אדם.")).toEqual(["1501"]);
  });
  it("the outlet item when the reply names it", () => {
    expect(ids("יש גם את אלכסה מציאון במחיר מוזל.")).toEqual(["1878"]);
  });
});

describe("★ Smoovee's real catalogue (33 titles held on prod, 2026-11-24): each model's main item, its וודי twin, its מציאון outlet", () => {
  const REAL = [
    ["99220", "סמובי אסף מציאון - משטח הזזה 46*33 ס\"מ"],
    ["59987", "סמובי וודי כריסטינה - משטח הזזה 23*40 ס\"מ"],
    ["59961", "סמובי וודי ניקול - משטח הזזה 14*40.5 ס\"מ"],
    ["59951", "סמובי וודי אלכסה - משטח הזזה 35*28 ס\"מ"],
    ["59927", "סמובי וודי סנדרה - משטח הזזה בקוטר 21 ס\"מ"],
    ["59919", "סמובי וודי איב - משטח הזזה 14*32.5 ס\"מ"],
    ["59880", "סמובי וודי אדם - משטח הזזה 28*35 ס\"מ"],
    ["59846", "סמובי וודי אסף - משטח הזזה 46*33 ס\"מ"],
    ["59820", "סמובי וודי אליס - משטח הזזה 31*41 ס\"מ"],
    ["58377", "סמובי וודי מוניקה – משטח הזזה 20*25 ס\"מ"],
    ["58347", "סמובי וודי גפן - משטח הזזה 20*30 ס\"מ"],
    ["53932", "סמובי וודי אריאל - משטח הזזה 34*38 ס\"מ"],
    ["36399", "גיפט קארד"],
    ["16385", "סמובי אדם מציאון - משטח הזזה 28*35 ס\"מ"],
    ["32551", "סמובי אריאל - משטח הזזה 34*38 ס\"מ"],
    ["4831", "סמובי גפן - משטח הזזה 20*30 ס\"מ"],
    ["4068", "סמובי מוניקה – משטח הזזה 20*25 ס\"מ"],
    ["4057", "סמובי אליס - משטח הזזה 31*41 ס\"מ"],
    ["3630", "מעצור"],
    ["3614", "גלגלים"],
    ["2196", "סמובי אסף - משטח הזזה 46*33 ס\"מ"],
    ["2183", "סמובי אדם - משטח הזזה 28*35 ס\"מ"],
    ["1868", "קריסטינה מציאון - משטח הזזה למכונות קפה גדולות, מיקסר ועוד 23.0 על 40.0 ס\"מ"],
    ["611", "סמובי מלאני - משטח הזזה 16.4*23 ס\"מ"],
    ["614", "סמובי כריסטינה - משטח הזזה 23*40 ס\"מ"],
    ["620", "סמובי איב - משטח הזזה 14*32.5 ס\"מ"],
    ["624", "סמובי סנדרה - משטח הזזה בקוטר 21 ס\"מ"],
    ["1433", "סמובי אלכסה - משטח הזזה 35*28 ס\"מ"],
    ["634", "סמובי ניקול - משטח הזזה 14*40.5 ס\"מ"],
    ["50552", "סמובי אריאל מציאון - משטח הזזה 34*38 ס\"מ"],
    ["14814", "סמובי אליס מציאון - משטח הזזה 31*41 ס\"מ"],
    ["1894", "סנדרה מציאון - משטח הזזה לקומקום חשמלי, מעבד מזון קטן ועוד קוטר - 21.5 ס\"מ"],
    ["1878", "אלכסה מציאון - משטח הזזה לבר מים, נינג'ה פודי קטן, מכונות קפה גדולות ועוד 35.0 על 28.0 ס\"מ"]
  ].map(([ref, title]) => ({ ref, title, url: null, handle: null }));
  const none = { claims: [] as any[], sources: new Map(), hosts: new Set<string>() };
  const ids = (reply: string) => cardRefs({ reply, shown: [], catalogue: REAL, ...none }).map((r) => r.productId);
  it("★ the main item: \"סמובי אלכסה\", \"משטח אלכסה\", \"אלכסה\" alone, the prod replies", () => {
    expect(ids("לתמי 4 מתאים סמובי אלכסה, שמתאים לבאבלס.")).toEqual(["1433"]);
    expect(ids("לתמי 4 מתאים משטח אלכסה, במידות 35×28 ס״מ.")).toEqual(["1433"]);
    expect(ids("אלכסה מתאים לתמי 4.")).toEqual(["1433"]);
    expect(ids("לתמי 4 מתאים סמובי אלכסה, עם גלגלים.")).toEqual(["1433"]);
  });
  it("★ a variant only when its word is said", () => {
    expect(ids("יש גם את סמובי וודי אלכסה.")).toEqual(["59951"]);
    expect(ids("יש את אלכסה מציאון במחיר מוזל.")).toEqual(["1878"]);
    expect(ids("סמובי אסף מציאון זמין.")).toEqual(["99220"]);
  });
  it("★ two models: \"סמובי אדם או סמובי אריאל\"", () => {
    expect(ids("לבר מים מתאימים סמובי אדם או סמובי אריאל.")).toEqual(["2183", "32551"]);
    expect(ids("סמובי אריאל מתאים לברי מים.")).toEqual(["32551"]);
  });
  it("★ only the variants in the pool (the main item not among them): \"אלכסה\" names no וודי or מציאון item", () => {
    // One variant left (the וודי twin): only its own word names it.
    const variantsOnly = REAL.filter((p) => p.ref !== "1433" && p.ref !== "1878");
    expect(cardRefs({ reply: "אלכסה מתאים לתמי 4.", shown: [], catalogue: variantsOnly, ...none })).toEqual([]);
  });
  it("two listings with the same name: a true tie names none", () => {
    const dup = [...REAL, { ref: "9999", title: "סמובי אלכסה - משטח הזזה 35*28 ס\"מ", url: null, handle: null }];
    expect(cardRefs({ reply: "סמובי אלכסה מתאים לתמי 4.", shown: [], catalogue: dup, ...none })).toEqual([]);
  });
  it("an everyday-word model after the store's own noun (read from the catalogue): \"משטח גפן\", \"משטח אדם\"", () => {
    expect(ids("לקומקום מתאים משטח גפן.")).toEqual(["4831"]);
    expect(ids("לבר מים מתאים משטח אדם.")).toEqual(["2183"]);
    expect(ids("גפן הוא צמח מטפס.")).toEqual([]);
  });
  it("★ ordinary words and one-word items never name a product", () => {
    expect(ids("הגלגלים מסתובבים בקלות.")).toEqual([]);
    expect(ids("המשטח מגיע עם גלגלים ומעצור.")).toEqual([]);
    expect(ids("כל אדם יכול להזיז אותו בקלות.")).toEqual([]);
    expect(ids("משטח הזזה איכותי.")).toEqual([]);
  });
});

describe("★ the replay of 419ae0c8 (2026-11-24): no card talk without a card; the first size ask is an answer", () => {
  const KB = "### Source 1: התאמת משטח\nשואלים את רוחב ועומק בסיס המכשיר ומחפשים בחנות עם המידות. החנות בוחרת את המשטח המתאים.\n### Source 2: קטלוג\nסמובי אליס 31×41 ס״מ. סמובי אלכסה 35×28 ס״מ.";
  it("★ a clause that speaks of a card goes when no card went; the answer stays", async () => {
    const staged: any[] = [];
    const turn = { provider: "woocommerce", storeUrl: "https://smoovee-ltd.com", staged, sendShopifyProducts: vi.fn(async () => ({ ok: false, reason: "no_matching_products" })) };
    H.conv = { channel: "WEBCHAT" };
    const d = deps([respond({ reply: "לתמי 4 מתאים סמובי אלכסה, שמופיע בכרטיס כאן למטה.", claims: [] })], { productTurn: vi.fn(async () => turn), storeHosts: vi.fn(async () => new Set()), catalogue: vi.fn(() => null), readCatalogue: vi.fn(async () => null) });
    d.knowledge = vi.fn(async () => KB);
    const r = await runV3Turn(say("היי מה מתאים לי לתמי 4?"), d);
    expect(r.structuredMessages).toEqual([]);
    expect(r.reply).toBe("לתמי 4 מתאים סמובי אלכסה.");
    expect((r.trace as any).cardTalkCut).toBe(true);
  });
  it("the strip itself: clause by clause; nothing left is null; a card that went keeps the words", () => {
    expect(withoutCardTalk("הנה סמובי אלכסה, תוכלי לראות בכרטיס למטה. מתאים לתמי 4.")).toBe("הנה סמובי אלכסה. מתאים לתמי 4.");
    expect(withoutCardTalk("ראו בכרטיס למטה.")).toBeNull();
    expect(withoutCardTalk("סמובי אלכסה מתאים לתמי 4.")).toBe("סמובי אלכסה מתאים לתמי 4.");
  });
  it("★ \"היי, יש משטח בגודל 40*40?\": the model's hand-over beside a request for the measurements is dropped: an answer", async () => {
    const d = deps([respond({ reply: "אין 40×40 בדיוק. הכי קרוב סמובי אליס 31×41. אם תשלחו את רוחב ועומק בסיס המכשיר נוכל לבדוק התאמה.", claims: [{ kind: "size", value: "31×41", sourceId: "K2" }], handoff: "the store picks the fit" })]);
    d.knowledge = vi.fn(async () => KB);
    const r = await runV3Turn(say("היי, יש משטח בגודל 40*40?"), d);
    expect(r.handoff).toBeNull();
    expect(r.reply).toContain("סמובי אליס 31×41");
    expect(r.reply).not.toContain("מעבירים אותך");
  });
  it("a request for the measurements without a question mark is the question, even where the reply is not grounded", async () => {
    const d = deps([respond({ reply: "כדי למצוא משטח מתאים, אם תשלחו את רוחב ועומק הבסיס נמצא לכם התאמה.", handoff: "the store picks the fit" })]);
    d.knowledge = vi.fn(async () => "### Source 1: משלוחים\nמשלוח תוך 3 ימי עסקים.");
    const r = await runV3Turn(say("היי, יש משטח בגודל 40*40?"), d);
    expect(r.handoff).toBeNull();
    expect((r.trace as any).handoffDroppedForQuestion).toBeTruthy();
  });
  it("a hand-over beside a promised check: the approved line alone, never the mix", async () => {
    const d = deps([respond({ reply: "אין 40×40 בדיוק. נוכל לבדוק התאמה בחנות.", handoff: "the store picks the fit" })]);
    d.knowledge = vi.fn(async () => KB);
    const r = await runV3Turn(say("אני צריכה בדיוק 40 על 40"), d);
    expect(r.handoff).not.toBeNull();
    expect(r.reply).toBe(HAND);
  });
});

describe("★ no store's words in the engine (Omer 2026-11-24): each store's product nouns come from its own catalogue", () => {
  const P = (ref: string, title: string) => ({ ref, title, url: null, handle: null });
  // A furniture store: "שולחן" opens every name, "עץ מלא" / "זכוכית" after the dash.
  const FURN = [P("1", "שולחן אלון - עץ מלא 120 ס\"מ"), P("2", "שולחן ארז - עץ מלא 160 ס\"מ"), P("3", "שולחן ניקול - זכוכית 90 ס\"מ"), P("4", "שולחן מאיה - זכוכית 100 ס\"מ")];
  const none = { claims: [] as any[], sources: new Map(), hosts: new Set<string>() };
  const ids = (reply: string) => cardRefs({ reply, shown: [], catalogue: FURN, ...none }).map((r) => r.productId);
  it("another store's own noun works like Smoovee's, with nothing of it written in the code", () => {
    expect(ids("שולחן אלון יתאים לכם.")).toEqual(["1"]);
    expect(ids("מאיה מגיע בזכוכית.")).toEqual(["4"]);
    expect(ids("כל השולחנות שלנו מעץ מלא.")).toEqual([]);
    // "אלון" is an everyday word (an oak): bare it names nothing, with the store's noun before it it does.
    expect(ids("הרגליים מעץ אלון.")).toEqual([]);
  });
  it("the code lists hold no store's product noun", async () => {
    const { readFileSync } = await import("fs");
    const { join } = await import("path");
    const src = readFileSync(join(__dirname, "../services/reply-engine/v3/cards.ts"), "utf8");
    const lists = src.split("\n").filter((l) => /^const (GENERIC|REF_NOUNS) = /.test(l)).join("\n");
    for (const w of ["משטח", "הזזה", "מציאון", "וודי"]) expect(lists).not.toContain(w);
  });
});

describe("★ never a fragment (2026-11-25, prod Smoovee and Alea)", () => {
  it("★ a photo the customer may send is no card talk: the sentences stay whole", () => {
    // The intact replies behind the two fragments sent on 25.11 (09:43, 09:06).
    expect(withoutCardTalk("אפשר לשלוח תמונה של המכשיר, או לכתוב את רוחב ועומק הבסיס בס״מ. מה המכשיר הראשון?")).toBe("אפשר לשלוח תמונה של המכשיר, או לכתוב את רוחב ועומק הבסיס בס״מ. מה המכשיר הראשון?");
    expect(withoutCardTalk("בטח. לאיזה מכשיר מחפשים משטח? אם הוא לא מופיע ברשימה, אפשר לשלוח תמונה של התווית.")).toBe("בטח. לאיזה מכשיר מחפשים משטח? אם הוא לא מופיע ברשימה, אפשר לשלוח תמונה של התווית.");
  });
  it("★ a cut that would leave a fragment drops the whole sentence", () => {
    expect(withoutCardTalk("ראו בכרטיס למטה, או לכתוב את המידות. מה המכשיר?")).toBe("מה המכשיר?");
    expect(withoutCardTalk("בטח. אם הוא לא מופיע ברשימה, ראו בכרטיס כאן למטה.")).toBe("בטח.");
    expect(withoutCardTalk("לתמי 4 מתאים סמובי אלכסה, שמופיע בכרטיס כאן למטה.")).toBe("לתמי 4 מתאים סמובי אלכסה.");
  });
  it("what a fragment is", () => {
    for (const x of ["או לכתוב את רוחב ועומק הבסיס בס״מ.", "אם הוא לא מופיע ברשימה.", "אבל זה לא הכל.", "ואם לא מתאים.", "כי זה חשוב."]) expect([x, isFragment(x)]).toEqual([x, true]);
    for (const x of ["אם הוא לא מופיע ברשימה, אפשר לשלוח את המידות.", "אפשר לשלוח את המידות.", "אורך המשטח 35 ס״מ.", "אבלה היא שם של דגם."]) expect([x, isFragment(x)]).toEqual([x, false]);
  });
  it("★ Alea 11:43: no \"...לא מצוינים\" sentence beside the approved line; the answer stays", async () => {
    const reply = "אפשר לבחור מידה בעמוד המפה; מפות בהתאמה אישית הן בצבע חלק. פרטי תיאום הקמפיין וזמן ההגעה לא מצוינים.";
    const d = deps([respond({ reply, handoff: "campaign coordination and arrival time are not stated" })]);
    d.knowledge = vi.fn(async () => "### Source 1: מפות\nאפשר לבחור מידה בעמוד המפה. מפות בהתאמה אישית הן בצבע חלק.");
    const r = await runV3Turn(say("מתי זה מגיע ואיך מתאמים את הקמפיין?"), d);
    expect(r.handoff).not.toBeNull();
    expect(r.reply).not.toContain("לא מצוינים");
    expect(r.reply).toBe(`אפשר לבחור מידה בעמוד המפה; מפות בהתאמה אישית הן בצבע חלק. ${HAND}`);
  });
});

describe("★ the replay of c458051e with Smoovee's owner rule (2026-11-24)", () => {
  it("★ the owner's hand-over rules are said in v3's terms: no handoff_rule field, nothing about a person", () => {
    const p = { agent: { name: "Noa", role: "sales" }, company: { organizationName: "X" } as any, locale: "he" as const, skills: [], channel: "WEBCHAT", cardsChannel: true,
      ownerRules: { rules: [], handover: ["הלקוח שלח את המידות של בסיס המכשיר: מעבירים לנציג."], never: [] } } as any;
    const prefix = buildV3Prefix(p);
    expect(prefix).toContain("הלקוח שלח את המידות של בסיס המכשיר");
    expect(prefix).toContain(V3_OWNER_HANDOVER_HOW);
    expect(prefix).not.toContain("handoff_rule");
    expect(prefix).not.toContain("tell the customer a person from the team will continue here");
  });
  it("★ \"איזו אפשרות מתאימה לך?\" with no option named: asked again, and the reply names them", async () => {
    // As on the replay, with no size in it (so nothing else asks it again): only the dead choice.
    const first = respond({ reply: "היי! אין דגם בגודל הזה בדיוק. איזו אפשרות מתאימה לך?" });
    const second = respond({ reply: "אין דגם בדיוק 40×40. הכי קרוב סמובי אליס 31×41 או סמובי אסף 46×33. מה מידות הבסיס?", claims: [{ kind: "size", value: "31×41", sourceId: "K1" }] }, "r2");
    const d = deps([first, second]);
    d.knowledge = vi.fn(async () => "### Source 1: קטלוג\nסמובי אליס 31×41 ס״מ. סמובי אסף 46×33 ס״מ.");
    const r = await runV3Turn(say("היי, יש משטח בגודל 40*40?"), d);
    expect(r.trace.reasked).toBe(true);
    expect(r.reply).toContain("סמובי אליס");
  });
  it("a choice that names its options is no dead question", async () => {
    const d = deps([respond({ reply: "יש סמובי אליס 31×41 או סמובי אסף 46×33. איזו אפשרות מתאימה לך?", claims: [{ kind: "size", value: "31×41", sourceId: "K1" }] })]);
    d.knowledge = vi.fn(async () => "### Source 1: קטלוג\nסמובי אליס 31×41 ס״מ. סמובי אסף 46×33 ס״מ.");
    const r = await runV3Turn(say("היי, יש משטח בגודל 40*40?"), d);
    expect(r.trace.reasked).toBe(false);
  });
});

describe("★ the replay of ed405a6e (2026-11-25): no \"not stated\" leftovers, no promise for later", () => {
  it("★ Alea run 1: the comma cut's leftover (\"איך עובד הקמפיין.\") never goes; ';' still joins two sentences", () => {
    expect(withoutNotKnown("איך עובד הקמפיין, לא מצוין.")).toBeNull();
    expect(withoutNotKnown("המפות מיוצרות לפי הזמנה.")).toBe("המפות מיוצרות לפי הזמנה.");
    expect(withoutNotKnown("המידות המדויקות לא מצוינות; התיק מתואר כקומפקטי ונוח לנשיאה.")).toBe("התיק מתואר כקומפקטי ונוח לנשיאה.");
  });
  it("★ Alea run 1 on the turn: the answer, then the line; nothing of the not-stated sentence", async () => {
    const d = deps([respond({ reply: "המפות מיוצרות לפי הזמנה. איך עובד הקמפיין לא מצוין.", handoff: "campaign not stated" })]);
    d.knowledge = vi.fn(async () => "### Source 1: מפות\nהמפות מיוצרות לפי הזמנה.");
    const r = await runV3Turn(say("איך עובד הקמפיין ומתי המפה מגיעה?"), d);
    expect(r.reply).toBe(`המפות מיוצרות לפי הזמנה. ${HAND}`);
  });
  it("★ Alea run 2: a not-stated sentence alone with no hand-over is never the answer: a real hand-over", async () => {
    const d = deps([respond({ reply: "מי מתאם את הפרטים ומתי היא תגיע לא מצוין." })]);
    d.knowledge = vi.fn(async () => "### Source 1: משלוחים\nמשלוח תוך 3 ימי עסקים.");
    const r = await runV3Turn(say("מי מתאם את הפרטים ומתי היא תגיע?"), d);
    expect(r.handoff).not.toBeNull();
    expect(r.reply).toBe(HAND);
  });
  it("★ run 1's first 40×40 ask: \"אחפש משטח במידה הזו\" is a promise for later: asked again", async () => {
    const first = respond({ reply: "היי! אחפש משטח במידה הזו. אפשר לשלוח גם את רוחב ועומק הבסיס?" });
    const second = respond({ reply: "אין דגם בגודל הזה בדיוק. הכי קרוב סמובי אליס. מה רוחב ועומק הבסיס?" }, "r2");
    const d = deps([first, second]);
    d.knowledge = vi.fn(async () => "### Source 1: קטלוג\nסמובי אליס.");
    const r = await runV3Turn(say("היי, יש משטח בגודל 40*40?"), d);
    expect(r.trace.reasked).toBe(true);
    expect(r.reply).not.toContain("אחפש");
  });
  it("a future search said of the customer is no promise of ours", async () => {
    const d = deps([respond({ reply: "אפשר לחפש לפי שם המכשיר בתיבת החיפוש. מה המכשיר?" })]);
    const r = await runV3Turn(say("איך מוצאים משטח?"), d);
    expect(r.trace.reasked).toBe(false);
  });
});

describe("★ the replay of e9c01a90 (2026-11-25): a matter handed on in words is a real hand-over", () => {
  const thread = (incoming: string) => {
    const t0 = Date.parse("2026-11-25T10:00:00Z");
    H.history = [
      { direction: "INBOUND", body: "היי, יש משטח בגודל 40*40?", createdAt: new Date(t0) },
      { direction: "OUTBOUND", body: "אין דגם בדיוק 40×40. אפשר לשלוח את רוחב ועומק בסיס המכשיר?", createdAt: new Date(t0 + 10_000) },
      { direction: "INBOUND", body: incoming, createdAt: new Date(t0 + 20_000) },
    ];
    return { ...IN, incomingMessage: incoming };
  };
  it("★ run 2, \"18/18\": \"...נבדקת בחנות, ולכן צריך להעביר את הבחירה לבדיקה.\" with no hand-over: the line alone", async () => {
    const d = deps([respond({ reply: "קיבלתי את המידות. התאמה לפי מידות נבדקת בחנות, ולכן צריך להעביר את הבחירה לבדיקה." })]);
    const r = await runV3Turn(thread("18/18"), d);
    expect(r.handoff).not.toBeNull();
    expect(r.reply).toBe(HAND);
    expect((r.trace as any).transferHandoff).toBe(true);
  });
  it("★ run 1, \"38*38\": the reply says the store picks, then asks for a photo: a hand-over anyway", async () => {
    const d = deps([respond({ reply: "רוחב ועומק בסיס המכשיר הם 38×38 ס״מ, והחנות בוחרת את המשטח המתאים לפי המידות. אפשר לשלוח תמונה של המכשיר?", claims: [{ kind: "size", value: "38", sourceId: "K1" }] })]);
    d.knowledge = vi.fn(async () => "### Source 1: קטלוג\nסמובי אריאל 34×38 ס״מ.");
    const r = await runV3Turn(thread("38*38"), d);
    expect(r.handoff).not.toBeNull();
    expect(r.reply).toBe(HAND);
  });
  it("the words, both ways", () => {
    for (const x of ["ולכן צריך להעביר את הבחירה לבדיקה.", "התאמה לפי מידות נבדקת בחנות", "והחנות בוחרת את המשטח המתאים", "הצוות יבדוק ויחליט", "אעביר את הבקשה לצוות",
      // The replay of e0e49965, run 2: any thing moved, or nothing named.
      "צריך להעביר את המידות לבדיקה כדי לבחור משטח מתאים.", "צריך להעביר לבדיקה.", "נעביר את פרטי ההזמנה לצוות"]) expect([x, passesOn(x)]).toEqual([x, true]);
    for (const x of ["הצוות שלנו בודק כל משטח לפני משלוח.", "אפשר לבחור צבע בחנות.", "החנות פתוחה עד 18:00.", "אפשר להעביר את המשטח בין מכשירים.", "המשלוח נבדק לפני יציאה."]) expect([x, passesOn(x)]).toEqual([x, false]);
  });
});

describe("★ a style-only failure is asked again even when the turn is late (2026-11-25)", () => {
  it("past the budget, a slash form and a promise for later: re-asked, not handed over", async () => {
    let t = Date.parse("2026-11-25T10:00:00Z");
    const first = respond({ reply: "היי! אחפש משטח במידה הזו. שלח/י את רוחב ועומק הבסיס." });
    const second = respond({ reply: "אין דגם בגודל הזה בדיוק. מה רוחב ועומק בסיס המכשיר?" }, "r2");
    const d = deps([first, second], { now: () => (t += 4000) });
    const r = await runV3Turn(say("היי, יש משטח בגודל 40*40?"), d);
    expect(r.trace.reasked).toBe(true);
    expect((r.trace as any).styleOnlyReask).toBe(true);
    expect(r.handoff).toBeNull();
    expect(r.reply).toBe("אין דגם בגודל הזה בדיוק. מה רוחב ועומק בסיס המכשיר?");
  });
  it("late, an undeclared fact: never asked again (salvage or the line, as before)", async () => {
    let t = Date.parse("2026-11-25T10:00:00Z");
    const d = deps([respond({ reply: "המשטח עולה 149 ₪ ויש במלאי." })], { now: () => (t += 4000) });
    const r = await runV3Turn(say("כמה עולה המשטח?"), d);
    expect((r.trace as any).styleOnlyReask).toBeUndefined();
    expect(r.trace.reasked).toBe(false);
  });
});

describe("★ the replay of e0e49965 (2026-11-25), run 2: \"צריך להעביר את המידות לבדיקה\"", () => {
  it("the exact line, after the measurements were asked for: a real hand-over, the line alone", async () => {
    const t0 = Date.parse("2026-11-25T12:00:00Z");
    H.history = [
      { direction: "INBOUND", body: "היי, יש משטח בגודל 40*40?", createdAt: new Date(t0) },
      { direction: "OUTBOUND", body: "אין דגם בדיוק 40×40. אפשר לשלוח את רוחב ועומק בסיס המכשיר?", createdAt: new Date(t0 + 10_000) },
      { direction: "INBOUND", body: "18/18", createdAt: new Date(t0 + 20_000) },
    ];
    const d = deps([respond({ reply: "מה שם המכשיר? צריך להעביר את המידות לבדיקה כדי לבחור משטח מתאים. אפשר גם לשלוח תמונה של המכשיר." })]);
    const r = await runV3Turn({ ...IN, incomingMessage: "18/18" }, d);
    expect(r.handoff).not.toBeNull();
    expect(r.reply).toBe(HAND);
    expect((r.trace as any).transferHandoff).toBe(true);
  });
});

describe("★ the customer's language (2026-11-25, live-build replay, Tehila: \"תודה\" -> \"אYou're welcome\")", () => {
  it("★ \"תודה\" answered in English on the micro route: the fixed Hebrew line goes instead", async () => {
    const r = await runV3Turn(say("תודה"), deps([respond({ reply: "אYou're welcome" })]));
    expect(r.trace.router).toBe("micro");
    expect(r.reply).toBe("בשמחה!");
    expect(r.trace as any).toMatchObject({ wrongScript: true, template: true });
  });
  it("the same after an English history: the customer's latest Hebrew message makes the turn Hebrew", async () => {
    const at = new Date();
    H.history = [
      { direction: "INBOUND", body: "Hello, do you ship to London? I would like to order two bandanas for my daughters", createdAt: at },
      { direction: "OUTBOUND", body: "Hi, yes we ship worldwide, it takes about ten business days.", createdAt: at },
      { direction: "INBOUND", body: "Great, and what sizes do the bandanas come in please?", createdAt: at },
      { direction: "OUTBOUND", body: "They come in one size that fits most, ninety by ninety.", createdAt: at },
    ];
    const r = await runV3Turn(say("תודה"), deps([respond({ reply: "You're welcome!" })]));
    expect(r.reply).toBe("בשמחה!");
  });
  it("a real answer in the wrong language: rewritten once; when that fails it goes as it is, never a hand-over (2026-12-15, Supervisor)", async () => {
    // No claim in it, so only the language stops it. The rewrite gets no answer here.
    const r = await runV3Turn(say("אפשר לשאול משהו על ההזמנה?"), deps([respond({ reply: "Sure, go ahead and ask.", claims: [] })], { knowledge: vi.fn(async () => "") }));
    expect(r.reply).toBe("Sure, go ahead and ask.");
    expect(r.handoff).toBeNull();
    expect((r.trace as any).lang_rewrite_failed).toBe(true);
  });
  it("a Hebrew reply with English product names is Hebrew; a stray letter of the other script is dropped", async () => {
    expect(wrongScript("יש לנו Velvet Matte Lipstick ו-Glossy Lip Oil", "he")).toBe(false);
    expect(wrongScript("אYou're welcome", "he")).toBe(true);
    expect(wrongScript("https://tehila.co.il/x", "he")).toBe(false);
    expect(wrongScript("בשמחה!", "en")).toBe(true);
    expect(withoutStrayLetter("aבשמחה!", "he")).toBe("בשמחה!");
    expect(withoutStrayLetter("המפה עשויה בPVC עמיד", "he")).toBe("המפה עשויה בPVC עמיד");
    expect(withoutStrayLetter("אYou're welcome", "en")).toBe("You're welcome");
    const r = await runV3Turn(say("תודה"), deps([respond({ reply: "aבשמחה!" })]));
    expect(r.reply).toBe("בשמחה!");
    expect((r.trace as any).strayLetter).toBe(true);
  });
  it("a Hebrew thanks answered in Hebrew is sent as written", async () => {
    const r = await runV3Turn(say("תודה"), deps([respond({ reply: "בכיף, תמיד כאן!" })]));
    expect(r.reply).toBe("בכיף, תמיד כאן!");
    expect((r.trace as any).wrongScript).toBeUndefined();
  });
});

describe("★ a word of the store's own cues its products (2026-11-25, live-build replay, Tehila: \"מה לגבי סוליקה בנדנה גינס?\" was handed over with no search)", () => {
  const TEHILA_NAMES = ["בנדנות", "מטפחות חגיגיות", "מטפחות יומיום", "שרשראות", "אנה", "פרינט- קרואלה"];
  const turn = { provider: "woocommerce", storeUrl: "https://tehila.example", staged: [], sendShopifyProducts: vi.fn(async () => ({ ok: false })) };
  it("the matcher: her words against her names, by stem; a word that is no name of hers is nothing", () => {
    expect(namesStoreWord("מה לגבי סוליקה בנדנה גינס?", TEHILA_NAMES)).toBe(true);
    expect(namesStoreWord("יש מטפחת חגיגית לשבת?", TEHILA_NAMES)).toBe(true);
    expect(namesStoreWord("מה שעות הפעילות שלכם?", TEHILA_NAMES)).toBe(false);
    expect(namesStoreWord("", TEHILA_NAMES)).toBe(false);
  });
  it("★ no fixed product word, a store word: the store is searched and the products reach the model", async () => {
    H.conv = { channel: "WEBCHAT" };
    const d = deps([respond({ reply: "יש בנדנות סוליקה בחציל ובפוקסיה, 79 ₪.", claims: [{ kind: "price", value: "79", sourceId: "P1" }] })], {
      productTurn: vi.fn(async () => turn), storeHosts: vi.fn(async () => new Set()), storeNames: vi.fn(async () => TEHILA_NAMES), knowledge: vi.fn(async () => ""),
    });
    d.adapter = vi.fn(async (o: any) => (/list_products/.test(o.toolFunctionName) ? { ok: true, result: [{ id: 11, name: "סוליקה", price: "79", stock_status: "instock", categories: [{ name: "בנדנות" }], description: "בנדנה בחציל ובפוקסיה" }] } : { ok: true, result: [] }));
    const r = await runV3Turn(say("מה לגבי סוליקה בנדנה גינס?"), d);
    expect(r.trace.cues.why).toContain("products:store_word");
    expect(d.adapter.mock.calls.some((c: any[]) => /list_products/.test(c[0].toolFunctionName))).toBe(true);
    expect(r.reply).toBe("יש בנדנות סוליקה בחציל ובפוקסיה, 79 ₪.");
  });
  it("a question with no word of the store's: no product cue from it; a slow read is no cue", async () => {
    H.conv = { channel: "WEBCHAT" };
    const d = deps([respond({ reply: "בשמחה לעזור, מה מעניין אותך?" })], { productTurn: vi.fn(async () => turn), storeHosts: vi.fn(async () => new Set()), storeNames: vi.fn(async () => TEHILA_NAMES) });
    const r = await runV3Turn(say("אפשר לשאול משהו?"), d);
    expect(r.trace.cues.why).not.toContain("products:store_word");
    const slow = deps([respond({ reply: "בשמחה לעזור, מה מעניין אותך?" })], { productTurn: vi.fn(async () => turn), storeHosts: vi.fn(async () => new Set()), storeNames: vi.fn(() => new Promise(() => {})) });
    const r2 = await runV3Turn(say("מה לגבי סוליקה בנדנה גינס?"), slow);
    expect(r2.trace.cues.why).not.toContain("products:store_word");
  });
  it("a message with a fixed product word already: the store's names are not read (no extra wait)", async () => {
    H.conv = { channel: "WEBCHAT" };
    const storeNames = vi.fn(async () => TEHILA_NAMES);
    const d = deps([respond({ reply: "בשמחה לעזור, מה מעניין אותך?" })], { productTurn: vi.fn(async () => turn), storeHosts: vi.fn(async () => new Set()), storeNames });
    await runV3Turn(say("יש לכם את זה בשחור?"), d);
    expect(storeNames).not.toHaveBeenCalled();
  });
});

describe("★ a coupon ask is answered (2026-11-25, live-build replay, Tehila: \"מה קוד קופון לרכישה\" was handed over; v2 gave the club's 5%)", () => {
  const ctxOf = (d: any) => JSON.stringify((d.generate.mock.calls[0] as any[])[0].messages);
  it("★ the note tells the model to answer from the knowledge and never hand over for asking; the club's discount is sent", async () => {
    const d = deps([respond({ reply: "בהצטרפות למועדון מקבלים 5% הנחה על כל רכישה.", claims: [{ kind: "price", value: "5%", sourceId: "K1" }] })], {
      knowledge: vi.fn(async () => "### Source 1: מועדון לקוחות\nחברות וחברי המועדון מקבלים 5% הנחה על כל רכישה."),
      promotions: vi.fn(async () => []),
    });
    const r = await runV3Turn(say("מה קוד קופון לרכישה"), d);
    expect(ctxOf(d)).toContain("Never hand over only because a discount was asked");
    expect(r.reply).toBe("בהצטרפות למועדון מקבלים 5% הנחה על כל רכישה.");
    expect((r.trace as any).couponAsk).toEqual({ promotions: false });
  });
  it("the codes the business chose to show are a source, exactly as written", async () => {
    const d = deps([respond({ reply: "יש קוד WELCOME10 ל-10% הנחה, מזינים אותו בקופה.", claims: [{ kind: "price", value: "10%", sourceId: "D1" }] })], {
      knowledge: vi.fn(async () => ""),
      promotions: vi.fn(async () => [{ code: "WELCOME10", amount: "10", discountType: "percent", expiresAt: null, minimumAmount: null }]),
    });
    const r = await runV3Turn(say("יש קוד הנחה?"), d);
    expect(ctxOf(d)).toContain("[D1] Promotions the business shows on its website");
    expect(ctxOf(d)).toContain("WELCOME10: 10% off");
    expect(r.reply).toBe("יש קוד WELCOME10 ל-10% הנחה, מזינים אותו בקופה.");
  });
  it("no coupon in the message: no note and no promotions read", async () => {
    const promotions = vi.fn(async () => []);
    const d = deps([respond({ reply: "בשמחה לעזור, מה מעניין אותך?" })], { promotions });
    await runV3Turn(say("אפשר לשאול משהו?"), d);
    expect(promotions).not.toHaveBeenCalled();
    expect(ctxOf(d)).not.toContain("A coupon or discount ask");
  });
});

describe("★ replay of 0fbca75a (2026-11-25): the club's discount, the variant she named", () => {
  const ctxOf = (d: any) => JSON.stringify((d.generate.mock.calls[0] as any[])[0].messages);
  it("★ a coupon ask also reads the knowledge for discounts: the club's 5% her words alone did not retrieve is a source", async () => {
    const knowledge = vi.fn(async (_t: string, q: string) => (/מועדון/.test(q) ? "### Source 1: מועדון לקוחות\nחברות המועדון מקבלות 5% הנחה על כל רכישה." : ""));
    const d = deps([respond({ reply: "באתר אפשר להצטרף למועדון ולקבל 5% הנחה על כל רכישה.", claims: [{ kind: "price", value: "5%", sourceId: "CK1" }] })], { knowledge, promotions: vi.fn(async () => []) });
    const r = await runV3Turn(say("מה קוד קופון לרכישה"), d);
    expect(ctxOf(d)).toContain("[CK1] Knowledge: מועדון לקוחות");
    expect(r.reply).toBe("באתר אפשר להצטרף למועדון ולקבל 5% הנחה על כל רכישה.");
  });
  it("where a code is entered is a source (the platform's store fact), not only the prompt", async () => {
    const d = deps([respond({ reply: "בשמחה לעזור, מה מעניין אותך?" })], { knowledge: vi.fn(async () => ""), promotions: vi.fn(async () => [{ code: "WELCOME10", amount: "10", discountType: "percent", expiresAt: null, minimumAmount: null }]) });
    await runV3Turn(say("יש קוד הנחה?"), d);
    const c = ctxOf(d);
    expect(c).toContain("WELCOME10: 10% off");
    expect(c).toContain("[S1] Store facts (the platform's, always true)");
    expect(c).toContain("Say only what a source says about how or where a code is used");
  });
  it("★ the replay's draft: where the code is entered, cited to the store fact, is sent when she asks where a code goes", async () => {
    const d = deps([respond({ reply: "קוד קופון מזינים בשדה \"קוד קופון\" בעגלה או בעמוד התשלום.", claims: [{ kind: "fact", value: "a coupon code is entered in the \"קוד קופון\" field", sourceId: "S1" }] })], { knowledge: vi.fn(async () => ""), promotions: vi.fn(async () => []) });
    const r = await runV3Turn(say("איפה מזינים את קוד הקופון?"), d);
    expect(r.reply).toBe("קוד קופון מזינים בשדה \"קוד קופון\" בעגלה או בעמוד התשלום.");
    expect(r.trace.claims).toMatchObject({ failed: 0 });
  });
  it("★ (2026-11-30, Omer) asked for a code and none was found: how to redeem one is not said, the draft is asked again", async () => {
    const d = deps([
      respond({ reply: "קוד קופון מזינים בשדה \"קוד קופון\" בעגלה או בעמוד התשלום.", claims: [{ kind: "fact", value: "a coupon code is entered in the \"קוד קופון\" field", sourceId: "S1" }] }),
      respond({ reply: "כרגע אין באתר קוד קופון פעיל." }),
    ], { knowledge: vi.fn(async () => ""), promotions: vi.fn(async () => []) });
    const r = await runV3Turn(say("מה קוד קופון לרכישה"), d);
    expect(d.generate).toHaveBeenCalledTimes(2);
    expect(r.reply).toBe("כרגע אין באתר קוד קופון פעיל.");
  });
  it("question words are not search words: \"מה לגבי סוליקה בנדנה גינס?\" searches the three nouns", () => {
    const w = "מה לגבי סוליקה בנדנה גינס?";
    expect(cleanSearchArgs({ query: w } as any, w).query).toBe("סוליקה בנדנה גינס");
  });
  it("the prompt: a product not in the named colour or material is answered with the ones it comes in", () => {
    expect(buildV3Prefix({ agent: { name: "Noa", role: "sales" }, company: { organizationName: "X" }, locale: "he", skills: [], channel: "WEBCHAT", cardsChannel: true } as any)).toContain("That is\n  the answer, not a handoff. A product that is not in the data at all: search once more with other words, then say it\n  is not there and name the closest products that are.");
  });
});

describe("★ an owner rule hands over only when its condition holds (2026-11-25, prod Smoovee nightly)", () => {
  const PROD_REASON = "owner rule 1: צריך להעביר לנציג כשנשלחות מידות רוחב ועומק בסיס המכשיר; כעת נשלח דגם בלבד";
  it("the reason negates the condition: the prod reason and its kin", () => {
    expect(ownerRuleNotMet(PROD_REASON)).toBe(true);
    expect(ownerRuleNotMet("owner rule 2: the base measurements were not given yet")).toBe(true);
    expect(ownerRuleNotMet("owner rule 1: עדיין לא נשלחו מידות")).toBe(true);
    expect(ownerRuleNotMet("owner rule 1: טרם התקבלו מידות הבסיס")).toBe(true);
  });
  it("a rule that applies, or a hand-over that names no rule, is not touched", () => {
    expect(ownerRuleNotMet("owner rule 1: הלקוחה שלחה מידות רוחב ועומק 38×38")).toBe(false);
    expect(ownerRuleNotMet("owner rule 1: the customer sent the base width and depth")).toBe(false);
    expect(ownerRuleNotMet("the price is not stated")).toBe(false);
    // Not about an owner rule: the not-met words alone are another hand-over's business.
    expect(ownerRuleNotMet("the base size was not given yet")).toBe(false);
    expect(ownerRuleNotMet(null)).toBe(false);
  });
  it("★ the prod hand-over is asked again, and the answer goes out with no hand-over", async () => {
    const d = deps([
      respond({ reply: "", handoff: PROD_REASON }),
      respond({ reply: "כדי להתאים משטח צריך את רוחב ועומק הבסיס של המכשיר, מה המידות?" }),
    ]);
    const r = await runV3Turn(say("יש לי ninja foodi קטן"), d);
    expect(r.reply).toBe("כדי להתאים משטח צריך את רוחב ועומק הבסיס של המכשיר, מה המידות?");
    expect((r.trace as any).ownerRuleNotMet).toBe(PROD_REASON);
    const reasked = JSON.stringify((d.generate.mock.calls.at(-1) as any[])[0].messages);
    expect(reasked).toContain("your handoff reason says the owner rule's condition is not met yet");
  });
  it("asked again and still not met: the hand-over stands (never a guess), and the trace says so", async () => {
    const d = deps([respond({ reply: "", handoff: PROD_REASON }), respond({ reply: "", handoff: PROD_REASON }), respond({ reply: "", handoff: PROD_REASON })]);
    const r = await runV3Turn(say("יש לי ninja foodi קטן"), d);
    expect(r.reply).toBe(HAND);
    expect((r.trace as any).ownerRuleNotMetAgain).toBe(true);
  });
});

describe("★ the customer's own size is context, not a claim (2026-11-25, prod Alea 17:50Z: the line alone)", () => {
  const ASK = "היי, אני צריכה מפה שקופה לשולחן זכוכית קטן בקוטר 50 יש לכם?";
  const KB = "### Source 1: איזו מפה שקופה מתאימה לשולחן זכוכית\nלשולחן זכוכית מתאימה מפת PVC שקופה, בהזמנה לפי מידה מדויקת, עגולה או מלבנית.";
  it("★ the prod turn: the grounded answer that repeats her \"בקוטר 50\" is sent, no re-ask, no hand-over", async () => {
    const d = deps([respond({ reply: "כן, לשולחן זכוכית בקוטר 50 ס״מ מתאימה מפת PVC שקופה בהזמנה לפי מידה מדויקת.", claims: [{ kind: "fact", value: "מפת PVC שקופה, בהזמנה לפי מידה מדויקת", sourceId: "K1" }] })], { knowledge: vi.fn(async () => KB) });
    const r = await runV3Turn(say(ASK), d);
    expect(r.reply).toBe("כן, לשולחן זכוכית בקוטר 50 ס״מ מתאימה מפת PVC שקופה בהזמנה לפי מידה מדויקת.");
    expect(r.trace.claims).toMatchObject({ failed: 0 });
    expect(d.generate).toHaveBeenCalledTimes(1);
  });
  it("a size she did not give still needs its source", () => {
    expect(sizesAreTheCustomers("יש מפה בקוטר 60 ס״מ", ASK)).toBe(false);
    expect(sizesAreTheCustomers("לשולחן בקוטר 50 ס״מ יש מפה של 60 ס״מ", ASK)).toBe(false);
    expect(sizesAreTheCustomers("לשולחן בקוטר 50 ס״מ", ASK)).toBe(true);
    expect(sizesAreTheCustomers("לשולחן בקוטר 50 ס״מ", undefined)).toBe(false);
    const v = verifyTurn({ reply: "יש מפה בקוטר 60 ס״מ.", claims: [], sources: new Map(), handoff: false, customerSaid: ASK });
    expect(v.failed.map((f) => f.reason)).toContain("the reply states a size it did not declare as a claim with its source");
  });
  it("★ through the engine: her size two messages back is hers too", async () => {
    const at = new Date();
    H.history = [
      { direction: "INBOUND", body: "קוטר השולחן 50", createdAt: at },
      { direction: "OUTBOUND", body: "מעולה, איזה סוג שולחן?", createdAt: at },
      { direction: "INBOUND", body: "זכוכית, מה מתאים?", createdAt: at },
    ];
    const d = deps([respond({ reply: "לשולחן זכוכית בקוטר 50 ס״מ מתאימה מפת PVC שקופה בהזמנה לפי מידה מדויקת.", claims: [{ kind: "fact", value: "מפת PVC שקופה, בהזמנה לפי מידה מדויקת", sourceId: "K1" }] })], { knowledge: vi.fn(async () => KB) });
    const r = await runV3Turn({ ...IN, incomingMessage: "זכוכית, מה מתאים?" }, d);
    expect(r.trace.claims).toMatchObject({ failed: 0 });
  });
  it("★ the store HAS it in her size: an availability claim, which needs a source (the Supervisor, 2026-11-25)", () => {
    const none = new Map();
    expect(verifyTurn({ reply: "יש מפה בקוטר 50 ס״מ.", claims: [], sources: none, handoff: false, customerSaid: ASK }).failed.map((f) => f.reason))
      .toContain("the reply states a size it did not declare as a claim with its source");
    expect(sizesAreTheCustomers("אפשר להזמין מפה בקוטר 50 ס״מ.", ASK, none)).toBe(false);
    expect(sizesAreTheCustomers("זה זמין בקוטר 50 ס״מ.", ASK, none)).toBe(false);
    // Her need restated, beside an availability sentence with no size: fine.
    expect(sizesAreTheCustomers("לשולחן בקוטר 50 ס״מ מתאימה מפה שקופה.", ASK, none)).toBe(true);
  });
  it("★ a made-to-measure source: \"אפשר להזמין בקוטר 50\" is what the business can do", () => {
    const kb = new Map([["K1", { id: "K1", kind: "knowledge" as const, text: "מפות PVC שקופות בהזמנה לפי מידה מדויקת, עגולות או מלבניות." }]]);
    const v = verifyTurn({ reply: "אפשר להזמין מפה שקופה בקוטר 50 ס״מ.", claims: [], sources: kb, handoff: false, customerSaid: ASK });
    expect(v.failed.some((f) => /size/.test(String(f.reason)))).toBe(false);
    // Not her size: still a claim, made to measure or not.
    expect(sizesAreTheCustomers("אפשר להזמין מפה בקוטר 60 ס״מ.", ASK, kb)).toBe(false);
  });
  it("her size from an earlier message counts too", () => {
    const v = verifyTurn({ reply: "למכשיר של 38×38 ס״מ מתאים משטח גדול.", claims: [], sources: new Map(), handoff: false, customerSaid: "המידות 38*38\nמה מתאים?" });
    expect(v.failed.some((f) => /size/.test(String(f.reason)))).toBe(false);
  });
});

describe("★ replay of f5a1c7f2 (2026-11-25): modal pass lines, a slash form salvaged, no transfer beside the line", () => {
  it("the modal and passive pass lines", () => {
    expect(passesOn("אם התכוונת ל-18×18 ס״מ, החנות יכולה לבחור את המשטח המתאים לפי המידות.")).toBe(true);
    expect(passesOn("המידות הגיעו, צריך לבדוק.")).toBe(true);
    expect(passesOn("המידות נשלחו לבדיקת התאמה.")).toBe(true);
    // Not a pass: her own check, an ask, an answer.
    expect(passesOn("צריך לבדוק את רוחב ועומק הבסיס של המכשיר, מה המידות?")).toBe(false);
    expect(passesOn("המשטח נשלח תוך 3 ימי עסקים.")).toBe(false);
  });
  it("★ \"18/18\": the store-can-choose line is a real hand-over, the approved line alone", async () => {
    const d = deps([respond({ reply: "אם התכוונת ל-18×18 ס״מ, החנות יכולה לבחור את המשטח המתאים לפי המידות. צריך לבדוק." })]);
    const at = new Date();
    H.history = [{ direction: "OUTBOUND", body: "מה רוחב ועומק הבסיס של המכשיר?", createdAt: at }, { direction: "INBOUND", body: "18/18", createdAt: at }];
    const r = await runV3Turn({ ...IN, incomingMessage: "18/18" }, d);
    expect(r.reply).toBe(HAND);
    expect((r.trace as any).transferHandoff).toBe(true);
  });
  it("★ a slash form fails twice: the sentence that holds it goes, the answer stays, no hand-over", async () => {
    const SLASH = "אם תרצה/י, אפשר לבחור בכרטיס.";
    const d = deps([
      respond({ reply: `לשולחן זכוכית מתאים השקוף המט, יש גם דגם עגול. ${SLASH}` }),
      respond({ reply: `לשולחן זכוכית מתאים השקוף המט, יש גם דגם עגול. ${SLASH}` }),
    ], { knowledge: vi.fn(async () => "### Source 1: מפות שקופות\nלשולחן זכוכית מתאים השקוף המט. יש דגם עגול.") });
    const r = await runV3Turn(say("מה מתאים לשולחן זכוכית?"), d);
    expect(r.reply).toBe("לשולחן זכוכית מתאים השקוף המט, יש גם דגם עגול.");
    expect((r.trace as any).salvaged).toBe(1);
  });
  it("a grounded answer with a \"sent to a check\" line in it: a transfer, the approved line alone (Omer's rule)", async () => {
    const d = deps([respond({ reply: "המידות נשלחו לבדיקת התאמה. הבסיס של המשטח עשוי פרספקס, וההחלפה אפשרית תוך 14 יום.", claims: [{ kind: "material", value: "פרספקס", sourceId: "K1" }, { kind: "fact", value: "החלפה תוך 14 יום", sourceId: "K1" }] })]);
    const r = await runV3Turn(say("המידות של הבסיס 38*38"), d);
    expect(r.reply).toBe(HAND);
    expect((r.trace as any).transferHandoff).toBe(true);
  });
  it("★ beside the approved line, a \"sent to a check\" sentence goes", async () => {
    // The model's own hand-over stands (no full answer beside it), so the line goes with what is kept.
    const d = deps([respond({ reply: "המידות נשלחו לבדיקת התאמה. נשמח לעזור גם בכל שאלה נוספת על המשטחים.", handoff: "a person picks the fit" })]);
    const r = await runV3Turn(say("המידות של הבסיס 38*38"), d);
    expect(r.reply).not.toContain("נשלחו");
    expect(r.reply).toBe(`נשמח לעזור גם בכל שאלה נוספת על המשטחים. ${HAND}`);
  });
});

describe("★ a variant the store does not have is the answer (Omer, 2026-11-25: replaces the 24.11 hand-over for variants)", () => {
  const withProducts = (products: any[], responses: any[]) => {
    H.conv = { channel: "WEBCHAT" };
    const d = deps(responses, { knowledge: vi.fn(async () => "") });
    d.adapter = vi.fn(async (o: any) => (/list_products/.test(o.toolFunctionName) ? { ok: true, result: products } : { ok: true, result: [] }));
    return d;
  };
  it("★ Teva: \"יש לכם קמח תורמוס לבן מתוק?\" is answered with what exists, no hand-over", async () => {
    const REPLY = "יש קמח תורמוס במשקל, לבן מתוק לא מופיע אצלנו כרגע.";
    const d = withProducts([{ id: 31, name: "קמח תורמוס במשקל", price: "24", stock_status: "instock" }], [respond({ reply: REPLY })]);
    const r = await runV3Turn(say("הי, יש לכם קמח תורמוס לבן מתוק?"), d);
    expect(r.reply).toBe(REPLY);
    expect(r.trace.outcome).not.toBe("handoff");
  });
  it("★ Tehila: the Soliqa bandana in jeans is answered with the colour it has", async () => {
    const REPLY = "יש בנדנת סוליקה בצבע פוקסיה, אבל דגם ג׳ינס לא מופיע כאן.";
    const d = withProducts([{ id: 11, name: "סוליקה", price: "79", stock_status: "instock", categories: [{ name: "בנדנות" }], description: "בנדנה בפוקסיה" }], [respond({ reply: REPLY })]);
    const r = await runV3Turn(say("יש לכם בנדנה סוליקה בצבע ג׳ינס?"), d);
    expect(r.reply).toBe(REPLY);
    expect(r.trace.outcome).not.toBe("handoff");
  });
  it("★ \"שקוף\": the store has pads but none transparent: \"אין שקוף, יש X\"", async () => {
    const REPLY = "משטח שקוף לא מופיע אצלנו כרגע, יש את סמובי אלכסה עם בסיס פרספקס.";
    const d = withProducts([{ id: 1433, name: "סמובי אלכסה - משטח הזזה 35*28 ס\"מ", price: "149", stock_status: "instock", description: "בסיס : פרספקס" }],
      [respond({ reply: REPLY, claims: [{ kind: "material", value: "פרספקס", sourceId: "P1" }] })]);
    const r = await runV3Turn(say("האם יש משטח שקוף?"), d);
    expect(r.reply).toBe(REPLY);
    expect(r.trace.outcome).not.toBe("handoff");
  });
  it("\"לא מופיע לי\" for the variant (the model's own not-known form): the variant line is kept, not cut", async () => {
    const REPLY = "יש קמח תורמוס במשקל, לבן מתוק לא מופיע לי כרגע.";
    const d = withProducts([{ id: 31, name: "קמח תורמוס במשקל", price: "24", stock_status: "instock" }], [respond({ reply: REPLY })]);
    const r = await runV3Turn(say("הי, יש לכם קמח תורמוס לבן מתוק?"), d);
    expect(r.reply).toBe(REPLY);
  });
  it("a missing FACT still goes to a person: the price is not stated", async () => {
    const d = withProducts([{ id: 31, name: "קמח תורמוס במשקל", stock_status: "instock" }], [respond({ reply: "יש קמח תורמוס במשקל, המחיר לא מצוין כאן." })]);
    const r = await runV3Turn(say("כמה עולה קמח תורמוס?"), d);
    expect(String(r.reply).endsWith(HAND)).toBe(true);
  });
  it("a product not in the data at all still goes to a person", async () => {
    const d = withProducts([], [respond({ reply: "קמח תורמוס לבן מתוק לא מופיע אצלנו כרגע." })]);
    const r = await runV3Turn(say("הי, יש לכם קמח תורמוס לבן מתוק?"), d);
    expect(String(r.reply).endsWith(HAND)).toBe(true);
  });
  it("the predicate: a variant beside a named product; never a fact; never with no product", () => {
    const shown = [{ ref: "31", title: "קמח תורמוס במשקל" }] as any;
    expect(variantAnswered("יש קמח תורמוס במשקל, לבן מתוק לא מופיע אצלנו כרגע.", shown)).toBe(true);
    expect(variantAnswered("יש קמח תורמוס במשקל, המחיר לא מצוין.", shown)).toBe(false);
    expect(variantAnswered("לבן מתוק לא מופיע אצלנו כרגע.", shown)).toBe(false);
    expect(variantAnswered("יש קמח תורמוס במשקל, לבן מתוק לא מופיע.", [])).toBe(false);
    // A fact said as "not there" is still a fact: shipping to Eilat.
    expect(variantAnswered("יש קמח תורמוס במשקל, משלוח לאילת לא מופיע אצלנו.", shown)).toBe(false);
    // Not stated is not "not there": the data is silent, a person checks (the bubon).
    expect(variantAnswered("יש קמח תורמוס במשקל, ולא מצוין אם יש לבן מתוק.", shown)).toBe(false);
  });
});

describe("★ the material check reads one material by its names and families (2026-11-26, the water bar hand-over)", () => {
  it("acrylic is perspex, in Hebrew and English", () => {
    expect(materialClaimContradicted("הבסיס עשוי מאקריל שקוף.", "בסיס : פרספקס")).toBe(false);
    expect(materialClaimContradicted("It is made of acrylic.", "בסיס : פרספקס")).toBe(false);
  });
  it("the general word is true of the data's specific metal", () => {
    expect(materialClaimContradicted("המעמד עשוי ממתכת.", "חומר: נירוסטה")).toBe(false);
  });
  it("a real contradiction still fails: wood for perspex, metal for bamboo", () => {
    expect(materialClaimContradicted("המשטח עשוי מעץ.", "בסיס : פרספקס")).toBe(true);
    expect(materialClaimContradicted("המעמד עשוי ממתכת.", "חומר: במבוק")).toBe(true);
  });
});

describe("★ nightly 26.11", () => {
  it("★ a placeholder is no words: \"[Unknown message]\" and a shared location fall to the business's language", () => {
    expect(conversationLocale(["[Unknown message]"], [], "he")).toBe("he");
    expect(conversationLocale(["[Shared location: 32.1, 34.8]"], [], "he")).toBe("he");
    expect(conversationLocale(["[Image]"], [], "en")).toBe("en");
    // Words decide when there are any.
    expect(conversationLocale(["[Unknown message]", "hi, do you ship abroad?"], [], "he")).toBe("en");
    expect(conversationLocale(["[Unknown message]"], ["היי, איך אפשר לעזור?"], "en")).toBe("he");
    // Emoji only (prod Smoovee 09:02: two 🙏, "You're welcome!" in English): no words either.
    expect(conversationLocale(["🙏🙏"], [], "he")).toBe("he");
    expect(conversationLocale(["👍"], [], "en")).toBe("en");
  });
  it("★ prod Teva IG: \"[Unknown message]\" on a Hebrew business gets the Hebrew hand-over line", async () => {
    const d = deps([respond({ reply: "", handoff: "unsupported media" })], { businessLanguage: async () => "he", knowledge: vi.fn(async () => "") });
    const r = await runV3Turn(say("[Unknown message]"), d);
    expect(r.reply).toBe(HAND);
  });
  it("★ prod Smoovee: \"🙏🙏\" on a new conversation of a Hebrew business is thanked in Hebrew", async () => {
    const r = await runV3Turn(say("🙏🙏"), deps([respond({ reply: "You're welcome! If you need anything else, I'm here to help." })], { businessLanguage: async () => "he" }));
    expect(r.reply).toBe("בשמחה!");
  });
  it("★ a check in the present as the whole reply is a promise (prod Teva: \"בודקת אילו אגוזים...\"); a question is not", () => {
    expect(selfPromise("בודקת אילו אגוזים ופירות יבשים יש כרגע.")).toBe(true);
    expect(selfPromise("רגע, מחפשת לך את זה.")).toBe(true);
    expect(selfPromise("אחפש משטח במידה הזו.")).toBe(true);
    expect(selfPromise("מחפשים משהו מסוים?")).toBe(false);
    expect(selfPromise("יש אגוזי מלך ושקדים במלאי.")).toBe(false);
  });
  it("★ a greeting or a clause in front does not hide it (P0 F, prod Teva: \"היי, בודק אם יש לנו לדר בקטלוג.\", then silence)", async () => {
    expect(selfPromise("היי, בודק אם יש לנו את זה בקטלוג.")).toBe(true);
    expect(selfPromise("שלום! רגע, אני בודקת את זה.")).toBe(true);
    expect(selfPromise("רגע אני בודקת")).toBe(true);
    expect(selfPromise("Hi, let me check that for you.")).toBe(true);
    // Not a check of ours: a question, a fact, an offer the customer may take.
    expect(selfPromise("היי, מחפשים משהו מסוים?")).toBe(false);
    expect(selfPromise("מצוין, יש לנו את זה במלאי.")).toBe(false);
    expect(selfPromise("אם תרצי, אפשר לבחור מידה אחרת.")).toBe(false);
    const d = deps([respond({ reply: "היי, בודק אם יש לנו את זה בקטלוג." }), respond({ reply: "יש לנו את זה, 149 ₪.", claims: [{ kind: "price", value: "149", sourceId: "P1" }] })], { knowledge: vi.fn(async () => "") });
    await runV3Turn(say("יש לכם את זה?"), d);
    expect(d.generate.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify((d.generate.mock.calls[1] as any[])[0].messages)).toContain("promises to search, check or come back later");
  });
  it("the promise is asked again; the answer goes out", async () => {
    const d = deps([respond({ reply: "בודקת אילו אגוזים ופירות יבשים יש כרגע." }), respond({ reply: "אילו אגוזים מעניינים אותך?" })], { knowledge: vi.fn(async () => "") });
    const r = await runV3Turn(say("יש לכם אגוזים?"), d);
    expect(r.reply).toBe("אילו אגוזים מעניינים אותך?");
    expect(JSON.stringify((d.generate.mock.calls.at(-1) as any[])[0].messages)).toContain("promises to search, check or come back later");
  });
  it("★ the bot's previous line again (prod Teva: \"אפשר לכתוב את השאלה כאן?\" twice) is asked again; a short line is not judged", async () => {
    expect(repeatsPrevious("אפשר לכתוב את השאלה כאן?", "אפשר לכתוב את השאלה?")).toBe(true);
    expect(repeatsPrevious("בשמחה!", "בשמחה!")).toBe(false);
    expect(repeatsPrevious("אפשר לכתוב את המידות?", "אפשר לכתוב את השאלה?")).toBe(false);
    const at = new Date();
    H.history = [{ direction: "OUTBOUND", body: "אפשר לכתוב את השאלה?", senderName: "AI Bot", createdAt: at }, { direction: "INBOUND", body: "כן", createdAt: at }];
    const d = deps([respond({ reply: "אפשר לכתוב את השאלה כאן?" }), respond({ reply: "בטח, על מה רצית לשאול?" })], { knowledge: vi.fn(async () => "") });
    const r = await runV3Turn({ ...IN, incomingMessage: "כן" }, d);
    expect(r.reply).toBe("בטח, על מה רציתם לשאול?"); // an unknown address: the plural (Supervisor 12-15)
  });
});

describe("★ a turn with no words after a real question searches the real question (2026-11-26, replay: Teva's nuts)", () => {
  it("★ \"[Unknown message]\" after \"יש לכם אגוזים?\": the store is searched for the nuts", async () => {
    const at = new Date();
    H.history = [{ direction: "INBOUND", body: "יש לכם אגוזים ופירות יבשים?", createdAt: at }, { direction: "INBOUND", body: "[Unknown message]", createdAt: at }];
    H.conv = { channel: "WEBCHAT" };
    const d = deps([respond({ reply: "יש אגוזי מלך ושקדים." })], { knowledge: vi.fn(async () => "") });
    const queries: string[] = [];
    d.adapter = vi.fn(async (o: any) => { if (/list_products/.test(o.toolFunctionName)) queries.push(String(o.args?.query ?? "")); return { ok: true, result: [{ id: 1, name: "אגוזי מלך", price: "30", stock_status: "instock" }] }; });
    const r = await runV3Turn({ ...IN, incomingMessage: "[Unknown message]" }, d);
    expect(queries.some((q) => q.includes("אגוזים"))).toBe(true);
    expect((r.trace as any).queryFrom).toBe("last_worded_message");
  });
});

describe("★ resolve before handing over (Omer 2026-11-27: hand over only when there is truly no option)", () => {
  const lupine = () => vi.fn(async () => ({ ok: true, result: [{ id: 31, name: "קמח תורמוס מתוק", price: "29", stock_status: "instock", description: "נמכר במשקל, מחיר לק\"ג" }] }));
  it("★ prod Teva 20:57: \"קמח תורמוס\" names the obvious closest product and answers, no hand-over", async () => {
    const d = deps([
      respond({ reply: "היי, יש קמח תורמוס במשקל.", handoff: "the exact product is not in the data" }),
      respond({ reply: "היי, יש קמח תורמוס מתוק, נמכר במשקל ב-29 ₪ לק\"ג.", claims: [{ kind: "price", value: "29", sourceId: "P1" }] }, "r2"),
    ], { adapter: lupine() });
    const r = await runV3Turn(say("יש לכם קמח תורמוס?"), d);
    expect(d.generate).toHaveBeenCalledTimes(2);
    expect((d.generate.mock.calls[1] as any)[0].messages.at(-1).content).toMatch(/closest product is obviously what/);
    expect(r.reply).toMatch(/קמח תורמוס מתוק/);
    expect(r.reply).not.toContain(HAND);
    expect(r.handoff).toBeNull();
  });
  it("★ prod Smoovee: Tami 4 answered, the Dabo half searched and answered instead of a hand-over in the same reply", async () => {
    const adapter = vi.fn(async () => ({ ok: true, result: [{ id: 1, name: "משטח הזזה לתמי 4", price: "99", stock_status: "instock" }, { id: 2, name: "משטח הזזה למיקסר דאבו גדול", price: "149", stock_status: "instock" }] }));
    const d = deps([
      respond({ reply: "לתמי 4 מתאים משטח הזזה לתמי 4.", handoff: "no surface found for the Dabo mixer" }),
      respond({ reply: "לתמי 4 מתאים משטח הזזה לתמי 4, ולמיקסר הגדול של דאבו משטח הזזה למיקסר דאבו גדול.", claims: [] }, "r2"),
    ], { adapter });
    const r = await runV3Turn(say("איזה משטח מתאים לתמי 4 כשר ואיזה משטח מתאים למיקסר גדול של דאבו"), d);
    expect(r.reply).toMatch(/דאבו/);
    expect(r.reply).not.toContain(HAND);
    expect((d.generate.mock.calls[1] as any)[0].messages.at(-1).content).toMatch(/answers only part/);
  });
  it("a reply that defers to the team is asked to resolve, and the answer goes out", async () => {
    const d = deps([
      respond({ reply: "החנות בוחרת את המשטח המתאים, ולכן צריך להעביר את הבחירה לבדיקה." }),
      respond({ reply: "לבסיס של 50 על 35 מתאים משטח הזזה גדול.", claims: [] }, "r2"),
    ], { adapter: vi.fn(async () => ({ ok: true, result: [{ id: 3, name: "משטח הזזה גדול", price: "179", stock_status: "instock", description: "50 על 35" }] })) });
    const r = await runV3Turn(say("יש משטח לבר מים?"), d);
    expect(r.reply).toBe("לבסיס של 50 על 35 מתאים משטח הזזה גדול.");
    expect(r.handoff).toBeNull();
  });
  it("a reply in the wrong language is asked again, not handed over", async () => {
    const d = deps([respond({ reply: "Yes, we have it in stock." }), respond({ reply: "כן, יש לנו את זה.", claims: [] }, "r2")], { knowledge: vi.fn(async () => "") });
    const r = await runV3Turn(say("יש לכם את זה?"), d);
    expect(r.reply).toBe("כן, יש לנו את זה.");
    expect(r.handoff).toBeNull();
  });
  it("the resolve draft that still fails its check: the hand-over stands as it was", async () => {
    const d = deps([respond({ reply: "היי, יש קמח תורמוס במשקל.", handoff: "the exact product is not in the data" }), respond({ reply: "יש קמח תורמוס ב-12 ₪.", claims: [] }, "r2")], { adapter: lupine() });
    const r = await runV3Turn(say("יש לכם קמח תורמוס?"), d);
    expect((r.trace as any).resolveRound).toMatchObject({ ok: false });
    expect(r.reply).not.toMatch(/12/);
    expect(r.reply).toContain(HAND);
  });
  it("allowed reasons get no resolve round: a person asked for, an action only a person does, a binding fact", async () => {
    for (const why of ["person_requested: wants a call", "needs_human_action: refund for order 1234", "missing_fact: the black friday dates", "owner rule 1: measurements given"]) {
      const d = deps([respond({ reply: "", handoff: why })], { knowledge: vi.fn(async () => "") });
      const r = await runV3Turn(say("מה לגבי ההזמנה שלי מאתמול?"), d);
      expect(d.generate, why).toHaveBeenCalledTimes(1);
      expect(r.reply, why).toContain(HAND);
    }
  });
  it("resolvableHandoff: the codes and the fixed cases are allowed, everything else is resolved first", () => {
    expect(resolvableHandoff("the claims did not check out: x")).toBe(true);
    expect(resolvableHandoff("the reply was not in the customer's language")).toBe(true);
    expect(resolvableHandoff("what the customer asked is not stated")).toBe(true);
    expect(resolvableHandoff("person_requested: angry")).toBe(false);
    expect(resolvableHandoff("x", { damaged: true })).toBe(false);
    expect(resolvableHandoff("x", { storeDecidesHandoff: true })).toBe(false);
    expect(resolvableHandoff("x", { resolveRound: {} })).toBe(false);
    expect(resolvableHandoff(null)).toBe(false);
    expect(resolveInstruction("x")).toMatch(/resolve/);
  });
});

describe("★ the customer's photo reaches the model (2026-11-27, item D)", () => {
  it("the turn's image goes in the user message as an image part, and the trace counts it", async () => {
    const d = deps([respond({ reply: "רואים בתמונה מיקסר קנווד, מתאים לו משטח הזזה למיקסר.", claims: [] })], { knowledge: vi.fn(async () => ""), businessLanguage: async () => "he", images: vi.fn(async () => [{ type: "image_url", image_url: { url: "data:image/png;base64,AAAA", detail: "auto" } }]) });
    say("[Image]");
    H.history = [{ id: "img1", direction: "INBOUND", body: "[Image]", messageType: "image", mediaUrl: "/api/uploads/0f8fad5b-d9cb-469f-a165-70867728950e.jpg", createdAt: new Date() }];
    const r = await runV3Turn({ ...IN, incomingMessage: "[Image]" }, d);
    const user = (d.generate.mock.calls[0] as any)[0].messages.filter((m: any) => m.role === "user").at(-1);
    expect(Array.isArray(user.content)).toBe(true);
    expect(user.content.some((p: any) => p.type === "image_url" && /^data:image\/png/.test(p.image_url.url))).toBe(true);
    expect(user.content[0].text).toMatch(/attached/);
    expect((r.trace as any).images).toBe(1);
  });
  it("★ the attached photo is never also called unseen (2026-11-30, Alea: \"you cannot see it\" beside the photo, and the reply asked her to describe it)", async () => {
    const d = deps([respond({ reply: "רואים בתמונה מיקסר קנווד.", claims: [] })], { knowledge: vi.fn(async () => ""), businessLanguage: async () => "he", images: vi.fn(async () => [{ type: "image_url", image_url: { url: "data:image/png;base64,AAAA", detail: "auto" } }]) });
    H.history = [{ id: "img1", direction: "INBOUND", body: "[Image]", messageType: "image", mediaUrl: "/api/uploads/0f8fad5b-d9cb-469f-a165-70867728950e.jpg", createdAt: new Date() }];
    await runV3Turn({ ...IN, incomingMessage: "[Image]" }, d);
    // The renderer is told which photo is attached (its own line: history-fidelity.test.ts).
    const sent = JSON.stringify((d.generate.mock.calls[0] as any)[0].messages);
    expect(sent).toMatch(/\[ATTACHED img1\]/);
  });
  it("★ a photo from her last messages is attached again when the question comes a turn later", async () => {
    const images = vi.fn(async (_t: string, rows: any[]) => rows.map(() => ({ type: "image_url", image_url: { url: "data:image/png;base64,AAAA", detail: "auto" } })));
    const d = deps([respond({ reply: "זה מיקסר קנווד, יש לו משטח מתאים.", claims: [] })], { knowledge: vi.fn(async () => ""), businessLanguage: async () => "he", images: images as any });
    const t = Date.now();
    H.history = [
      { id: "img1", direction: "INBOUND", body: "[Image]", messageType: "image", mediaUrl: "/api/uploads/0f8fad5b-d9cb-469f-a165-70867728950e.jpg", createdAt: new Date(t - 60_000) },
      { id: "out1", direction: "OUTBOUND", body: "היי, במה אפשר לעזור?", createdAt: new Date(t - 50_000) },
      { id: "q1", direction: "INBOUND", body: "איזה משטח מתאים לזה?", createdAt: new Date(t) },
    ];
    const r = await runV3Turn({ ...IN, incomingMessage: "איזה משטח מתאים לזה?" }, d);
    expect((images.mock.calls[0] as any)[1].map((m: any) => m.id)).toEqual(["img1"]);
    expect((r.trace as any).imagesEarlier).toBe(1);
    expect(JSON.stringify((d.generate.mock.calls[0] as any)[0].messages)).toMatch(/\[ATTACHED img1\]/);
  });
  it("★ a new photo is the turn's only photo: the previous turn's photo does not come along (2026-12-14, test org A2)", async () => {
    const images = vi.fn(async (_t: string, rows: any[]) => rows.map(() => ({ type: "image_url", image_url: { url: "data:image/png;base64,AAAA", detail: "auto" } })));
    const d = deps([respond({ reply: "זה ג'קט אלורי בז'.", claims: [] })], { knowledge: vi.fn(async () => ""), businessLanguage: async () => "he", images: images as any });
    const t = Date.now();
    H.history = [
      { id: "img1", direction: "INBOUND", body: "מה הגקט הזה", messageType: "image", mediaUrl: "/api/uploads/0f8fad5b-d9cb-469f-a165-70867728950e.jpg", createdAt: new Date(t - 120_000) },
      { id: "out1", direction: "OUTBOUND", body: "זה בלייזר סלינה בז'.", createdAt: new Date(t - 110_000) },
      { id: "img2", direction: "INBOUND", body: "מזהה את זה?", messageType: "image", mediaUrl: "/api/uploads/1a2b3c4d-d9cb-469f-a165-70867728950e.jpg", createdAt: new Date(t) },
    ];
    const r = await runV3Turn({ ...IN, incomingMessage: "מזהה את זה?" }, d);
    expect((images.mock.calls[0] as any)[1].map((m: any) => m.id)).toEqual(["img2"]);
    expect((r.trace as any).imagesEarlier).toBeUndefined();
    const sent = JSON.stringify((d.generate.mock.calls[0] as any)[0].messages);
    expect(sent).toMatch(/\[ATTACHED img2\]/);
    expect(sent).not.toMatch(/\[ATTACHED img1\]/);
  });
  it("★ a photo that did not reach the model is logged with its reason and keeps \"cannot see\"", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const d = deps([respond({ reply: "לא הצלחתי לפתוח את התמונה, אפשר לשלוח שוב?", claims: [] })], { knowledge: vi.fn(async () => ""), businessLanguage: async () => "he", images: vi.fn(async () => ({ parts: [], attached: [], failed: [{ id: "img1", reason: "status", detail: "404" }] })) as any });
    H.history = [{ id: "img1", direction: "INBOUND", body: "[Image]", messageType: "image", mediaUrl: "/api/uploads/0f8fad5b-d9cb-469f-a165-70867728950e.jpg", createdAt: new Date() }];
    const r = await runV3Turn({ ...IN, incomingMessage: "[Image]" }, d);
    expect(warn.mock.calls.some((c) => /image not attached .*message=img1 reason=status detail=404/.test(String(c[0])))).toBe(true);
    expect((r.trace as any).imagesFailed).toEqual(["status"]);
    expect(JSON.stringify((d.generate.mock.calls[0] as any)[0].messages)).not.toMatch(/ATTACHED/);
    warn.mockRestore();
  });
  it("no image: the user message is text as before", async () => {
    const d = deps([respond({ reply: "היי, במה אפשר לעזור?" })], { images: vi.fn(async () => []) });
    await runV3Turn(say("היי"), d);
    expect(typeof (d.generate.mock.calls[0] as any)[0].messages.at(-1).content).toBe("string");
  });
  it("the prompt: a photo of damage is described, never judged; no refund or replacement promise", () => {
    const p = buildV3Prefix({ agent: { name: "Noa", role: "sales" }, company: { organizationName: "X" }, locale: "he", skills: [], channel: "WHATSAPP" } as any);
    expect(p).toMatch(/A photo of damage or a fault: describe what you see without judging it, never say it is a defect/);
  });
});

describe("★ never commits the business on a claim (item D)", () => {
  it("commitsOnClaim: a defect confirmed or a refund / replacement / repair promised; describing is fine", () => {
    for (const t of ["זה פגם בייצור.", "נחליף לך את המוצר.", "תקבלי החזר מלא.", "We will refund you.", "It is defective."]) expect(commitsOnClaim(t), t).toBe(true);
    for (const t of ["רואים בתמונה סדק בצד הימני של המכסה.", "מה מספר ההזמנה?", "מדיניות ההחזרות שלנו היא 14 יום."]) expect(commitsOnClaim(t), t).toBe(false);
  });
  it("a reply that promises a replacement is asked again", async () => {
    const d = deps([respond({ reply: "רואים סדק, נחליף לך את המוצר." }), respond({ reply: "רואים בתמונה סדק במכסה. מה מספר ההזמנה?", claims: [] }, "r2")], { knowledge: vi.fn(async () => "") });
    const r = await runV3Turn(say("הגיע לי שבור"), d);
    expect((d.generate.mock.calls[1] as any)[0].messages.at(-1).content).toMatch(/never decide that/);
    expect(r.reply).not.toMatch(/נחליף/);
  });
});

describe("★ continue on WhatsApp, the employee's tool (2026-11-27, item E)", () => {
  const agentOn = { interactiveMessages: { whatsappContinue: { enabled: true, when: "visitor_asks" } } };
  const toolNames = (d: any) => ((d.generate.mock.calls[0] as any)[0].tools ?? []).map((t: any) => t.function?.name);
  it("offered on a website chat with the setting on and the workspace able; the call sends with her message as consent", async () => {
    H.conv = { channel: "WEBCHAT", channelAccountId: "web1" };
    H.agent = agentOn;
    const send = vi.fn(async () => ({ outcome: "sent" as const, digits: "972501234567", channelAccountId: "wa1" }));
    const d = deps([toolCall("continue_on_whatsapp", { phone: "050-1234567" }), respond({ reply: "שלחתי לך הודעה בוואטסאפ, נמשיך שם.", claims: [{ kind: "action", value: "sent", sourceId: "T1" }] }, "r2")], { whatsappAvailable: vi.fn(async () => ({ ok: true })), continueOnWhatsapp: send });
    const r = await runV3Turn(say("כן, המספר שלי 050-1234567"), d);
    expect(toolNames(d)).toContain("continue_on_whatsapp");
    expect(send).toHaveBeenCalledTimes(1);
    expect((send.mock.calls[0] as any)[0]).toMatchObject({ tenantId: "t1", phone: "050-1234567", consentText: "כן, המספר שלי 050-1234567" });
    expect((r.trace as any).whatsappContinue).toBe("sent");
    expect(d.runTools).not.toHaveBeenCalled();
  });
  it("not offered: the setting off, another channel, or the workspace unable", async () => {
    for (const [conv, agent, ok] of [[{ channel: "WEBCHAT" }, { interactiveMessages: {} }, true], [{ channel: "WHATSAPP" }, agentOn, true], [{ channel: "WEBCHAT" }, agentOn, false]] as any[]) {
      H.conv = conv; H.agent = agent;
      const d = deps([respond({ reply: "היי, במה אפשר לעזור?" })], { whatsappAvailable: vi.fn(async () => ({ ok })) });
      await runV3Turn(say("היי"), d);
      expect(toolNames(d)).not.toContain("continue_on_whatsapp");
    }
  });
});

describe("★ the ed1ccafe replay (2026-11-27): the round runs on a real turn's clock; style never hands over", () => {
  it("★ a turn already 12 s in (its budget spent on the re-ask) still gets the resolve round", async () => {
    let off = 0;
    const lupine = vi.fn(async () => ({ ok: true, result: [{ id: 31, name: "קמח תורמוס מתוק", price: "29", stock_status: "instock" }] }));
    const d = deps([
      respond({ reply: "היי, יש קמח תורמוס במשקל.", handoff: "the exact product is not in the data" }),
      respond({ reply: "היי, יש קמח תורמוס מתוק, 29 ₪ לק\"ג.", claims: [{ kind: "price", value: "29", sourceId: "P1" }] }, "r2"),
    ], { adapter: lupine, now: () => Date.now() + off });
    const gen = d.generate;
    d.generate = vi.fn(async (...a: any[]) => { const r = await (gen as any)(...a); off += 12_000; return r; }) as any;
    const r = await runV3Turn(say("יש לכם קמח תורמוס?"), d);
    expect((r.trace as any).resolveRound).toMatchObject({ ok: true });
    expect(r.reply).not.toContain(HAND);
  });
  it("★ a greeting whose drafts fail on style twice gets the fixed short line, not the hand-over line", async () => {
    const d = deps([respond({ reply: "היי! מה אפשר לעזור?" }), respond({ reply: "שלום! איך אפשר לעזור?" }, "r2"), respond({ reply: "שלום! איך אפשר לעזור?" }, "r3")], { knowledge: vi.fn(async () => "") });
    const r = await runV3Turn(say("היי"), d);
    expect(r.reply).not.toContain(HAND);
    expect(r.handoff).toBeNull();
  });
  it("styleOnlyFailure: style lines and soft voice checks only; any fact or claim is not", () => {
    expect(styleOnlyFailure({ failed: [{ reason: "style: banned phrase (\"מה אפשר לעזור\")" }, { reason: "style: gendered address (\"תרצה\")" }] })).toBe(true);
    expect(styleOnlyFailure({ failed: [{ reason: "style: source leak" }, { reason: "the reply states a size it did not declare as a claim" }] })).toBe(false);
    expect(styleOnlyFailure({ failed: [{ reason: "x", claim: { kind: "price" } }] })).toBe(false);
    expect(styleOnlyFailure({ failed: [] })).toBe(false);
  });
  it("missing_fact: binding (price, policy, date, stock) stands; not binding (origin, which shade) is resolved first", () => {
    for (const b of ["missing_fact: the price of the kit's large variant", "missing_fact: return policy for sale items", "missing_fact: the black friday dates", "missing_fact: opening hours on Friday", "missing_fact: מחיר הערכה"]) {
      expect(bindingMissingFact(b), b).toBe(true);
      expect(resolvableHandoff(b), b).toBe(false);
    }
    for (const n of ["missing_fact: country of origin of the maple syrup", "missing_fact: whether Pensticks suit the eye area", "missing_fact: which Opal shade is which"]) {
      expect(bindingMissingFact(n), n).toBe(false);
      expect(resolvableHandoff(n), n).toBe(true);
    }
  });
  it("asking again for the measurements she gave is resolved; the store picking the fit stands", () => {
    expect(resolvableHandoff("the reply asked again for the measurements the customer just gave", { reaskedGiven: true })).toBe(true);
    expect(resolvableHandoff("the business picks the fit from the measurements, and the customer gave them", { storeDecidesHandoff: true })).toBe(false);
  });
  it("maskPhones: a phone number keeps its last two digits; short numbers stay", () => {
    expect(maskPhones("missing_fact: call back 050-123-4567 about order 1234")).toBe("missing_fact: call back ***67 about order 1234");
    expect(maskPhones("+972 50 123 4567")).toBe("***67");
    expect(maskPhones("size 40x23, 12 ₪")).toBe("size 40x23, 12 ₪");
  });
});

describe("★ the ed1ccafe replay, engine paths", () => {
  it("★ an answer that fails on style twice (gendered address) is sent without the failing sentence, not handed over", async () => {
    const draft = { reply: "כן, יש לנו משטח הזזה שמתאים לבסיס כזה. תרצה שאשלח קישור?" };
    const d = deps([respond(draft), respond(draft, "r2"), respond(draft, "r3")], { knowledge: vi.fn(async () => "") });
    const r = await runV3Turn(say("יש לכם משטח הזזה לבסיס של מיקסר?"), d);
    expect(r.reply).not.toContain(HAND);
    expect(r.reply).not.toMatch(/תרצה/);
  });
  it("★ asking again for the measurements she just gave is resolved, not handed over", async () => {
    const at = new Date();
    H.history = [{ direction: "INBOUND", body: "יש משטח למיקסר?", createdAt: at }, { direction: "OUTBOUND", body: "מה רוחב ועומק בסיס המכשיר?", senderName: "Noa", createdAt: at }, { direction: "INBOUND", body: "38*38", createdAt: at }];
    const d = deps([respond({ reply: "הבסיס הוא 38×38 ס״מ?" }), respond({ reply: "למידות 38 על 38 מתאים משטח הזזה.", claims: [] }, "r2")], { knowledge: vi.fn(async () => "") });
    const r = await runV3Turn({ ...IN, incomingMessage: "38*38" }, d);
    expect((r.trace as any).resolveRound).toBeTruthy();
    expect(r.reply).toBe("למידות 38 על 38 מתאים משטח הזזה.");
  });
});

describe("★ the ed1ccafe replay, the short opener and the audit", () => {
  it("★ an opener that fails on a banned phrase twice: the fixed short line, never the bare hand-over line", async () => {
    const d = deps([respond({ reply: "היי! מה אפשר לעזור?" }), respond({ reply: "היי! איך אפשר לעזור?" }, "r2"), respond({ reply: "היי! איך אפשר לעזור?" }, "r3")], { knowledge: vi.fn(async () => "") });
    const r = await runV3Turn(say("היי, יש לי שאלה"), d);
    expect(r.reply).not.toContain(HAND);
    expect(r.handoff).toBeNull();
  });
  it("the audit keeps no customer's phone number in a hand-over reason", async () => {
    const d = deps([respond({ reply: "", handoff: "person_requested: call her at 050-123-4567" })], { knowledge: vi.fn(async () => "") });
    const r = await runV3Turn(say("מה עם ההזמנה שלי?"), d);
    expect(r.handoff).toBeTruthy();
    expect(d.audit).toHaveBeenCalled();
    const meta = JSON.stringify((d.audit.mock.calls.at(-1) as any)?.[0]?.metadata ?? {});
    expect(meta).toMatch(/\*\*\*67/);
    expect(meta).not.toMatch(/123-4567|1234567/);
  });
});

describe("★ the c8c00fd3 replay (2026-11-27)", () => {
  it("★ #4 a checked draft that asks again for the measurements: the answer goes, the question and the hand-over do not", async () => {
    const at = new Date();
    H.history = [{ direction: "INBOUND", body: "יש משטח למיקסר?", createdAt: at }, { direction: "OUTBOUND", body: "מה רוחב ועומק בסיס המכשיר?", senderName: "Noa", createdAt: at }, { direction: "INBOUND", body: "38*38", createdAt: at }];
    const d = deps([respond({ reply: "הבסיס הוא 38×38 ס״מ?" }), respond({ reply: "לבסיס של 38 על 38 מתאים משטח הזזה גדול. מה רוחב הבסיס?", claims: [] }, "r2")], { knowledge: vi.fn(async () => "") });
    const r = await runV3Turn({ ...IN, incomingMessage: "38*38" }, d);
    expect(r.reply).toBe("לבסיס של 38 על 38 מתאים משטח הזזה גדול.");
    expect(r.handoff).toBeNull();
    expect((r.trace as any).resolveRound).toMatchObject({ ok: true });
  });
  it("★ #3 the round's draft with only a style failure (gendered) is sent without that sentence", async () => {
    const lupine = vi.fn(async () => ({ ok: true, result: [{ id: 31, name: "קמח תורמוס מתוק", price: "29", stock_status: "instock" }] }));
    const d = deps([
      respond({ reply: "יש קמח תורמוס במשקל.", handoff: "the exact product is not in the data" }),
      respond({ reply: "יש קמח תורמוס מתוק ב-29 ₪. תרצה להזמין?", claims: [{ kind: "price", value: "29", sourceId: "P1" }] }, "r2"),
    ], { adapter: lupine });
    const r = await runV3Turn(say("יש לכם קמח תורמוס?"), d);
    // Since 2026-12-03 (b8ad replay) a gendered address is made neutral in code, not cut: the question stays.
    expect(r.reply).toBe("יש קמח תורמוס מתוק ב-29 ₪. תרצו להזמין?");
    expect((r.trace as any).addressFixed).toBeGreaterThanOrEqual(1);
  });
  it("why a hand-over had no round: an allowed reason says so", async () => {
    const d = deps([respond({ reply: "", handoff: "person_requested: wants a call" })], { knowledge: vi.fn(async () => "") });
    const r = await runV3Turn(say("מה עם ההזמנה שלי מאתמול?"), d);
    expect((r.trace as any).resolveSkipped).toBe("allowed");
  });
  it("allowedHandoffReason: codes, binding facts and the fixed cases stand; the rest goes after a checked draft", () => {
    expect(allowedHandoffReason("person_requested: x")).toBe(true);
    expect(allowedHandoffReason("missing_fact: the price of the kit")).toBe(true);
    expect(allowedHandoffReason("missing_fact: country of origin")).toBe(false);
    expect(allowedHandoffReason("the reply asked again for the measurements the customer just gave", { reaskedGiven: true })).toBe(false);
    expect(allowedHandoffReason("x", { transferHandoff: true })).toBe(true);
    expect(allowedHandoffReason("x", { storeDecidesHandoff: true })).toBe(true);
  });
  it("names: the customer's name never stays in a hand-over reason; other words do", () => {
    expect(maskPersonal("person_requested: דנה כהן wants a call at 050-123-4567", ["דנה כהן", "דנה", "כהן"])).toBe("person_requested: the customer wants a call at ***67");
    expect(maskPersonal("person_requested: Dana wants Danish butter", ["Dana"])).toBe("person_requested: the customer wants Danish butter");
  });
  it("the audit: the conversation's customer name is masked in the reason", async () => {
    H.conv = { customerName: "דנה כהן" };
    const d = deps([respond({ reply: "", handoff: "person_requested: דנה wants a call" })], { knowledge: vi.fn(async () => "") });
    await runV3Turn(say("מה עם ההזמנה שלי מאתמול?"), d);
    const meta = JSON.stringify((d.audit.mock.calls.at(-1) as any)?.[0]?.metadata ?? {});
    expect(meta).not.toMatch(/דנה/);
    expect(meta).toMatch(/the customer wants a call/);
  });
});

describe("★ the product in play across turns (2026-11-28, prod, Teva ..825d33: lupin flour named, no card; price, then \"where\" handed over)", () => {
  const LUPIN = { id: 1141, name: "קמח תורמוס במשקל", price: "29", stock_status: "instock", permalink: "https://teva.example.co.il/product/lupin-flour/", slug: "lupin-flour", description: "קמח תורמוס טחון" };
  const OTHERS = [
    { id: 1201, name: "קמח כוסמין במשקל", price: "18", permalink: "https://teva.example.co.il/product/spelt/", slug: "spelt" },
    { id: 1202, name: "קמח חומוס במשקל", price: "16", permalink: "https://teva.example.co.il/product/chickpea/", slug: "chickpea" },
    { id: 1203, name: "תורמוס מבושל", price: "12", permalink: "https://teva.example.co.il/product/lupin/", slug: "lupin" },
    { id: 1204, name: "פתיתי תורמוס", price: "22", permalink: "https://teva.example.co.il/product/flakes/", slug: "flakes" },
    { id: 1205, name: "קמח תורמוס אורגני 500 גרם", price: "34", permalink: "https://teva.example.co.il/product/organic/", slug: "organic" },
  ];
  const HOSTS = new Set(["teva.example.co.il"]);
  function cardTurn() {
    const staged: any[] = [];
    const sendShopifyProducts = vi.fn(async ({ products }: any) => { staged.length = 0; staged.push({ messageType: "woo_product", body: String(products[0]?.productId ?? ""), metadata: { source: "ai_bot", commerce: { kind: "woo_commerce", products } } }); return { ok: true }; });
    return { staged, sendShopifyProducts };
  }
  /** One turn on the web chat; the state the last turn saved is the next turn's. */
  async function turn(ask: string, reply: any, listed: any[], again?: any) {
    if (H.saved.length) H.state = H.saved.at(-1);
    H.conv = { channel: "WEBCHAT" };
    const t = cardTurn();
    const adapter = vi.fn(async (o: any) => o.toolFunctionName === "woocommerce.get_product" ? { ok: true, result: String(o.args?.product_id) === "1141" ? LUPIN : null }
      : /list_products/.test(o.toolFunctionName) ? { ok: true, result: listed } : { ok: true, result: [] });
    const d = deps([respond(reply), ...(again ? [respond(again, "r2")] : [])], { adapter, productTurn: vi.fn(async () => t), storeHosts: vi.fn(async () => HOSTS), catalogue: vi.fn(() => null), readCatalogue: vi.fn(async () => null), storeNames: vi.fn(async () => ["קמחים", "קטניות", "קמח תורמוס במשקל", "תורמוס מבושל"]), knowledge: vi.fn(async () => "") });
    const r = await runV3Turn(say(ask), d);
    return { r, t, adapter };
  }
  const cardIds = (t: any) => (t.sendShopifyProducts.mock.calls.at(-1)?.[0]?.products ?? []).map((p: any) => p.productId);

  it("★ ask -> price -> where: a card each turn, the price beside it, the link answered, no hand-over", async () => {
    // 1. The model's own words for the product ("לבן מתוק" is not in its data), the title's words across a comma: one
    //    re-ask with its own name; the answer names it, and its card goes.
    const t1 = await turn("יש קמח תורמוס ?", { reply: "כן - קמח תורמוס לבן מתוק, במשקל.", claims: [] }, [LUPIN, ...OTHERS], { reply: "כן - קמח תורמוס במשקל.", claims: [] });
    expect(t1.r.trace.handoffWhy).toBeNull();
    expect(cardIds(t1.t)).toEqual(["1141"]);
    expect((H.saved.at(-1) as any).offeredItems.map((o: any) => o.ref)).toContain("1141");

    // 2. "מה המחיר ?": the product in focus is read by its id and searched by its name, not by "המחיר".
    const t2 = await turn("מה המחיר ?", { reply: "29 ש״ח לקילו.", claims: [{ kind: "price", value: "29", sourceId: "P1" }] }, []);
    expect(t2.adapter.mock.calls.find((c: any) => c[0].toolFunctionName === "woocommerce.get_product")?.[0].args).toMatchObject({ product_id: "1141" });
    const q2 = String(t2.adapter.mock.calls.find((c: any) => /list_products/.test(c[0].toolFunctionName))?.[0].args?.query ?? "");
    expect(q2).toMatch(/תורמוס/);
    expect(q2).not.toMatch(/המחיר/);
    expect((t2.r.trace as any).focusAsk).toBe(true);
    expect(t2.r.trace.handoffWhy).toBeNull();
    expect(cardIds(t2.t)).toEqual(["1141"]);

    // 3. "איפה המוצר ?": still the lupin flour, its page in the context, and its card.
    const t3 = await turn("איפה המוצר ?", { reply: "אפשר להזמין אותו באתר, בכרטיס כאן למטה.", claims: [] }, []);
    expect(t3.adapter.mock.calls.find((c: any) => c[0].toolFunctionName === "woocommerce.get_product")?.[0].args).toMatchObject({ product_id: "1141" });
    expect(JSON.stringify(t3.adapter.mock.calls)).not.toMatch(/איפה המוצר/);
    expect(t3.r.trace.handoffWhy).toBeNull();
    expect(cardIds(t3.t)).toEqual(["1141"]);
    expect((t3.r.trace as any).productCards).toMatchObject({ staged: 1, focusKept: true });
  });

  it("★ one product seen, the reply names nothing and answers: it is in play for the next turn", async () => {
    await turn("יש קמח תורמוס ?", { reply: "כן, יש לנו.", claims: [] }, [LUPIN]);
    expect((H.saved.at(-1) as any).offeredItems.map((o: any) => o.ref)).toEqual(["1141"]);
    const t2 = await turn("מה המחיר ?", { reply: "29 ש״ח לקילו.", claims: [{ kind: "price", value: "29", sourceId: "P1" }] }, []);
    expect((t2.r.trace as any).focusAsk).toBe(true);
    expect(cardIds(t2.t)).toEqual(["1141"]);
  });
  it("two seen and none named, or one seen and not known: nothing is put in play", async () => {
    await turn("יש קמח ?", { reply: "כן, יש לנו כמה.", claims: [] }, [LUPIN, OTHERS[0]]);
    expect((H.saved.at(-1) as any).offeredItems).toEqual([]);
    H.saved = [];
    H.state = { stage: null, intent: null, facts: {}, offeredItems: [], pending: [], activeSkill: null, summary: null, summaryUpTo: null, turnCount: 0 };
    await turn("יש קמח תורמוס אורגני ?", { reply: "זה לא מצוין אצלי.", claims: [] }, [LUPIN]);
    expect((H.saved.at(-1) as any).offeredItems ?? []).toEqual([]);
  });
  it("a focus title no longer among the shown products falls back to the last shown, not to none", async () => {
    H.saved = [{ ...H.state, facts: { "_v3.focus": "קמח תורמוס לבן מתוק" }, offeredItems: [{ ref: "1141", title: "קמח תורמוס במשקל" }] }];
    const t = await turn("מה המחיר ?", { reply: "29 ש״ח לקילו.", claims: [{ kind: "price", value: "29", sourceId: "P1" }] }, []);
    expect(t.adapter.mock.calls.find((c: any) => c[0].toolFunctionName === "woocommerce.get_product")?.[0].args).toMatchObject({ product_id: "1141" });
    expect(cardIds(t.t)).toEqual(["1141"]);
  });
  it("a follow-up that names another of the store's products is searched by its words, and no focus card", async () => {
    await turn("יש קמח תורמוס ?", { reply: "כן - קמח תורמוס לבן מתוק, במשקל.", claims: [] }, [LUPIN, ...OTHERS]);
    const t = await turn("מה המחיר של קמחים אחרים?", { reply: "יש קמח כוסמין במשקל ב-18 ש״ח.", claims: [{ kind: "price", value: "18", sourceId: "P2" }] }, [OTHERS[0]]);
    expect((t.r.trace as any).focusAsk).toBeUndefined();
    expect(cardIds(t.t)).toEqual(["1201"]);
  });
});

describe("★ namedByHead / namedInReply (2026-11-28, Teva)", () => {
  const P = (ref: string, title: string) => ({ ref, title });
  const POOL = [P("1", "קמח תורמוס במשקל"), P("2", "קמח כוסמין במשקל"), P("3", "תורמוס מבושל"), P("4", "קמח תורמוס"), P("5", "פתיתי תורמוס")];
  it("the head's words said in the model's own order and words, across a comma", async () => {
    const { namedByHead, namedInReply } = await import("../services/reply-engine/v3/cards");
    expect(namedByHead("כן - קמח תורמוס לבן מתוק, במשקל.", POOL).map((x) => x.p.ref)).toEqual(["1"]);
    // Beside a two-word "קמח תורמוס" listing too: the longer head said whole is the one named.
    expect(namedInReply("כן - קמח תורמוס לבן מתוק, במשקל.", POOL).map((p) => p.ref)).toEqual(["1"]);
    const { pickCards } = await import("../services/reply-engine/v3/cards");
    expect(pickCards({ reply: "כן - קמח תורמוס לבן מתוק, במשקל.", shown: POOL, claims: [], sources: new Map(), hosts: new Set() }).refs).toEqual([{ productId: "1" }]);
  });
  it("two listings with the same head: none", async () => {
    const { namedByHead } = await import("../services/reply-engine/v3/cards");
    expect(namedByHead("קמח תורמוס במשקל", [...POOL, P("9", "קמח תורמוס במשקל - 1 ק\"ג")]).map((x) => x.p.ref)).toEqual([]);
  });
  it("the shorter head inside a longer named one is not named beside it; alone it is", async () => {
    const { namedByHead } = await import("../services/reply-engine/v3/cards");
    expect(namedByHead("יש קמח תורמוס", POOL).map((x) => x.p.ref)).toEqual(["4"]);
  });
  it("a clause that sets it aside names nothing; one word of a two-word head names nothing", async () => {
    const { namedByHead } = await import("../services/reply-engine/v3/cards");
    expect(namedByHead("זה לא קמח תורמוס במשקל", POOL)).toEqual([]);
    expect(namedByHead("יש לנו תורמוס", POOL)).toEqual([]);
  });
  it("a long head one word short: named only when nothing is said whole and the near ones share their head", async () => {
    const { namedByHead } = await import("../services/reply-engine/v3/cards");
    const L = [P("a", "קמח תורמוס לבן מתוק אורגני"), P("b", "קמח תורמוס לבן מר אורגני")];
    expect(namedByHead("קמח תורמוס לבן מתוק", L).map((x) => x.p.ref)).toEqual(["a"]);
    expect(namedByHead("קמח תורמוס לבן אורגני", L)).toEqual([]);
  });
});

describe("★ a product named with words its data does not have (2026-11-28, prod, Teva: \"קמח תורמוס לבן מתוק\" for \"קמח תורמוס במשקל\")", () => {
  const LUPIN = { id: "P1", kind: "product" as const, text: JSON.stringify({ id: 1141, name: "קמח תורמוס במשקל", price: "29", description: "קמח תורמוס טחון, נמכר במשקל" }) };
  const run = (reply: string, extra: any[] = []) => verifyTurn({ reply, claims: [], sources: new Map([["P1", LUPIN], ...extra.map((x) => [x.id, x] as [string, any])]), handoff: false });
  const added = (v: any) => v.failed.map((f: any) => f.reason).filter((r: string) => r.startsWith("names a product with words"));
  it("★ the prod reply fails once, giving the product's own name", () => {
    const r = added(run("כן - קמח תורמוס לבן מתוק, במשקל."));
    expect(r).toHaveLength(1);
    expect(r[0]).toContain("לבן מתוק");
    expect(r[0]).toContain("\"קמח תורמוס במשקל\"");
  });
  it("its own name, or a word its data has, passes", () => {
    expect(added(run("כן - קמח תורמוס במשקל."))).toEqual([]);
    expect(added(run("כן, קמח תורמוס טחון במשקל."))).toEqual([]);
  });
  it("a word the knowledge has passes; another product's data never counts", () => {
    const K = { id: "K1", kind: "knowledge", text: "קמח תורמוס לבן מתוק, טחון אצלנו" };
    expect(added(run("כן - קמח תורמוס לבן מתוק, במשקל.", [K]))).toEqual([]);
    const OTHER = { id: "P2", kind: "product", text: JSON.stringify({ name: "תורמוס לבן מתוק מבושל" }) };
    expect(added(run("כן - קמח תורמוס לבן מתוק, במשקל.", [OTHER]))).toHaveLength(1);
  });
  it("two products side by side: neither borrows the other's words", () => {
    const A = { id: "P1", kind: "product" as const, text: JSON.stringify({ name: "סמובי אלכסה" }) };
    const B = { id: "P2", kind: "product" as const, text: JSON.stringify({ name: "סמובי אדם" }) };
    const v = verifyTurn({ reply: "יש סמובי אלכסה וסמובי אדם.", claims: [], sources: new Map([["P1", A], ["P2", B]]), handoff: false });
    expect(added(v)).toEqual([]);
  });
  it("a word that says something of it is not added to its name (\"הבובון עשוי קטיפה\")", () => {
    const BUBON = { id: "P1", kind: "product" as const, text: JSON.stringify({ name: "בובון קטיפה", description: "בובון קטיפה עם רצועות גמישות" }) };
    expect(added(verifyTurn({ reply: "הבובון עשוי קטיפה עם רצועות גמישות.", claims: [], sources: new Map([["P1", BUBON]]), handoff: false }))).toEqual([]);
  });
  it("the card still goes when the re-ask did not mend it: the model's words, the real product's card", async () => {
    const { pickCards } = await import("../services/reply-engine/v3/cards");
    expect(pickCards({ reply: "כן - קמח תורמוס לבן מתוק, במשקל.", shown: [{ ref: "1141", title: "קמח תורמוס במשקל" }], claims: [], sources: new Map(), hosts: new Set() }).refs).toEqual([{ productId: "1141" }]);
  });
  it("it is a style-class failure: a re-ask, never a hand-over on its own", () => {
    expect(styleOnlyFailure(run("כן - קמח תורמוס לבן מתוק, במשקל."))).toBe(true);
  });
});

describe("★ product links (2026-11-28, prod replay, chanivainberger: a claim with a link cut mid-escape, \"%d7a7\", handed over)", () => {
  const ENC = "https://chanivainberger.co.il/product/%d7%a7%d7%a8%d7%95%d7%9f-%d7%a2%d7%99%d7%a0%d7%99%d7%99%d7%9d/";
  const DEC = "https://chanivainberger.co.il/product/קרון-עיניים/";
  it("the context gives a product's link whole and decoded, past the 400-character cut", async () => {
    const { readableLink } = await import("../services/reply-engine/v3/prefetch");
    const long = `${ENC}${"%d7%90".repeat(80)}/`;
    expect(long.length).toBeGreaterThan(400);
    const r = readableLink(long);
    expect(r.startsWith(DEC.slice(0, -1))).toBe(true);
    expect(r.endsWith("/")).toBe(true);
    expect(readableLink("https://x.co/%E0%A4%A")).toBe("https://x.co/%E0%A4%A");
  });
  it("★ a claim's link matches its source decoded or escaped, either side; a label word beside it is fine", () => {
    const src = (url: string) => new Map([["T1", { id: "T1", kind: "tool" as const, text: `woocommerce.get_product ok {"permalink":"${url}","name":"קרון עיניים"}` }]]);
    for (const [said, has] of [[DEC, ENC], [ENC, DEC], [ENC, ENC], [DEC.replace("https://", "https://www."), ENC]]) {
      const v = verifyTurn({ reply: `הנה: ${said}`, claims: [{ kind: "fact", value: `קישור: ${said}`, sourceId: "T1" }], sources: src(has), handoff: false });
      expect(v.failed, `${said} vs ${has}`).toEqual([]);
    }
  });
  it("a link the source does not have, or one cut mid-escape, still fails", () => {
    const sources = new Map([["T1", { id: "T1", kind: "tool" as const, text: `{"permalink":"${ENC}"}` }]]);
    const cut = "https://chanivainberger.co.il/product/%d7a7%d7%a8";
    // The claim fails, and the link itself is one no source gives.
    expect(verifyTurn({ reply: `הנה: ${cut}`, claims: [{ kind: "fact", value: `קישור: ${cut}`, sourceId: "T1" }], sources, handoff: false }).failed).toHaveLength(2);
  });
  it("the reply's non-ASCII link goes out encoded; an ASCII one and the text are as written", async () => {
    const { encodedLinks } = await import("../services/reply-engine/v3/engine");
    expect(encodedLinks(`הנה הקישור: ${DEC}.`)).toBe(`הנה הקישור: ${ENC.replace(/%[0-9a-f]{2}/g, (m) => m.toUpperCase())}.`);
    expect(encodedLinks(`ראו ${ENC}`)).toBe(`ראו ${ENC}`);
    expect(encodedLinks("אין קישור כאן")).toBe("אין קישור כאן");
  });
});

describe("★ no greeting again mid-conversation (2026-11-28, prod, Alea: \"שלום :)\" twice in two minutes)", () => {
  it("the opener goes when we wrote within 12 hours; nothing is added; a greeting alone stays", async () => {
    const { withoutRepeatedGreeting } = await import("../services/reply-engine/v3/engine");
    const now = Date.parse("2026-11-28T15:23:00Z");
    const ours = [{ direction: "INBOUND", createdAt: "2026-11-28T15:21:00Z" }, { direction: "OUTBOUND", createdAt: "2026-11-28T15:21:10Z" }];
    expect(withoutRepeatedGreeting("שלום :) מה תרצו לדעת לגבי ההזמנה?", ours, now)).toBe("מה תרצו לדעת לגבי ההזמנה?");
    expect(withoutRepeatedGreeting("שלום :) מה תרצו לדעת על האתר? 👋", ours, now)).toBe("מה תרצו לדעת על האתר? 👋");
    expect(withoutRepeatedGreeting("היי! המשלוח יוצא מחר.", ours, now)).toBe("המשלוח יוצא מחר.");
    expect(withoutRepeatedGreeting("היי!", ours, now)).toBe("היי!");
    expect(withoutRepeatedGreeting("המשלוח יוצא מחר.", ours, now)).toBe("המשלוח יוצא מחר.");
  });
  it("our first reply, or the first in over 12 hours, keeps its greeting", async () => {
    const { withoutRepeatedGreeting } = await import("../services/reply-engine/v3/engine");
    const now = Date.parse("2026-11-28T15:23:00Z");
    expect(withoutRepeatedGreeting("היי, איך אפשר לעזור?", [{ direction: "INBOUND", createdAt: "2026-11-28T15:21:00Z" }], now)).toBe("היי, איך אפשר לעזור?");
    expect(withoutRepeatedGreeting("היי, איך אפשר לעזור?", [{ direction: "OUTBOUND", createdAt: "2026-11-27T01:00:00Z" }], now)).toBe("היי, איך אפשר לעזור?");
  });
  it("★ on the turn: the second greeting does not go out", async () => {
    H.history = [
      { direction: "INBOUND", body: "היי", createdAt: new Date(Date.now() - 120_000) },
      { direction: "OUTBOUND", body: "היי, איך אפשר לעזור?", createdAt: new Date(Date.now() - 110_000) },
      { direction: "INBOUND", body: "מה עם ההזמנה שלי", createdAt: new Date() },
    ];
    const r = await runV3Turn({ ...IN, incomingMessage: "מה עם ההזמנה שלי" }, deps([respond({ reply: "שלום :) מה מספר ההזמנה?" })]));
    expect(r.reply).toBe("מה מספר ההזמנה?");
  });
});

describe("★ a count from one search (2026-11-28, prod, Amazonas: \"שני חרדונים\", then \"לפחות שישה... קודם הוזכרו רק שני\")", () => {
  const P = new Map<string, any>([["P1", { id: "P1", kind: "product", text: JSON.stringify({ name: "חרדון מזוקן" }) }], ["P2", { id: "P2", kind: "product", text: JSON.stringify({ name: "חרדון מזוקן צעיר" }) }]]);
  const why = (reply: string, sources = P) => verifyTurn({ reply, claims: [], sources, handoff: false }).failed.map((f: any) => f.reason).filter((r: string) => r.startsWith("counts the store's products"));
  it("★ a bare count of the store's products is re-asked, style-class", () => {
    expect(why("יש שני חרדונים מזוקנים במלאי האתר.").length + 0).toBe(1);
    expect(why("יש לנו רק 3 דגמים.")).toHaveLength(1);
    expect(why("We have two models.")).toHaveLength(1);
    expect(styleOnlyFailure({ failed: [{ reason: why("יש לנו רק 3 דגמים.")[0] }] })).toBe(true);
  });
  it("hedged, not about products, from the knowledge, or with no products read: passes", () => {
    expect(why("יש לפחות שני חרדונים.")).toEqual([]);
    expect(why("יש למשל שני חרדונים: חרדון מזוקן וחרדון מזוקן צעיר.")).toEqual([]);
    expect(why("יש שני חרדונים, למשל חרדון מזוקן צעיר.")).toEqual([]);
    expect(why("יש שתי אפשרויות: משלוח או איסוף.")).toEqual([]);
    expect(why("יש שלושה סניפים.", new Map([...P, ["K1", { id: "K1", kind: "knowledge", text: "יש לנו שלושה סניפים בצפון" }]]))).toEqual([]);
    expect(why("יש שני חרדונים.", new Map())).toEqual([]);
  });
});

describe("★ a size the customer gave (2026-11-28, prod replay: \"120 ס״מ רוחב\" with sourceId customer handed over)", () => {
  const none = new Map<string, any>();
  it("★ declared from her words, said back as hers: verified", () => {
    const v = verifyTurn({ reply: "לשולחן ברוחב 120 ס״מ מתאימה מפה של 140 ס״מ.", claims: [{ kind: "size", value: "120 ס״מ רוחב", sourceId: "customer" }, { kind: "size", value: "140", sourceId: "P1" }], sources: new Map([["P1", { id: "P1", kind: "product", text: JSON.stringify({ name: "מפה 140 ס\"מ" }) }]]), handoff: false, customerSaid: "השולחן שלי ברוחב 120 ס\"מ" });
    expect(v.failed).toEqual([]);
  });
  it("her measure in metres or millimetres, said back in centimetres", async () => {
    const { customerNumbers } = await import("../services/reply-engine/v3/verify");
    expect([...customerNumbers("השולחן 1.20 מטר")]).toEqual(expect.arrayContaining(["1.2", "120"]));
    expect([...customerNumbers("רוחב 800 מ\"מ")]).toEqual(expect.arrayContaining(["800", "80"]));
    expect(verifyTurn({ reply: "לשולחן של 120 ס״מ, כדאי לבחור מפה גדולה יותר.", claims: [{ kind: "size", value: "120 ס״מ", sourceId: "customer" }], sources: none, handoff: false, customerSaid: "השולחן 1.20 מטר" }).failed).toEqual([]);
  });
  it("a number she did not give, or the store's offer in her size, still fails", () => {
    expect(verifyTurn({ reply: "לשולחן של 130 ס״מ.", claims: [{ kind: "size", value: "130 ס״מ", sourceId: "customer" }], sources: none, handoff: false, customerSaid: "120 ס\"מ" }).failed).toHaveLength(1);
    expect(verifyTurn({ reply: "יש לנו מפה ברוחב 120 ס״מ.", claims: [{ kind: "size", value: "120 ס״מ", sourceId: "customer" }], sources: none, handoff: false, customerSaid: "120 ס\"מ" }).failed).toHaveLength(1);
  });
});

describe("★ a link in the history reaches the model decoded (2026-11-28, chanivainberger)", () => {
  it("our earlier line's encoded link is read decoded; a cut one is gone", async () => {
    const ENC = "https://chanivainberger.co.il/product/%d7%a2%d7%99%d7%a4%d7%a8%d7%95%d7%9f/";
    H.history = [
      { direction: "INBOUND", body: "יש עיפרון?", createdAt: new Date(Date.now() - 60_000) },
      { direction: "OUTBOUND", body: `כן: ${ENC} וגם https://chanivainberger.co.il/product/%d7%a2%d7%9`, createdAt: new Date(Date.now() - 50_000) },
      { direction: "INBOUND", body: "תודה, ומה המחיר?", createdAt: new Date() },
    ];
    const d = deps([respond({ reply: "בשמחה." })]);
    await runV3Turn({ ...IN, incomingMessage: "תודה, ומה המחיר?" }, d);
    const all = (d.generate.mock.calls[0] as any)[0].messages.map((m: any) => String(m.content)).join("\n");
    expect(all).toContain("https://chanivainberger.co.il/product/עיפרון/");
    expect(all).not.toMatch(/%d7/i);
  });
});

describe("★ a figure from the customer's own image (2026-11-28, prod replay: '₪905.00' from [customer photo] handed over)", () => {
  const none = new Map<string, any>();
  const v = (reply: string, claims: any[], customerImage = true) => verifyTurn({ reply, claims, sources: none, handoff: false, customerImage });
  it("★ said back as hers, cited as her photo, on a turn with her image: verified", () => {
    expect(v("בחשבונית ששלחת הסכום הוא ₪905.00, ונבדוק אותו מול ההזמנה.", [{ kind: "price", value: "₪905.00", sourceId: "[customer photo]" }]).failed).toEqual([]);
    expect(v("בצילום שצירפת מופיע ₪678.75.", [{ kind: "fact", value: "678.75", sourceId: "צילום שהלקוחה שלחה" }]).failed).toEqual([]);
  });
  it("as the store's price, with no image, or cited to a store source: still fails", () => {
    expect(v("המחיר של המוצר הוא ₪905.", [{ kind: "price", value: "₪905", sourceId: "[customer photo]" }]).failed.length).toBeGreaterThan(0);
    expect(v("בחשבונית ששלחת הסכום הוא ₪905.", [{ kind: "price", value: "₪905", sourceId: "[customer photo]" }], false).failed.length).toBeGreaterThan(0);
    expect(v("בחשבונית ששלחת הסכום הוא ₪905.", [{ kind: "price", value: "₪905", sourceId: "P1" }]).failed.length).toBeGreaterThan(0);
  });
});

describe("★ the trace keeps the first draft on a re-ask", () => {
  it("a second draft that checks out leaves the first draft's reasons in trace.firstDraft", async () => {
    const d = deps([respond({ reply: "המשטח עולה 199 ש״ח.", claims: [] }), respond({ reply: "המשטח עולה 149 ש״ח.", claims: [{ kind: "price", value: "149", sourceId: "P1" }] }, "r2")]);
    const r = await runV3Turn(say("כמה עולה המשטח?"), d);
    expect(r.trace.reasked).toBe(true);
    expect((r.trace as any).firstDraft?.reasons?.length).toBeGreaterThan(0);
    expect(r.trace.claims.failed).toBe(0);
  });
});

describe("★ NE'A web chat 29.11 (c1390ca9...): a link only from the data, readable on our chat, the product in play read, her form", () => {
  const REAL = "https://chanivainberger.co.il/product/סומק-magic-touch-face-collection-pretty-peach-blush/";
  const REAL_ENC = encodeURI(REAL);
  const FAKE = "https://chanivainberger.co.il/product/pretty-peach-blush/";
  const BLUSH = { id: 5101, name: "סומק Magic touch face collection- Pretty peach blush", price: "89", stock_status: "instock", permalink: REAL_ENC, slug: "סומק-magic-touch-face-collection-pretty-peach-blush" };
  const HOSTS = new Set(["chanivainberger.co.il"]);
  const src = (text: string) => new Map([["P1", { id: "P1", kind: "product" as const, text }]]);

  it("★ linksNotInSources: the data's own link passes, decoded or escaped, its query aside; a composed slug fails", async () => {
    const { linksNotInSources } = await import("../services/reply-engine/v3/verify");
    const s = src(JSON.stringify({ permalink: REAL }));
    expect(linksNotInSources(`הנה: ${REAL}`, s)).toEqual([]);
    expect(linksNotInSources(`הנה: ${REAL_ENC}.`, s)).toEqual([]);
    expect(linksNotInSources(`הנה: ${REAL}?utm=chat`, s)).toEqual([]);
    expect(linksNotInSources(`הנה: ${FAKE}`, s)).toEqual(["chanivainberger.co.il/product/pretty-peach-blush"]);
    expect(linksNotInSources("אין קישור", s)).toEqual([]);
  });
  it("a home page of a site a source links to passes; another site, or a page of it, does not; wa.me only with a number a source has", async () => {
    const { linksNotInSources } = await import("../services/reply-engine/v3/verify");
    const s = new Map<string, any>([["P1", { id: "P1", kind: "product", text: JSON.stringify({ permalink: REAL }) }], ["business", { id: "business", kind: "knowledge", text: "טלפון 050-1234567" }]]);
    expect(linksNotInSources("באתר: https://chanivainberger.co.il/", s)).toEqual([]);
    expect(linksNotInSources("באתר: https://www.chanivainberger.co.il", s)).toEqual([]);
    expect(linksNotInSources("https://chanivainberger.co.il/shop/", s)).toHaveLength(1);
    expect(linksNotInSources("https://other-store.co.il/", s)).toHaveLength(1);
    expect(linksNotInSources("https://wa.me/972501234567", s)).toEqual([]);
    expect(linksNotInSources("https://wa.me/972509999999", s)).toHaveLength(1);
  });
  it("a real page of the store's held catalogue passes (a link carried from an earlier turn); a composed one still fails", async () => {
    const empty = new Map<string, any>();
    expect(verifyTurn({ reply: `הנה: ${REAL}`, claims: [], sources: empty, handoff: false, knownLinks: [REAL_ENC] }).ok).toBe(true);
    expect(verifyTurn({ reply: `הנה: ${FAKE}`, claims: [], sources: empty, handoff: false, knownLinks: [REAL_ENC] }).ok).toBe(false);
    expect(verifyTurn({ reply: `הנה: ${REAL}`, claims: [], sources: empty, handoff: false }).ok).toBe(false);
  });
  it("★ verifyTurn: an undeclared composed link is a fact failure; salvage finds its sentence", async () => {
    const { statesUndeclared } = await import("../services/reply-engine/v3/verify");
    const v = verifyTurn({ reply: `בשמחה! הנה הקישור לסומק: ${FAKE}`, claims: [], sources: src(JSON.stringify({ permalink: REAL })), handoff: false });
    expect(v.ok).toBe(false);
    const why = v.failed[0].reason;
    expect(why).toMatch(/^the reply states a link no source of this turn gives \("chanivainberger\.co\.il\/product\/pretty-peach-blush"\)/);
    expect(styleOnlyFailure(v)).toBe(false);
    expect(statesUndeclared(why, `הנה הקישור לסומק: ${FAKE}`)).toBe(true);
    expect(statesUndeclared(why, `הנה הקישור: ${REAL}`)).toBe(false);
    expect(statesUndeclared(why, "בשמחה!")).toBe(false);
  });
  it("★ the prod turn: the composed link is replaced by the data's link in code (2026-12-15, P0; once a re-ask), readable on web chat, with its card", async () => {
    H.conv = { channel: "WEBCHAT" };
    H.state = { ...H.state, facts: { "_v3.focus": BLUSH.name }, offeredItems: [{ ref: "5101", title: BLUSH.name }] };
    const staged: any[] = [];
    const turn = { staged, sendShopifyProducts: vi.fn(async ({ products }: any) => { staged.push({ messageType: "woo_product", body: BLUSH.name, metadata: { source: "ai_bot", commerce: { kind: "woo_commerce", products } } }); return { ok: true }; }) };
    const d = deps([respond({ reply: `בשמחה! הנה הקישור לסומק: ${FAKE}` }), respond({ reply: `בשמחה! הנה הקישור לסומק: ${REAL}` })], { productTurn: vi.fn(async () => turn), storeHosts: vi.fn(async () => HOSTS) });
    d.adapter = vi.fn(async (o: any) => (o.toolFunctionName === "woocommerce.get_product" ? { ok: true, result: BLUSH } : { ok: true, result: [] }));
    const r = await runV3Turn(say("אפשר קישור"), d);
    expect(d.generate).toHaveBeenCalledTimes(1);
    expect((r.trace as any).linkReplaced).toBe(1);
    expect(r.reply).toBe(`בשמחה! הנה הקישור לסומק: ${REAL}`);
    expect(r.reply).not.toMatch(/%D7/i);
    expect((turn.sendShopifyProducts.mock.calls[0] as any)?.[0].products).toEqual([{ productId: "5101" }]);
  });
  it("★ outboundLinks: readable on our own chats, encoded on every other channel", async () => {
    const { outboundLinks } = await import("../services/reply-engine/v3/engine");
    expect(outboundLinks(`הנה: ${REAL_ENC}`, "WEBCHAT")).toBe(`הנה: ${REAL}`);
    expect(outboundLinks(`הנה: ${REAL_ENC}`, "SHOPIFY_LIVE_CHAT")).toBe(`הנה: ${REAL}`);
    expect(outboundLinks(`הנה: ${REAL}`, "WHATSAPP")).toBe(`הנה: ${REAL_ENC}`);
    expect(outboundLinks(`הנה: ${REAL}`, "INSTAGRAM")).toBe(`הנה: ${REAL_ENC}`);
    expect(outboundLinks(`הנה: ${REAL}`, null)).toBe(`הנה: ${REAL_ENC}`);
  });
  it("on WhatsApp the same reply still goes out encoded", async () => {
    H.conv = { channel: "WHATSAPP" };
    const d = deps([respond({ reply: `הנה הקישור: ${REAL}` })]);
    d.adapter = vi.fn(async (o: any) => (/list_products/.test(o.toolFunctionName) ? { ok: true, result: [BLUSH] } : { ok: true, result: [] }));
    const r = await runV3Turn(say("יש לכם סומק Pretty peach blush?"), d);
    expect(r.reply).toBe(`הנה הקישור: ${REAL_ENC}`);
  });

  const HIGHLIGHT = { id: 6202, name: "היילייטר Kiss me highlight", type: "variable", price: "79", variations: [6203, 6204], attributes: [{ name: "גוון", options: ["קריסטל", "פטאל"] }] };
  const VARIATIONS = [
    { id: 6203, attributes: [{ name: "גוון", option: "קריסטל" }], price: "79", stock_status: "instock", description: "<p>שימר כסוף קריר</p>" },
    { id: 6204, attributes: [{ name: "גוון", option: "פטאל" }], price: "79", stock_status: "outofstock", description: "<p>ורוד פנינה חמים</p>" },
  ];
  it("★ the product in play has variations: they are read beside it, each with its own description, and reach the model", async () => {
    H.conv = { channel: "WEBCHAT" };
    H.state = { ...H.state, facts: { "_v3.focus": HIGHLIGHT.name }, offeredItems: [{ ref: "6202", title: HIGHLIGHT.name }] };
    const d = deps([respond({ reply: "קריסטל הוא שימר כסוף קריר, ופטאל ורוד פנינה חמים." })]);
    d.adapter = vi.fn(async (o: any) => (o.toolFunctionName === "woocommerce.get_product" ? { ok: true, result: HIGHLIGHT }
      : o.toolFunctionName === "woocommerce.list_product_variations" ? { ok: true, result: VARIATIONS } : { ok: true, result: [] }));
    const r = await runV3Turn(say("מה ההבדל בין שתי האפשרויות קריסטל או פטאל"), d);
    expect(d.adapter.mock.calls.find((c: any) => c[0].toolFunctionName === "woocommerce.list_product_variations")?.[0].args).toMatchObject({ product_id: "6202" });
    const ctx = (d.generate.mock.calls[0] as any)[0].messages.map((m: any) => String(m.content)).join("\n");
    expect(ctx).toMatch(/שימר כסוף קריר/);
    expect(ctx).toMatch(/ורוד פנינה חמים/);
    expect(r.handoff).toBeNull();
  });
  it("★ a size ask after a reply that showed two products: both are read with their variations (dev rerun, Strongful c860855f turn 2)", async () => {
    H.conv = { channel: "WEBCHAT" };
    const A = { id: 1428, name: "Astra טייץ v עם פס סיליקון", type: "variable", price: "189", variations: [1429], attributes: [{ name: "מידה", options: ["S", "M"] }] };
    const L = { id: 1300, name: "Lisse טייץ V", type: "variable", price: "199", variations: [1301], attributes: [{ name: "מידה", options: ["S", "L"] }] };
    const VA = [{ id: 1429, attributes: [{ name: "מידה", option: "M" }], price: "189", stock_status: "instock", description: "<p>Astra M שחור</p>" }];
    const VL = [{ id: 1301, attributes: [{ name: "מידה", option: "L" }], price: "199", stock_status: "instock", description: "<p>Lisse L שחור</p>" }];
    H.state = { ...H.state, facts: { "_v3.focus": L.name }, offeredItems: [{ ref: "1428", title: A.name, at: "t1" }, { ref: "1300", title: L.name, at: "t1" }] };
    const d = deps([respond({ reply: "כן, Astra טייץ v עם פס סיליקון יש במידה M." })]);
    d.adapter = vi.fn(async (o: any) => o.toolFunctionName === "woocommerce.get_product" ? { ok: true, result: String(o.args.product_id) === "1428" ? A : L }
      : o.toolFunctionName === "woocommerce.list_product_variations" ? { ok: true, result: String(o.args.product_id) === "1428" ? VA : VL } : { ok: true, result: [] });
    await runV3Turn(say("יש במידה M?"), d);
    const read = d.adapter.mock.calls.filter((c: any) => c[0].toolFunctionName === "woocommerce.list_product_variations").map((c: any) => String(c[0].args.product_id)).sort();
    expect(read).toEqual(["1300", "1428"]);
    const ctx = (d.generate.mock.calls[0] as any)[0].messages.map((m: any) => String(m.content)).join("\n");
    expect(ctx).toMatch(/Astra M שחור/);
    expect(ctx).toMatch(/Lisse L שחור/);
  });
  it("a question that is not about a size or colour reads the focus product alone", async () => {
    H.conv = { channel: "WEBCHAT" };
    H.state = { ...H.state, facts: { "_v3.focus": HIGHLIGHT.name }, offeredItems: [{ ref: "6100", title: "סומק", at: "t1" }, { ref: "6202", title: HIGHLIGHT.name, at: "t1" }] };
    const d = deps([respond({ reply: "קריסטל הוא שימר כסוף קריר." })]);
    d.adapter = vi.fn(async (o: any) => (o.toolFunctionName === "woocommerce.get_product" ? { ok: true, result: HIGHLIGHT }
      : o.toolFunctionName === "woocommerce.list_product_variations" ? { ok: true, result: VARIATIONS } : { ok: true, result: [] }));
    await runV3Turn(say("מה ההבדל בין קריסטל לפטאל"), d);
    expect(d.adapter.mock.calls.filter((c: any) => c[0].toolFunctionName === "woocommerce.get_product").map((c: any) => String(c[0].args.product_id))).toEqual(["6202"]);
  });
  it("a product with no variations is read once; a failed variations read leaves the product as it was", async () => {
    const { withVariations, variableProductId } = await import("../services/reply-engine/v3/prefetch");
    expect(variableProductId({ ok: true, result: { id: 7, variations: [] } })).toBeNull();
    expect(variableProductId({ ok: true, result: HIGHLIGHT })).toBe("6202");
    expect(withVariations(HIGHLIGHT, null)).toBe(HIGHLIGHT);
    expect(withVariations(HIGHLIGHT, { ok: false })).toBe(HIGHLIGHT);
    expect(withVariations(HIGHLIGHT, { ok: true, result: VARIATIONS }).product_variations).toEqual([
      { option: "קריסטל", price: "79", regular_price: undefined, sale_price: undefined, stock_status: "instock", description: "שימר כסוף קריר" },
      { option: "פטאל", price: "79", regular_price: undefined, sale_price: undefined, stock_status: "outofstock", description: "ורוד פנינה חמים" },
    ]);
  });
  it("★ a worded question with no cue of its own while a product is in play reads that product; small talk does not", async () => {
    H.state = { ...H.state, offeredItems: [{ ref: "6202", title: HIGHLIGHT.name }] };
    const d = deps([respond({ reply: "קריסטל קריר יותר." })]);
    d.adapter = vi.fn(async (o: any) => (o.toolFunctionName === "woocommerce.get_product" ? { ok: true, result: { ...HIGHLIGHT, variations: [] } } : { ok: true, result: [] }));
    const ASK = "ואיזה יותר יפה לערב חגיגי בעיניכם";
    // A worded question cues the knowledge since 2026-12-09 (Smoovee: a worded statement read nothing); not the store.
    expect(keywordCues(ASK, { stage: null } as any)).toMatchObject({ knowledge: true, products: false, orders: false });
    const r = await runV3Turn(say(ASK), d);
    expect(r.trace.cues.why, JSON.stringify(r.trace.cues)).toContain("products:in_play");
    expect(d.adapter.mock.calls.some((c: any) => c[0].toolFunctionName === "woocommerce.get_product")).toBe(true);
    const d2 = deps([respond({ reply: "בשמחה!" })]);
    await runV3Turn(say("תודה"), d2);
    expect(d2.adapter.mock.calls.some((c: any) => c[0].toolFunctionName === "woocommerce.get_product")).toBe(false);
  });

  it("★ the trace's turns 2-3: a product named from the catalogue, its card late, is in play; \"אפשר קישור\" then reads it", async () => {
    H.conv = { channel: "WEBCHAT" };
    const NAME = "סומק - Magic touch face collection - Pretty peach blush";
    const CAT = [{ ref: "1103", title: NAME, url: REAL_ENC, handle: BLUSH.slug }, { ref: "1079", title: "סומק קרמי", url: null, handle: null }];
    const late = { staged: [], sendShopifyProducts: vi.fn(async () => ({ ok: false, reason: "late" })) };
    const d = deps([respond({ reply: `ממליצה על ${NAME}, סומק עדין בגוון אפרסק.` })], { productTurn: vi.fn(async () => late), storeHosts: vi.fn(async () => HOSTS), catalogue: vi.fn(() => CAT) });
    d.adapter = vi.fn(async () => ({ ok: true, result: [] }));
    d.knowledge = vi.fn(async () => `### Source 1: המוצרים שלנו\n${NAME} מחיר: 147 ILS קישור: ${REAL}`);
    await runV3Turn(say("איזה סומק יש לכם בגוון אפרסק?"), d);
    const saved = H.saved.at(-1) as any;
    expect(saved.offeredItems.map((o: any) => o.ref)).toEqual(["1103"]);
    H.state = saved;
    const d2 = deps([respond({ reply: `הנה הקישור: ${REAL}` })], { productTurn: vi.fn(async () => late), storeHosts: vi.fn(async () => HOSTS), catalogue: vi.fn(() => CAT) });
    d2.adapter = vi.fn(async (o: any) => (o.toolFunctionName === "woocommerce.get_product" ? { ok: true, result: { ...BLUSH, id: 1103, name: NAME } } : { ok: true, result: [] }));
    d2.knowledge = vi.fn(async () => "### Source 1: מדיניות\nניתן לבטל הזמנה לפני משלוח.");
    const r = await runV3Turn(say("אפשר קישור"), d2);
    expect(d2.adapter.mock.calls.find((c: any) => c[0].toolFunctionName === "woocommerce.get_product")?.[0].args).toMatchObject({ product_id: "1103" });
    expect(r.reply).toBe(`הנה הקישור: ${REAL}`);
    expect(d2.generate).toHaveBeenCalledTimes(1);
  });
  const HL_NAME = "צללית/הייליטר נוזלי קרמי - Kiss me highlight";
  const HL_URL = "https://chanivainberger.co.il/product/צללית-הייליטר-נוזלי-קרמי-kiss-me-highlight/";
  const SHIMMER = { ref: "1072", title: "שימר - Magic touch face collection", url: "https://chanivainberger.co.il/product/שימר-magic-touch-face-collection/", handle: null };
  const NEA_CAT = [{ ref: "1013", title: HL_NAME, url: HL_URL, handle: null }, SHIMMER, { ref: "1103", title: "סומק - Magic touch face collection - Pretty peach blush", url: REAL, handle: null }];
  it("★ the live case, nothing in play: the product the bot's own last reply linked is read, with its variations", async () => {
    H.conv = { channel: "WEBCHAT" };
    H.history = [
      { direction: "INBOUND", body: "אפשר קישור גם לשימור או להייליטר", createdAt: new Date(Date.now() - 60_000) },
      { direction: "OUTBOUND", body: `כן - להיילייטר הנוזלי הקרמי Kiss me highlight: ${encodeURI(HL_URL)}?utm_source=gotcha`, createdAt: new Date(Date.now() - 50_000), metadata: { source: "ai_bot" } },
      { direction: "INBOUND", body: "מה ההבדל בין שתי האפשרויות קריסטל או פטאל", createdAt: new Date() },
    ];
    const turn = { staged: [], sendShopifyProducts: vi.fn(async () => ({ ok: false, reason: "late" })) };
    const d = deps([respond({ reply: "קריסטל הוא שימר כסוף קריר, ופטאל ורוד פנינה חמים." })], { productTurn: vi.fn(async () => turn), storeHosts: vi.fn(async () => HOSTS), catalogue: vi.fn(() => NEA_CAT) });
    d.adapter = vi.fn(async (o: any) => (o.toolFunctionName === "woocommerce.get_product" ? { ok: true, result: { ...HIGHLIGHT, id: 1013, name: HL_NAME } }
      : o.toolFunctionName === "woocommerce.list_product_variations" ? { ok: true, result: VARIATIONS } : { ok: true, result: [] }));
    const r = await runV3Turn({ ...IN, incomingMessage: "מה ההבדל בין שתי האפשרויות קריסטל או פטאל" }, d);
    expect(d.adapter.mock.calls.find((c: any) => c[0].toolFunctionName === "woocommerce.get_product")?.[0].args).toMatchObject({ product_id: "1013" });
    expect(d.adapter.mock.calls.some((c: any) => c[0].toolFunctionName === "woocommerce.list_product_variations")).toBe(true);
    expect((d.generate.mock.calls[0] as any)[0].messages.map((m: any) => String(m.content)).join("\n")).toMatch(/ורוד פנינה חמים/);
    expect(r.handoff).toBeNull();
    expect((r.trace as any).inPlay).toMatchObject({ ref: "1013", from: "last_reply" });
    expect(r.trace.cues.why).toContain("products:in_play");
  });
  it("★ the add-to-cart cross-sell after the reply is not the last reply (2026-12-09, dev: its card became the product in play)", async () => {
    H.conv = { channel: "WEBCHAT" };
    H.history = [
      { direction: "OUTBOUND", body: `כן - להיילייטר הנוזלי הקרמי Kiss me highlight: ${encodeURI(HL_URL)}`, createdAt: new Date(Date.now() - 60_000), metadata: { source: "ai_bot" } },
      { direction: "OUTBOUND", body: "עוד מוצרים שיכולים להתאים לך:", createdAt: new Date(Date.now() - 30_000), metadata: { source: "ai_bot", crossSell: true } },
      { direction: "OUTBOUND", body: `${SHIMMER.title} - 89.00 ILS ${encodeURI(SHIMMER.url)}`, messageType: "woo_product", createdAt: new Date(Date.now() - 30_000), metadata: { source: "ai_bot", complementaryFor: "1013" } },
      { direction: "INBOUND", body: "מה מתאים לזה?", createdAt: new Date() },
    ];
    const d = deps([respond({ reply: "ממליצה על הסומק." })], { productTurn: vi.fn(async () => ({ staged: [], sendShopifyProducts: vi.fn(async () => ({ ok: false })) })), storeHosts: vi.fn(async () => HOSTS), catalogue: vi.fn(() => NEA_CAT) });
    d.adapter = vi.fn(async (o: any) => (o.toolFunctionName === "woocommerce.get_product" ? { ok: true, result: { id: 1013, name: HL_NAME, variations: [] } } : { ok: true, result: [] }));
    const r = await runV3Turn({ ...IN, incomingMessage: "מה מתאים לזה?" }, d);
    expect((r.trace as any).inPlay).toMatchObject({ ref: "1013", from: "last_reply" });
  });
  it("★ shadow ids: respond.products goes to the trace beside the text pick; the cards still come from the text", async () => {
    H.conv = { channel: "WEBCHAT" };
    H.history = [];
    const send = vi.fn(async () => ({ ok: true }));
    const turn = { staged: [], sendShopifyProducts: send };
    const d = deps([respond({ reply: `ממליצה על ${HL_NAME}.`, products: [{ id: "1072", why: "x" }, { id: "nope" }] })], { productTurn: vi.fn(async () => turn), storeHosts: vi.fn(async () => HOSTS), catalogue: vi.fn(() => NEA_CAT) });
    d.adapter = vi.fn(async () => ({ ok: true, result: [] }));
    const r = await runV3Turn({ ...IN, incomingMessage: "מה יש לכם להארה?" }, d);
    const ids = (r.trace as any).cardIds;
    expect(ids).toMatchObject({ given: 2, valid: ["1072"], unknown: ["nope"], text: ["1013"], agree: false, onlyIds: ["1072"], onlyText: ["1013"] });
    expect((r.trace as any).productCards.ids).toEqual(["1013"]);
  });
  it("two products in the bot's last reply: the one it linked last is in play", async () => {
    H.conv = { channel: "WEBCHAT" };
    H.history = [
      { direction: "OUTBOUND", body: `לשימר: ${encodeURI(SHIMMER.url)} ולהיילייטר: ${encodeURI(HL_URL)}`, createdAt: new Date(Date.now() - 50_000), metadata: { source: "ai_bot" } },
      { direction: "INBOUND", body: "ואיזה יותר עמיד בעיניכם", createdAt: new Date() },
    ];
    const d = deps([respond({ reply: "שניהם עמידים." })], { productTurn: vi.fn(async () => ({ staged: [], sendShopifyProducts: vi.fn(async () => ({ ok: false })) })), storeHosts: vi.fn(async () => HOSTS), catalogue: vi.fn(() => NEA_CAT) });
    d.adapter = vi.fn(async (o: any) => (o.toolFunctionName === "woocommerce.get_product" ? { ok: true, result: { id: 1013, name: HL_NAME, variations: [] } } : { ok: true, result: [] }));
    const r = await runV3Turn({ ...IN, incomingMessage: "ואיזה יותר עמיד בעיניכם" }, d);
    expect((r.trace as any).inPlay).toMatchObject({ ref: "1013" });
  });
  it("★ the newest shown wins: the state holds the blush, the bot's last reply linked the highlighter: crystal/petal reads 1013", async () => {
    H.conv = { channel: "WEBCHAT" };
    H.state = { ...H.state, facts: { "_v3.focus": NEA_CAT[2].title }, offeredItems: [{ ref: "1103", title: NEA_CAT[2].title }] };
    H.history = [
      { direction: "OUTBOUND", body: `כן - להיילייטר הנוזלי הקרמי Kiss me highlight: ${encodeURI(HL_URL)}?utm_source=gotcha`, createdAt: new Date(Date.now() - 50_000), metadata: { source: "ai_bot" } },
      { direction: "INBOUND", body: "מה ההבדל בין שתי האפשרויות קריסטל או פטאל", createdAt: new Date() },
    ];
    const d = deps([respond({ reply: "קריסטל הוא שימר כסוף קריר, ופטאל ורוד פנינה חמים." })], { productTurn: vi.fn(async () => ({ staged: [], sendShopifyProducts: vi.fn(async () => ({ ok: false })) })), storeHosts: vi.fn(async () => HOSTS), catalogue: vi.fn(() => NEA_CAT) });
    d.adapter = vi.fn(async (o: any) => (o.toolFunctionName === "woocommerce.get_product" ? { ok: true, result: { ...HIGHLIGHT, id: Number(o.args.product_id), name: HL_NAME } }
      : o.toolFunctionName === "woocommerce.list_product_variations" ? { ok: true, result: VARIATIONS } : { ok: true, result: [] }));
    const r = await runV3Turn({ ...IN, incomingMessage: "מה ההבדל בין שתי האפשרויות קריסטל או פטאל" }, d);
    expect((r.trace as any).inPlay).toMatchObject({ ref: "1013", from: "last_reply" });
    expect(d.adapter.mock.calls.find((c: any) => c[0].toolFunctionName === "woocommerce.get_product")?.[0].args).toMatchObject({ product_id: "1013" });
    expect((d.generate.mock.calls[0] as any)[0].messages.map((m: any) => String(m.content)).join("\n")).toMatch(/ורוד פנינה חמים/);
  });
  it("★ a cold process with no catalogue: the link's slug is read from the store", async () => {
    H.conv = { channel: "WEBCHAT" };
    H.state = { ...H.state, offeredItems: [{ ref: "1103", title: NEA_CAT[2].title }] };
    H.history = [
      { direction: "OUTBOUND", body: `הנה: ${encodeURI(HL_URL)}`, createdAt: new Date(Date.now() - 50_000), metadata: { source: "ai_bot" } },
      { direction: "INBOUND", body: "מה ההבדל בין שתי האפשרויות קריסטל או פטאל", createdAt: new Date() },
    ];
    const d = deps([respond({ reply: "קריסטל קריר, פטאל חמים." })], { productTurn: vi.fn(async () => ({ staged: [], sendShopifyProducts: vi.fn(async () => ({ ok: false })) })), storeHosts: vi.fn(async () => HOSTS), catalogue: vi.fn(() => null), readCatalogue: vi.fn(async () => null) });
    d.adapter = vi.fn(async (o: any) => (o.toolFunctionName === "woocommerce.get_product" && o.args.slug ? { ok: true, result: { id: 1013, name: HL_NAME, slug: o.args.slug } }
      : o.toolFunctionName === "woocommerce.get_product" ? { ok: true, result: { ...HIGHLIGHT, id: 1013, name: HL_NAME } }
      : o.toolFunctionName === "woocommerce.list_product_variations" ? { ok: true, result: VARIATIONS } : { ok: true, result: [] }));
    const r = await runV3Turn({ ...IN, incomingMessage: "מה ההבדל בין שתי האפשרויות קריסטל או פטאל" }, d);
    expect(d.adapter.mock.calls.find((c: any) => c[0].args?.slug)?.[0].args.slug).toBe("צללית-הייליטר-נוזלי-קרמי-kiss-me-highlight");
    expect((r.trace as any).inPlay).toMatchObject({ ref: "1013", from: "last_reply" });
  });
  it("a word alone in the last reply never moves what is in play", async () => {
    const { shownLastIn } = await import("../services/reply-engine/v3/cards");
    expect(shownLastIn("ההיילייטר מעולה לערב", NEA_CAT, HOSTS)).toBeNull();
    // A one- or two-word title is an ordinary word too: never "shown" by being written.
    expect(shownLastIn("השימר מעולה לערב", [...NEA_CAT, { ref: "9", title: "שימר", url: null, handle: null }, { ref: "10", title: "מברשת איפור", url: null, handle: null }], HOSTS)).toBeNull();
    expect(shownLastIn("יש לנו מברשת איפור רכה", [{ ref: "10", title: "מברשת איפור", url: null, handle: null }], HOSTS)).toBeNull();
    expect(shownLastIn(`${HL_NAME} ו-${SHIMMER.title}`, NEA_CAT, HOSTS)).toEqual({ product: SHIMMER });
  });
  it("the focus product and its variations are read side by side", async () => {
    H.state = { ...H.state, offeredItems: [{ ref: "6202", title: "x" }] };
    const order: string[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    const d = deps([respond({ reply: "שני גוונים." })]);
    d.adapter = vi.fn(async (o: any) => {
      if (o.toolFunctionName === "woocommerce.get_product") { order.push("product:start"); await gate; order.push("product:end"); return { ok: true, result: HIGHLIGHT }; }
      if (o.toolFunctionName === "woocommerce.list_product_variations") { order.push("variations:start"); release(); return { ok: true, result: VARIATIONS }; }
      return { ok: true, result: [] };
    });
    await runV3Turn(say("מה ההבדל בין הגוונים?"), d);
    expect(order.slice(0, 3)).toEqual(["product:start", "variations:start", "product:end"]);
  });
  it("★ the replay case: another product in play; her question searches the store for her own words, never the in-play title", async () => {
    H.conv = { channel: "WEBCHAT" };
    H.state = { ...H.state, facts: { "_v3.focus": SHIMMER.title }, offeredItems: [{ ref: "1072", title: SHIMMER.title }] };
    const d = deps([respond({ reply: "קריסטל ופטאל הם הגוונים של ההיילייטר Kiss me highlight." })], { catalogue: vi.fn(() => NEA_CAT) });
    d.adapter = vi.fn(async (o: any) => (o.toolFunctionName === "woocommerce.get_product" ? { ok: true, result: { id: 1072, name: SHIMMER.title, variations: [] } }
      : /list_products/.test(o.toolFunctionName) ? { ok: true, result: [{ id: 1013, name: HL_NAME, description: "גוונים: קריסטל, פטאל" }] } : { ok: true, result: [] }));
    const r = await runV3Turn(say("מה ההבדל בין שתי האפשרויות קריסטל או פטאל"), d);
    expect(r.trace.cues.why).toContain("products:in_play");
    const search = d.adapter.mock.calls.find((c: any) => /list_products/.test(c[0].toolFunctionName))?.[0];
    expect(search, "a store search ran").toBeTruthy();
    expect(String(search.args.query ?? search.args.search ?? "")).not.toMatch(/שימר|Magic touch/);
    // The knowledge too is searched for her words, not pulled toward the shimmer.
    expect(String((d.knowledge.mock.calls[0] as any)?.[1] ?? "")).not.toMatch(/שימר|Magic touch/);
    expect(d.adapter.mock.calls.some((c: any) => c[0].toolFunctionName === "woocommerce.get_product" && c[0].args.product_id === "1072")).toBe(true);
    expect((d.generate.mock.calls[0] as any)[0].messages.map((m: any) => String(m.content)).join("\n")).toMatch(/גוונים: קריסטל, פטאל/);
  });
  it("with no product read of its own (no store id), the focus title still goes with her words", async () => {
    H.state = { ...H.state, facts: { "_v3.focus": "שולחן עץ" }, offeredItems: [{ ref: "P7", title: "שולחן עץ" }] };
    const d = deps([respond({ reply: "יש בשני גדלים." })]);
    await runV3Turn(say("באיזה גדלים יש אותו?"), d);
    const search = d.adapter.mock.calls.find((c: any) => /list_products/.test(c[0].toolFunctionName))?.[0];
    expect(String(search?.args.query ?? "")).toMatch(/שולחן עץ/);
  });
  it("★ \"צודק\" to her is a gendered address: re-asked under neutral, and under the feminine form", async () => {
    const { checkReplyStyle, addressFormsUsed } = await import("../services/reply-style-check.service");
    const kinds = (t: string, addressForm: any = null) => checkReplyStyle(t, { locale: "he", isFirstReply: false, incomingMessage: "x", addressForm } as any).filter((v: any) => v.kind === "gendered_address").map((v: any) => v.match);
    expect(kinds("צודק, הקישור הקודם לא עבד. הנה הנכון.")).toEqual(["צודק"]);
    expect(kinds("אתה צודק, סליחה.")).toHaveLength(1);
    expect(kinds("את צודקת, סליחה.")).toHaveLength(1);
    expect(kinds("את מוזמנת לכתוב לי מתי שנוח.")).toHaveLength(1);
    expect(kinds("צודק, סליחה.", "feminine")).toEqual(["צודק"]);
    expect(kinds("את צודקת, סליחה.", "feminine")).toEqual([]);
    expect(kinds("צודקת! הנה הקישור.", "feminine")).toEqual([]);
    expect(addressFormsUsed("צודק, סליחה.").masculine).toBe("צודק");
    // Neutral, or said of something else: never flagged.
    expect(kinds("נכון, סליחה. הנה הקישור.")).toEqual([]);
    expect(kinds("המוצר מוזמן מראש מהספק.")).toEqual([]);
    expect(kinds("החישוב הזה צודק.")).toEqual([]);
  });
});

describe("★ promotions: until when, only as stated (Omer, 2026-11-29)", () => {
  const src = (text: string, kind: any = "product") => new Map([["P1", { id: "P1", kind, text }]]);
  it("datesIn: ISO, day.month(.year), a month's name, Hebrew and English; a price, a measure or a bare pair is no date", async () => {
    const { datesIn } = await import("../services/reply-engine/v3/verify");
    expect([...datesIn('{"date_on_sale_to":"2026-12-31T23:59:59"}')]).toEqual(["31-12"]);
    expect([...datesIn("המבצע בתוקף עד 31.12", true)]).toEqual(["31-12"]);
    expect([...datesIn("until 31/12/2026", true)]).toEqual(["31-12"]);
    expect([...datesIn("עד 31 בדצמבר", true)]).toEqual(["31-12"]);
    expect([...datesIn("valid until December 31", true)]).toEqual(["31-12"]);
    expect([...datesIn("עד 12.5 ₪ לפריט", true)]).toEqual([]);
    expect([...datesIn("בקבוק 1.5 ליטר", true)]).toEqual([]);
    expect([...datesIn("גרסה 2.1 של המוצר", true)]).toEqual([]);
    expect([...datesIn("המחיר 12.90", true)]).toEqual([]);
  });
  it("★ a sale's end the product states passes; a guessed one fails as a fact, and salvage finds its sentence", async () => {
    const { statesUndeclared } = await import("../services/reply-engine/v3/verify");
    const sale = src(JSON.stringify({ name: "סומק", on_sale: true, sale_price: "99", date_on_sale_to: "2026-12-31T23:59:59" }));
    expect(verifyTurn({ reply: "הסומק במבצע ב-99 ₪ עד 31.12.", claims: [{ kind: "price", value: "99", sourceId: "P1" }], sources: sale, handoff: false }).ok).toBe(true);
    const v = verifyTurn({ reply: "הסומק במבצע ב-99 ₪. המבצע בתוקף עד 15.12.", claims: [{ kind: "price", value: "99", sourceId: "P1" }], sources: sale, handoff: false });
    expect(v.ok).toBe(false);
    const why = v.failed[0].reason;
    expect(why).toMatch(/^the reply states a date no source of this turn gives \("15\.12"\)/);
    expect(styleOnlyFailure(v)).toBe(false);
    expect(statesUndeclared(why, "המבצע בתוקף עד 15.12.")).toBe(true);
    expect(statesUndeclared(why, "הסומק במבצע ב-99 ₪.")).toBe(false);
  });
  it("★ a relative end (\"עד סוף השבוע\", \"ends tomorrow\") is a guess unless a source says it", () => {
    const none = src(JSON.stringify({ name: "סומק", on_sale: true }));
    expect(verifyTurn({ reply: "המבצע בתוקף עד סוף השבוע, כדאי למהר.", claims: [], sources: none, handoff: false }).ok).toBe(false);
    expect(verifyTurn({ reply: "The sale ends tomorrow.", claims: [], sources: none, handoff: false }).ok).toBe(false);
    const said = src("המבצע בתוקף עד סוף השבוע על כל הסומקים", "knowledge");
    expect(verifyTurn({ reply: "המבצע בתוקף עד סוף השבוע.", claims: [], sources: said, handoff: false }).ok).toBe(true);
  });
  it("no date in the reply: nothing to check; an order's own date passes", () => {
    const order = new Map([["O1", { id: "O1", kind: "order" as const, text: '{"number":"1043","date_created":"2026-11-20T10:00:00"}' }]]);
    expect(verifyTurn({ reply: "יש לנו מבצע על סומקים.", claims: [], sources: src("{}"), handoff: false }).ok).toBe(true);
    expect(verifyTurn({ reply: "ההזמנה בוצעה בתאריך 20.11.", claims: [], sources: order, handoff: false }).ok).toBe(true);
  });
  it("★ a promotion ask reads the products on sale, with their sale dates, for the model", async () => {
    H.conv = { channel: "WEBCHAT" };
    const d = deps([respond({ reply: "הסומק במבצע ב-99 ₪ עד 31.12.", claims: [{ kind: "price", value: "99", sourceId: "SALE1" }] })]);
    d.adapter = vi.fn(async (o: any) => (o.toolFunctionName === "woocommerce.list_products" && o.args.on_sale === true
      ? { ok: true, result: [{ id: 1103, name: "סומק אפרסק", price: "99", regular_price: "147", sale_price: "99", on_sale: true, date_on_sale_to: "2026-12-31T23:59:59" }] }
      : { ok: true, result: [] }));
    const r = await runV3Turn(say("יש מבצעים עכשיו?"), d);
    expect(d.adapter.mock.calls.find((c: any) => c[0].args?.on_sale === true)?.[0]).toMatchObject({ toolFunctionName: "woocommerce.list_products", args: { on_sale: true } });
    const ctx = (d.generate.mock.calls[0] as any)[0].messages.map((m: any) => String(m.content)).join("\n");
    expect(ctx).toMatch(/On sale now: סומק אפרסק/);
    expect(ctx).toMatch(/date_on_sale_to/);
    expect(ctx).toMatch(/only a date a source states/);
    expect(r.reply).toBe("הסומק במבצע ב-99 ₪ עד 31.12.");
  });
});

describe("★ Teva / Amazonas P0 (2026-11-29), B: style alone never hands over", () => {
  const ASK = "אני מחפש משהו בריא לנשנש בעבודה, יש לכם אגוזים טבעיים בלי מלח ובלי תוספות בכלל";
  it("★ a gendered word in both drafts, too little left once it is cut: the draft goes with a neutral address", async () => {
    const d = deps([respond({ reply: "אם תרצה, יש אגוזים טבעיים בלי מלח." }), respond({ reply: "אם תרצה, יש אגוזים טבעיים בלי מלח." })]);
    d.knowledge = vi.fn(async () => "### Source 1: אגוזים\nאגוזים טבעיים בלי מלח");
    const r = await runV3Turn(say(ASK), d);
    expect(r.handoff).toBeNull();
    expect(r.reply).not.toMatch(/תרצה/);
    expect(r.reply).toMatch(/אגוזים טבעיים בלי מלח/);
    // Since 2026-12-03 the first draft is made neutral before it is checked: no re-ask at all.
    expect((r.trace as any).addressFixed).toBeGreaterThanOrEqual(1);
    expect(d.generate).toHaveBeenCalledTimes(1);
  });
  it("a source id leaked in both drafts is never sent this way: the hand-over stands", async () => {
    const d = deps([respond({ reply: "לפי P1 יש אגוזים." }), respond({ reply: "לפי P1 יש אגוזים." })]);
    const { styleReasons } = await import("../services/reply-engine/v3/verify");
    const leak = styleReasons("לפי P1 יש אגוזים.", { locale: "he", incoming: ASK, firstReply: false, addressForm: null, smallTalk: false });
    if (leak.some((x) => /source leak/.test(x))) {
      const r = await runV3Turn(say(ASK), d);
      expect(r.reply).not.toMatch(/P1/);
    }
  });
  it("★ the length target is the business's own 2N + 2, with a floor of 8 (2026-12-01, from 16), a listed answer exempt", async () => {
    const { tooLongLimit, tooLongForVoice, VOICE_LENGTH_FLOOR } = await import("../services/historical-intelligence/voice-examples");
    expect(VOICE_LENGTH_FLOOR).toBe(8);
    expect(tooLongLimit(4, VOICE_LENGTH_FLOOR)).toBe(10);
    expect(tooLongLimit(2, VOICE_LENGTH_FLOOR)).toBe(8);
    // A careful-machine reply with nothing she asked for in it is too long now (Amazonas: 25 words against their 4).
    expect(tooLongForVoice("לפי מה שאני רואה כרגע במערכת המוצר הזה נמצא אצלנו במלאי ואפשר להזמין אותו דרך האתר שלנו בכל שעה ביום או בלילה בקלות", 4, { incoming: "יש את זה?", floor: VOICE_LENGTH_FLOOR })).toBe(true);
    expect(tooLongLimit(20, VOICE_LENGTH_FLOOR)).toBe(42);
    // v2's own gate keeps its 2N + 2 (no floor passed).
    expect(tooLongLimit(4)).toBe(10);
    const answer = "כן, יש לנו אגוזי מלך טבעיים, שקדים ואגוזי לוז, כולם בלי מלח ובלי תוספות, בשקיות של חצי קילו.";
    expect(tooLongForVoice(answer, 4, { incoming: "יש אגוזים טבעיים?", floor: VOICE_LENGTH_FLOOR })).toBe(false);
  });
  it("★ a wordless message answered in Hebrew is never handed over as the wrong language", async () => {
    H.history = [{ direction: "INBOUND", body: "[Unknown message]", createdAt: new Date() }];
    const d = deps([respond({ reply: "היי! איך אפשר לעזור?" })], { businessLanguage: vi.fn(async () => "en") });
    const r = await runV3Turn({ ...IN, incomingMessage: "[Unknown message]" }, d);
    expect(r.handoff).toBeNull();
    expect((r.trace as any).wrongScript).toBeUndefined();
  });
});

describe("★ Teva / Amazonas P0 (2026-11-29), C: the store's own read, never a text, for stock", () => {
  it("★ a stock claim the knowledge holds fails; the store's product read of the turn passes", () => {
    const k = new Map([["K1", { id: "K1", kind: "knowledge" as const, text: "מוצרים לדוגמה: גקו נמרי במלאי, חרדון במלאי" }]]);
    const v = verifyTurn({ reply: "יש במלאי גקו נמרי.", claims: [{ kind: "stock", value: "במלאי", sourceId: "K1" }], sources: k, handoff: false });
    expect(v.ok).toBe(false);
    expect(v.failed[0].reason).toMatch(/not the store's own read/);
    const p = new Map([["P1", { id: "P1", kind: "product" as const, text: '{"name":"גקו נמרי","stock_status":"instock"}' }]]);
    expect(verifyTurn({ reply: "יש במלאי גקו נמרי.", claims: [{ kind: "stock", value: "במלאי", sourceId: "P1" }], sources: p, handoff: false }).ok).toBe(true);
  });

});

describe("★ A: a wider search before handing over for something not found (2026-11-29, prod Amazonas #57, Teva #20 #30)", () => {
  const ago = (ms: number) => new Date(Date.now() - ms);
  it("★ a short follow-up is searched with her previous message: 'ומתי נפתח?' after the address question", () => {
    const h = [{ direction: "INBOUND", body: "מה הכתובת של החנות", createdAt: ago(60_000) }, { direction: "OUTBOUND", body: "רחוב הרצל 1", createdAt: ago(50_000) }, { direction: "INBOUND", body: "ומתי נפתח?", createdAt: ago(0) }];
    expect(standaloneQuery("ומתי נפתח?", h, Date.now())).toBe("מה הכתובת של החנות ומתי נפתח?");
    expect(standaloneQuery("כמה זה עולה?", h.slice(0, 2), Date.now())).toBe("מה הכתובת של החנות כמה זה עולה?");
    expect(standaloneQuery("שקד תבור", [{ direction: "INBOUND", body: "מה ארץ הייצור של סירופ מייפל", createdAt: ago(30_000) }], Date.now(), true)).toBe("מה ארץ הייצור של סירופ מייפל שקד תבור");
  });
  it("★ not a follow-up: a message of its own, a long one, an old previous message, a word that only starts with ו", () => {
    const h = [{ direction: "INBOUND", body: "מה הכתובת של החנות", createdAt: ago(60_000) }];
    expect(standaloneQuery("שקד תבור", h, Date.now())).toBe("שקד תבור");
    expect(standaloneQuery("ורוד?", h, Date.now())).toBe("ורוד?");
    expect(standaloneQuery("ומתי אתם פותחים את החנות מחר?", h, Date.now())).toBe("ומתי אתם פותחים את החנות מחר?");
    expect(standaloneQuery("ומתי נפתח?", [{ direction: "INBOUND", body: "מה הכתובת של החנות", createdAt: ago(V3_FOLLOW_UP_MS + 60_000) }], Date.now())).toBe("ומתי נפתח?");
    expect(standaloneQuery("ומתי נפתח?", [], Date.now())).toBe("ומתי נפתח?");
  });
  it("a hand-over for something not found, never a person asked for, an action or an owner rule", () => {
    expect(factHandoff("missing_fact: opening hours not listed")).toBe(true);
    expect(factHandoff("שעות פתיחת החנות אינן מופיעות במידע הזמין")).toBe(true);
    expect(factHandoff("person_requested: wants a person")).toBe(false);
    expect(factHandoff("needs_human_action: reserve bread")).toBe(false);
    expect(factHandoff("owner rule 2: measurements given")).toBe(false);
    expect(factHandoff("")).toBe(false);
  });
  const hoursTurn = () => {
    H.history = [{ direction: "INBOUND", body: "מה הכתובת של החנות", createdAt: ago(60_000) }, { direction: "OUTBOUND", body: "רחוב הרצל 1, תל אביב", createdAt: ago(50_000) }, { direction: "INBOUND", body: "ומתי נפתח?", createdAt: ago(0) }];
    return { ...IN, incomingMessage: "ומתי נפתח?" };
  };
  it("★ the first knowledge search is for the follow-up with her previous message", async () => {
    const knowledge = vi.fn(async () => "שעות פעילות: ראשון עד חמישי.");
    const d = deps([respond({ reply: "פתוחים ראשון עד חמישי." })], { knowledge });
    const r = await runV3Turn(hoursTurn(), d);
    expect(String((knowledge.mock.calls[0] as any)[1])).toContain("מה הכתובת של החנות ומתי נפתח?");
    expect((r.trace as any).followUpQuery).toBe("מה הכתובת של החנות ומתי נפתח?");
  });
  it("★ looked for her words only, then a hand-over for what was not found: one wider search, and the answer from it", async () => {
    // An hours ask also searches the business's contact facts (2026-12-02): her words and the facts first, then the wider one.
    const knowledge = vi.fn().mockResolvedValueOnce("כתובת: רחוב הרצל 1.").mockResolvedValueOnce("כתובת: רחוב הרצל 1.").mockResolvedValueOnce("שעות פעילות: ראשון עד חמישי.");
    const d = deps([respond({ reply: "", handoff: "missing_fact: opening hours not listed" }), respond({ reply: "פתוחים ראשון עד חמישי." }, "r2")], { knowledge });
    const r = await runV3Turn(hoursTurn(), d);
    expect(knowledge).toHaveBeenCalledTimes(3);
    expect(String((d.generate.mock.calls[1] as any)[0].messages.at(-1).content)).toMatch(/wider search[\s\S]*ראשון עד חמישי/);
    expect((r.trace as any).lookedBeforeHandoff).toMatchObject({ knowledge: true, wider: true, found: 1, query: expect.stringContaining("ומתי נפתח?") });
    expect(r.handoff).toBeNull();
    expect(r.reply).toBe("פתוחים ראשון עד חמישי.");
  });
  it("★ the wider search finds only what the turn already read: no second ask, the hand-over stands", async () => {
    const knowledge = vi.fn(async () => "כתובת: רחוב הרצל 1.");
    const d = deps([respond({ reply: "", handoff: "missing_fact: opening hours not listed" })], { knowledge });
    const r = await runV3Turn(hoursTurn(), d);
    expect(d.generate).toHaveBeenCalledTimes(1);
    expect((r.trace as any).lookedBeforeHandoff).toMatchObject({ wider: true, found: 0, read: 1, titles: [] });
    expect(r.handoff).not.toBeNull();
  });
  it("★ the customer asked for a person: no wider search", async () => {
    const knowledge = vi.fn(async () => "כתובת: רחוב הרצל 1.");
    const d = deps([respond({ reply: "", handoff: "person_requested: wants a person" })], { knowledge });
    const r = await runV3Turn(hoursTurn(), d);
    // Her words and the business's contact facts (an hours ask), and no wider search.
    expect(knowledge).toHaveBeenCalledTimes(2);
    expect((r.trace as any).lookedBeforeHandoff).toBeUndefined();
  });
});

describe("★ a shipping ask reads the store's rates (2026-11-29, prod NE'A: \"free above ₪399\" given as the price, then \"and under it?\" handed over)", () => {
  const ctxOf = (d: any) => JSON.stringify((d.generate.mock.calls[0] as any[])[0].messages);
  const RATES = "Zone: ישראל (IL)\n- משלוח עד הבית: cost 30\n- משלוח חינם: free, for orders from 399";
  const followUp = () => {
    const t = Date.now();
    H.history = [
      { direction: "INBOUND", body: "כמה עולה המשלוח?", createdAt: new Date(t - 120_000) },
      { direction: "OUTBOUND", body: "יש משלוח חינם בקנייה מעל ₪399.", createdAt: new Date(t - 100_000) },
      { direction: "INBOUND", body: "ואם אזמין בפחות?", createdAt: new Date(t) },
    ];
    return { ...IN, incomingMessage: "ואם אזמין בפחות?" };
  };
  it("the cue: shipping words, and a follow-up's folded query carries them", () => {
    expect(SHIPPING_ASK.test("כמה עולה המשלוח?")).toBe(true);
    expect(SHIPPING_ASK.test("what does delivery cost")).toBe(true);
    expect(SHIPPING_ASK.test("ואם אזמין בפחות?")).toBe(false);
    expect(SHIPPING_ASK.test("מה שעות הפעילות?")).toBe(false);
  });
  it("★ the follow-up with no shipping word: the rates are read, sent as a source, and the price below the threshold is answered", async () => {
    const shippingRates = vi.fn(async () => RATES);
    const d = deps([respond({ reply: "בהזמנה מתחת ל-399 ₪ המשלוח עד הבית עולה 30 ₪.", claims: [{ kind: "price", value: "30", sourceId: "SH1" }] })], {
      knowledge: vi.fn(async () => "### Source 1: משלוחים\nהמחירים אינם כוללים דמי משלוח. משלוח חינם בקנייה מעל ₪399."), shippingRates,
    });
    const r = await runV3Turn(followUp(), d);
    expect(shippingRates).toHaveBeenCalledWith("t1", "woocommerce");
    expect(ctxOf(d)).toContain("cost 30");
    expect(ctxOf(d)).toContain("Never give a threshold or a method alone as if it were the price");
    expect((r.trace as any).shippingAsk).toEqual({ rates: true });
    expect(r.handoff).toBeFalsy();
    expect(r.reply).toBe("בהזמנה מתחת ל-399 ₪ המשלוח עד הבית עולה 30 ₪.");
  });
  it("★ rates unreadable: what is known and that the cost shows at checkout, a cited platform fact, no hand-over", async () => {
    const d = deps([respond({ reply: "יש משלוח חינם בקנייה מעל 399 ₪; בהזמנה קטנה יותר עלות המשלוח המדויקת מוצגת בקופה, לפני התשלום.", claims: [{ kind: "fact", value: "shown at checkout", sourceId: "SH2" }] })], {
      knowledge: vi.fn(async () => "### Source 1: משלוחים\nמשלוח חינם בקנייה מעל ₪399."), shippingRates: vi.fn(async () => null),
    });
    const r = await runV3Turn(followUp(), d);
    expect(ctxOf(d)).toContain("shown at checkout, before paying");
    expect(ctxOf(d)).toContain(SHIPPING_NOTE.split("\n")[0]);
    expect((r.trace as any).shippingAsk).toEqual({ rates: false });
    expect(r.handoff).toBeFalsy();
  });
  it("a slow store read does not hold the turn past its window; no store or no shipping word, nothing read", async () => {
    const slow = deps([respond({ reply: "יש משלוח חינם מעל 399 ₪; העלות המדויקת מוצגת בקופה." })], { shippingRates: vi.fn(() => new Promise(() => {})) });
    const r = await runV3Turn(say("כמה עולה משלוח?"), slow);
    expect((r.trace as any).shippingAsk).toEqual({ rates: false });
    const none = vi.fn(async () => RATES);
    await runV3Turn(say("מה שעות הפעילות?"), deps([respond({ reply: "בשמחה." })], { shippingRates: none }));
    expect(none).not.toHaveBeenCalled();
    H.stores = [];
    const noStore = vi.fn(async () => RATES);
    const r3 = await runV3Turn(say("כמה עולה משלוח?"), deps([respond({ reply: "בשמחה." })], { shippingRates: noStore }));
    expect(noStore).not.toHaveBeenCalled();
    expect((r3.trace as any).shippingAsk).toBeUndefined();
  });
  it("★ the rule for every fact: a related fact never stands in for the asked one", () => {
    expect(V3_RULES).toContain("Never give a related fact alone as if");
  });
});

describe("★ the same point said again hands over once, never a loop (2026-11-29, prod Smoovee: 16 turns of \"needs a check by the measurements\")", () => {
  const SAID = "כדי לוודא התאמה צריך בדיקה לפי המידות של בסיס המכשיר, רוחב ועומק בסנטימטרים.";
  it("the matcher: most content words already said in one of the last lines; a short line is not judged", () => {
    expect(repeatsRecent("צריך בדיקה לפי המידות של בסיס המכשיר כדי לוודא התאמה, רוחב ועומק.", ["שלום!", SAID])).toBe(true);
    expect(repeatsRecent("איסוף עצמי מהחנות בנשר, צריך לתאם מראש את מועד האיסוף בטלפון.", ["צריך לתאם מראש את מועד האיסוף עצמי מהחנות בנשר."])).toBe(true);
    expect(repeatsRecent("יש לנו משטח במידה 38 על 38 ס״מ, הוא עולה 149 ₪ ונמצא במלאי.", [SAID])).toBe(false);
    expect(repeatsRecent("אפשר לכתוב את השאלה כאן?", ["אפשר לכתוב את השאלה?"])).toBe(false);
    expect(repeatsRecent("", [SAID])).toBe(false);
    // The earlier line and something new: not a repeat (the shipping answer: the threshold again, plus the checkout).
    expect(repeatsRecent("יש משלוח חינם בקנייה מעל 399 ₪; בהזמנה קטנה יותר עלות המשלוח המדויקת מוצגת בקופה, לפני התשלום.", ["יש משלוח חינם בקנייה מעל ₪399."])).toBe(false);
  });
  it("★ said again: re-asked; said a third time after the re-ask: the turn hands over, it is not sent", async () => {
    const at = new Date();
    H.history = [
      { direction: "INBOUND", body: "זה מתאים לבלנדר שלי?", createdAt: at },
      { direction: "OUTBOUND", body: SAID, senderName: "AI Bot", createdAt: at },
      { direction: "INBOUND", body: "אז מתאים או לא?", createdAt: at },
    ];
    const again = "צריך בדיקה לפי המידות של בסיס המכשיר כדי לוודא התאמה, רוחב ועומק בסנטימטרים.";
    const d = deps([respond({ reply: again }), respond({ reply: again })], { knowledge: vi.fn(async () => "") });
    const r = await runV3Turn({ ...IN, incomingMessage: "אז מתאים או לא?" }, d);
    expect(JSON.stringify((d.generate.mock.calls[1] as any[])[0].messages)).toContain("says again what you already told the customer");
    expect(r.reply).not.toBe(again);
    expect(r.handoff).toBeTruthy();
  });
  it("said again, then something new: the new answer goes out", async () => {
    const at = new Date();
    H.history = [{ direction: "OUTBOUND", body: SAID, senderName: "AI Bot", createdAt: at }, { direction: "INBOUND", body: "הבסיס 18 על 35", createdAt: at }];
    const d = deps([respond({ reply: "צריך בדיקה לפי המידות של בסיס המכשיר כדי לוודא התאמה, רוחב ועומק." }), respond({ reply: "למידה 18 על 35 מתאים משטח הזזה, 149 ₪.", claims: [{ kind: "price", value: "149", sourceId: "P1" }] })]);
    const r = await runV3Turn({ ...IN, incomingMessage: "הבסיס 18 על 35" }, d);
    expect(r.reply).toBe("למידה 18 על 35 מתאים משטח הזזה, 149 ₪.");
  });
});

describe("★ a shared reel: what can be read is read, and it is asked about once (2026-11-29, prod One Of A Kind)", () => {
  const ctxOf = (d: any) => JSON.stringify((d.generate.mock.calls[0] as any[])[0].messages);
  it("the note tells the model it cannot watch it, to use the caption, and to ask about it once", async () => {
    H.stores = [];
    const d = deps([respond({ reply: "את השמלה הוורודה מהריל? יש לנו אותה במידות S עד L." })], { knowledge: vi.fn(async () => "") });
    await runV3Turn(say('[Shared reel: "שמלת ערב ורודה"]'), d);
    expect(ctxOf(d)).toContain("You cannot watch it");
    expect(ctxOf(d)).toContain("Never ask about the reel again");
    const other = deps([respond({ reply: "בשמחה." })]);
    await runV3Turn(say("מה שעות הפעילות?"), other);
    expect(ctxOf(other)).not.toContain(SHARED_MEDIA_NOTE.slice(0, 30));
  });
});

describe("★ Instagram context: the story or post she means is seen, and said only when it is (2026-12-14, B1.4)", () => {
  const ctxOf = (d: any) => JSON.stringify((d.generate.mock.calls[0] as any[])[0].messages);
  const IMG = "/api/uploads/0f8fad5b-d9cb-469f-a165-70867728950e.jpg";
  const part = { type: "image_url", image_url: { url: "data:image/png;base64,AAAA", detail: "auto" } };
  it("★ a reply to the brand's story with its picture attached: the story note, not \"you cannot see it\"", async () => {
    H.stores = [];
    const d = deps([respond({ reply: "כן, השמלה מהסטורי קיימת גם בשחור.", claims: [] })], { knowledge: vi.fn(async () => ""), businessLanguage: async () => "he", images: vi.fn(async () => ({ parts: [part], attached: ["s1"], failed: [] })) as any });
    H.history = [{ id: "s1", direction: "INBOUND", body: "יש את זה בשחור?", messageType: "text", mediaUrl: IMG, metadata: { igContext: { kind: "story_reply", mediaType: "image", mediaUrl: IMG } }, createdAt: new Date() }];
    await runV3Turn({ ...IN, incomingMessage: "יש את זה בשחור?" }, d);
    expect(ctxOf(d)).toContain("is a reply to one of the business's Instagram stories");
    expect(ctxOf(d)).not.toContain("You cannot watch it");
  });
  it("★ a shared post whose picture did not attach keeps the shared-media note and claims no picture", async () => {
    H.stores = [];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const d = deps([respond({ reply: "מה תרצי לדעת על הפוסט?", claims: [] })], { knowledge: vi.fn(async () => ""), businessLanguage: async () => "he", images: vi.fn(async () => ({ parts: [], attached: [], failed: [{ id: "p1", reason: "status" }] })) as any });
    H.history = [{ id: "p1", direction: "INBOUND", body: "[Shared post]", messageType: "text", mediaUrl: IMG, metadata: { igContext: { kind: "post_share", mediaType: "image", mediaUrl: IMG } }, createdAt: new Date() }];
    await runV3Turn({ ...IN, incomingMessage: "[Shared post]" }, d);
    expect(ctxOf(d)).toContain("You cannot watch it");
    for (const note of Object.values(IG_CONTEXT_NOTES)) expect(ctxOf(d)).not.toContain(note.split("\n")[1].slice(0, 40));
    warn.mockRestore();
  });
  it("a story reply whose image failed: no note claiming a picture", async () => {
    H.stores = [];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const d = deps([respond({ reply: "לאיזה פריט את מתכוונת?", claims: [] })], { knowledge: vi.fn(async () => ""), businessLanguage: async () => "he", images: vi.fn(async () => ({ parts: [], attached: [], failed: [{ id: "s1", reason: "status" }] })) as any });
    H.history = [{ id: "s1", direction: "INBOUND", body: "כמה זה?", messageType: "text", mediaUrl: IMG, metadata: { igContext: { kind: "story_reply", mediaType: "image", mediaUrl: IMG } }, createdAt: new Date() }];
    await runV3Turn({ ...IN, incomingMessage: "כמה זה?" }, d);
    expect(ctxOf(d)).not.toContain(IG_CONTEXT_NOTES.story_reply.split("\n")[1].slice(0, 40));
    warn.mockRestore();
  });
});

describe("★ which store product is in her picture: a fixed note, only when there is a picture (2026-12-14, P2)", () => {
  const ctxOf = (d: any) => JSON.stringify((d.generate.mock.calls[0] as any[])[0].messages);
  // Matching runs only for tenants with product cards on (Supervisor 12-14).
  beforeEach(() => { process.env.MESSAGING_CARDS = "on"; delete process.env.MESSAGING_CARDS_TENANTS; });
  afterEach(() => { delete process.env.MESSAGING_CARDS; delete process.env.MESSAGING_CARDS_TENANTS; });
  const IMG = "/api/uploads/0f8fad5b-d9cb-469f-a165-70867728950e.jpg";
  const part = { type: "image_url", image_url: { url: "data:image/png;base64,AAAA", detail: "auto" } };
  const photoTurn = (visual: any, reply = "זו השמלה שלנו, באיזו מידה?") => {
    H.stores = [];
    const d = deps([respond({ reply, claims: [] })], { knowledge: vi.fn(async () => ""), businessLanguage: async () => "he", images: vi.fn(async () => ({ parts: [part], attached: ["i1"], failed: [] })) as any, visual } as any);
    H.history = [{ id: "i1", direction: "INBOUND", body: "", messageType: "image", mediaUrl: IMG, metadata: {}, createdAt: new Date() }];
    return d;
  };
  const result = (confidence: string, ids: Array<[string, string]>) => ({ confidence, products: ids.map(([productId, title]) => ({ productId, storeKey: "s", title, imageUrl: null, permalink: null, score: 1 })), reason: "", described: null, candidates: 3, usage: { calls: 3, inputTokens: 0, outputTokens: 0, ms: 0 } });

  it("★ high: the product's catalogue title and id, and no price or stock in the note", async () => {
    const match = vi.fn(async () => result("high", [["p7", "Linen midi dress"]]));
    const d = photoTurn({ match });
    await runV3Turn({ ...IN, incomingMessage: "יש את זה?" }, d);
    expect(match).toHaveBeenCalledTimes(1);
    expect((match.mock.calls[0] as any)[1]).toMatchObject({ url: IMG, cacheKey: "msg:i1" });
    expect(ctxOf(d)).toContain('The picture shows this store product: \\"Linen midi dress\\" (product id p7)');
    expect(ctxOf(d)).toContain("never from this note");
  });
  it("★ a real turn (its rows loaded by id) matches her own photo (2026-12-14, test org A2: no match ever ran)", async () => {
    const match = vi.fn(async () => result("high", [["2544", "בלייזר סלינה בז'"]]));
    const d = photoTurn({ match });
    const prismaMod: any = await import("@chatcenter/shared");
    const findMany = prismaMod.prisma.message.findMany;
    findMany.mockClear();
    const r = await runV3Turn({ ...IN, incomingMessage: "מה הגקט הזה", inboundIds: ["i1"] }, d);
    const byId = findMany.mock.calls.map((c: any) => c[0]).find((q: any) => q?.where?.id?.in);
    expect(byId.select).toMatchObject({ direction: true, mediaUrl: true, messageType: true });
    expect(match).toHaveBeenCalledTimes(1);
    expect((r.trace as any).visualMatch).toMatchObject({ confidence: "high", products: ["2544"] });
  });
  it("★ medium (look-alikes, Omer 12-14): all of them offered as options, none singled out, never in stock before she chooses", async () => {
    const d = photoTurn({ match: vi.fn(async () => result("medium", [["p1", "Black dress"], ["p2", "White dress"]])) });
    await runV3Turn({ ...IN, incomingMessage: "יש את זה?" }, d);
    expect(ctxOf(d)).toContain("which look alike");
    expect(ctxOf(d)).toContain("(product id p1)");
    expect(ctxOf(d)).toContain("(product id p2)");
    expect(ctxOf(d)).toContain("Offer all of them to the customer as options");
    expect(ctxOf(d)).toContain("Do not single one out");
  });
  const look = (parts: Array<[string, "high" | "medium", Array<[string, string]>]>) => {
    const r: any = result("medium", parts.map(([, , ps]) => ps[0]));
    r.look = parts.map(([item, confidence, ps]) => ({ item, confidence, products: result("medium", ps).products, reason: "" }));
    return r;
  };
  const cardsOf = (send: any) => (send.mock.calls[0] as any)[0].products.map((x: any) => x.productId);
  it("★ a look (Omer 12-14): every item named and carded, high items first, each product once", async () => {
    const m = look([["pants", "medium", [["31", "מכנס רחב"], ["32", "מכנס ישר"]]], ["blazer", "high", [["21", "בלייזר סלינה"]]], ["shirt", "high", [["11", "חולצת פשתן"]]]]);
    const d = photoTurn({ match: vi.fn(async () => m) }, "איזה לוק יפה!");
    const sendShopifyProducts = vi.fn(async () => ({ ok: true }));
    (d as any).productTurn = vi.fn(async () => ({ sendShopifyProducts }));
    const r = await runV3Turn({ ...IN, incomingMessage: "יש לכם את זה?" }, d);
    expect(ctxOf(d)).toContain("a look with several items");
    expect(ctxOf(d)).toContain('- blazer: the store product \\"בלייזר סלינה\\" (product id 21)');
    expect(ctxOf(d)).toContain("- pants: possibly");
    expect(r.reply).toBe("איזה לוק יפה!\n• בלייזר סלינה\n• חולצת פשתן\n• מכנס רחב");
    expect((r.trace as any).picturePicks).toEqual({ source: "look", n: 3 });
    expect(cardsOf(sendShopifyProducts)).toEqual(["21", "11", "31"]);
  });
  it("a look the reply already names: nothing added, the cards still come", async () => {
    const said = "זה בלייזר סלינה עם חולצת פשתן";
    const m = look([["blazer", "high", [["21", "בלייזר סלינה"]]], ["shirt", "high", [["11", "חולצת פשתן"]]]]);
    const d = photoTurn({ match: vi.fn(async () => m) }, said);
    const sendShopifyProducts = vi.fn(async () => ({ ok: true }));
    (d as any).productTurn = vi.fn(async () => ({ sendShopifyProducts }));
    const r = await runV3Turn({ ...IN, incomingMessage: "יש לכם את זה?" }, d);
    expect(r.reply).toBe(said);
    expect((r.trace as any).mediumNamesAdded).toBeUndefined();
    expect(cardsOf(sendShopifyProducts).sort()).toEqual(["11", "21"]);
  });
  it("a look carries at most four cards; a medium match stays at three", async () => {
    const m = look([["a", "high", [["1", "מוצר אחד"]]], ["b", "high", [["2", "מוצר שתיים"]]], ["c", "high", [["3", "מוצר שלוש"]]], ["d", "high", [["4", "מוצר ארבע"]]], ["e", "high", [["5", "מוצר חמש"]]]]);
    const d1 = photoTurn({ match: vi.fn(async () => m) }, "יפה!");
    const s1 = vi.fn(async () => ({ ok: true }));
    (d1 as any).productTurn = vi.fn(async () => ({ sendShopifyProducts: s1 }));
    await runV3Turn({ ...IN, incomingMessage: "יש לכם את זה?" }, d1);
    expect(cardsOf(s1)).toEqual(["1", "2", "3", "4"]);
    const d2 = photoTurn({ match: vi.fn(async () => result("medium", [["1", "מוצר אחד"], ["2", "מוצר שתיים"], ["3", "מוצר שלוש"], ["4", "מוצר ארבע"]])) }, "יפה!");
    const s2 = vi.fn(async () => ({ ok: true }));
    (d2 as any).productTurn = vi.fn(async () => ({ sendShopifyProducts: s2 }));
    const r2 = await runV3Turn({ ...IN, incomingMessage: "יש לכם את זה?" }, d2);
    expect(cardsOf(s2)).toEqual(["1", "2", "3"]);
    expect((r2.trace as any).picturePicks).toEqual({ source: "medium", n: 3 });
  });
  it("no look and no medium: no picture picks, the reply unchanged", async () => {
    const d = photoTurn({ match: vi.fn(async () => result("none", [])) }, "מה שם הפריט?");
    const r = await runV3Turn({ ...IN, incomingMessage: "יש לכם את זה?" }, d);
    expect(r.reply).toBe("מה שם הפריט?");
    expect((r.trace as any).picturePicks).toBeUndefined();
  });
  it("★ medium answered with a bare \"which one?\": the names are added and both are carded (2026-12-14, out-2557)", async () => {
    const d = photoTurn({ match: vi.fn(async () => result("medium", [["2793", "שמלת לילך שחורה"], ["2557", "שמלת ארינה שחורה"]])) }, "לאיזה מהם התכוונת?");
    const sendShopifyProducts = vi.fn(async () => ({ ok: true }));
    (d as any).productTurn = vi.fn(async () => ({ sendShopifyProducts }));
    const r = await runV3Turn({ ...IN, incomingMessage: "יש את זה?" }, d);
    expect(r.reply).toBe("לאיזה מהם התכוונתם?\n• שמלת לילך שחורה\n• שמלת ארינה שחורה");
    expect((r.trace as any).mediumNamesAdded).toEqual(["2793", "2557"]);
    expect((sendShopifyProducts.mock.calls[0] as any)[0].products).toEqual([{ productId: "2793" }, { productId: "2557" }]);
  });
  it("★ a sure match the reply names: its card only, not its whole family (Omer's retest db62c082: 1 named, 4 carded)", async () => {
    const FAM = [["1047", "חולצת ואלרי פסים בז'/אפור"], ["1112", "חולצת ואלרי פסים שמנת/שחור"], ["1084", "חולצת ואלרי פסים חאקי/שמנת"], ["1023", "חולצת ואלרי פסים חום/כחול"]].map(([ref, title]) => ({ ref, title, url: null, handle: null }));
    const said = "כן, זו חולצת ואלרי פסים בז׳/אפור. הקישור אליה מופיע בכרטיס.";
    const d = photoTurn({ match: vi.fn(async () => result("high", [["1047", "חולצת ואלרי פסים בז'/אפור"]])) }, said);
    const sendShopifyProducts = vi.fn(async () => ({ ok: true }));
    (d as any).productTurn = vi.fn(async () => ({ sendShopifyProducts }));
    (d as any).catalogue = vi.fn(() => FAM);
    await runV3Turn({ ...IN, incomingMessage: "יש קישור לחולצה?" }, d);
    expect(cardsOf(sendShopifyProducts)).toEqual(["1047"]);
  });
  it("★ a picture of her own in the turn: the product in play from earlier turns is not the focus (P0 4f6fac07)", async () => {
    H.state = { ...H.state, facts: { "_v3.focus": "ג'קט בומבר דאלי חום כהה" }, offeredItems: [{ ref: "2849", title: "ג'קט בומבר דאלי חום כהה", at: new Date().toISOString() }] };
    const d = photoTurn({ match: vi.fn(async () => result("high", [["1047", "חולצת ואלרי פסים בז'/אפור"]])) }, "זו חולצת ואלרי פסים בז׳/אפור.");
    const r = await runV3Turn({ ...IN, incomingMessage: "ויש קישור לחולצה הזו?" }, d);
    expect((r.trace as any).inPlay).toBeNull();
  });
  it("★ look-alikes: the cards are exactly the options the text names (Supervisor 12-15, dev …9b8: 2 named, 4 carded)", async () => {
    const said = "החולצה נראית כמו אחת מאלה: חולצת ואלרי פסים בז׳/אפור או חולצת ואלרי פסים שמנת/שחור. איזו מהן?";
    const d = photoTurn({ match: vi.fn(async () => result("medium", [["1047", "חולצת ואלרי פסים בז׳/אפור"], ["1112", "חולצת ואלרי פסים שמנת/שחור"], ["1084", "חולצת ואלרי פסים חאקי/שמנת"]])) }, said);
    const sendShopifyProducts = vi.fn(async () => ({ ok: true }));
    (d as any).productTurn = vi.fn(async () => ({ sendShopifyProducts }));
    const r = await runV3Turn({ ...IN, incomingMessage: "מה הקישור לחולצה?" }, d);
    expect(r.reply).toBe(said);
    expect(cardsOf(sendShopifyProducts)).toEqual(["1047", "1112"]);
  });
  it("medium answered by name: the text stays as written, the cards still come", async () => {
    const said = "זו שמלת לילך שחורה או שמלת ארינה שחורה?";
    const d = photoTurn({ match: vi.fn(async () => result("medium", [["2793", "שמלת לילך שחורה"], ["2557", "שמלת ארינה שחורה"]])) }, said);
    const sendShopifyProducts = vi.fn(async () => ({ ok: true }));
    (d as any).productTurn = vi.fn(async () => ({ sendShopifyProducts }));
    const r = await runV3Turn({ ...IN, incomingMessage: "יש את זה?" }, d);
    expect(r.reply).toBe(said);
    expect((r.trace as any).mediumNamesAdded).toBeUndefined();
    expect((sendShopifyProducts.mock.calls[0] as any)[0].products.map((x: any) => x.productId).sort()).toEqual(["2557", "2793"]);
  });
  it("high adds nothing: no names list", async () => {
    const d = photoTurn({ match: vi.fn(async () => result("high", [["p7", "Linen midi dress"]])) }, "באיזו מידה?");
    const r = await runV3Turn({ ...IN, incomingMessage: "יש את זה?" }, d);
    expect(r.reply).toBe("באיזו מידה?");
  });
  it("★ high on a store product: it is read by id and its stock is a source (2026-12-14, ec0e14cc handed over for no stock data)", async () => {
    const match = vi.fn(async () => result("high", [["2544", "בלייזר סלינה בז׳"]]));
    const adapter = vi.fn(async (a: any) => a.toolFunctionName === "woocommerce.get_product" && a.args.product_id === "2544"
      ? { ok: true, result: { id: 2544, name: "בלייזר סלינה בז׳", price: "270", stock_status: "instock" } }
      : { ok: true, result: [] });
    const d = photoTurn({ match });
    (d as any).adapter = adapter;
    H.stores = [{ integration: { slug: "woocommerce" } }];
    await runV3Turn({ ...IN, incomingMessage: "יש לכם את זה?" }, d);
    expect(adapter.mock.calls.some((c: any) => c[0].toolFunctionName === "woocommerce.get_product" && c[0].args.product_id === "2544")).toBe(true);
    expect(ctxOf(d)).toContain("[M1] Product: בלייזר סלינה בז׳ (the product in the customer's picture)");
    expect(ctxOf(d)).toContain("instock");
  });
  it("★ the same on a Shopify store: shopify.get_product by id, [M1] with its stock", async () => {
    const match = vi.fn(async () => result("high", [["7712345678", "Wool coat"]]));
    const adapter = vi.fn(async (a: any) => a.toolFunctionName === "shopify.get_product" && a.args.product_id === "7712345678"
      ? { ok: true, result: { id: "7712345678", title: "Wool coat", handle: "wool-coat", price: "480.00", available: true, inventory: 4 } }
      : { ok: true, result: [] });
    const d = photoTurn({ match });
    (d as any).adapter = adapter;
    H.stores = [{ integration: { slug: "shopify" } }];
    await runV3Turn({ ...IN, incomingMessage: "יש לכם את זה?" }, d);
    expect(adapter.mock.calls.some((c: any) => c[0].toolFunctionName === "shopify.get_product")).toBe(true);
    expect(ctxOf(d)).toContain("[M1] Product: Wool coat (the product in the customer's picture)");
    expect(ctxOf(d)).toContain("480.00");
  });
  it("a store that cannot read a product by id reads nothing; the note stays", async () => {
    const adapter = vi.fn(async () => ({ ok: true, result: [] }));
    const d = photoTurn({ match: vi.fn(async () => result("high", [["9", "Linen dress"]])) });
    (d as any).adapter = adapter;
    H.stores = [{ integration: { slug: "baldar" } }];
    await runV3Turn({ ...IN, incomingMessage: "יש לכם את זה?" }, d);
    expect(adapter.mock.calls.some((c: any) => /get_product|get_item/.test(c[0].toolFunctionName))).toBe(false);
    expect(ctxOf(d)).toContain("The picture shows this store product");
  });
  it("a possible (not high) match reads nothing", async () => {
    const adapter = vi.fn(async () => ({ ok: true, result: [] }));
    const d = photoTurn({ match: vi.fn(async () => result("possible", [["2544", "a"], ["2545", "b"]])) });
    (d as any).adapter = adapter;
    H.stores = [{ integration: { slug: "woocommerce" } }];
    await runV3Turn({ ...IN, incomingMessage: "יש לכם את זה?" }, d);
    expect(adapter.mock.calls.some((c: any) => c[0].toolFunctionName === "woocommerce.get_product")).toBe(false);
    expect(ctxOf(d)).not.toContain("[M1]");
  });
  it("none in time: no product named; the finding only when a comparison ran, never for a failure (Supervisor 12-14)", async () => {
    const d = photoTurn({ match: vi.fn(async () => ({ ...result("none", []), reason: "None of the candidates is the same product." })) });
    await runV3Turn({ ...IN, incomingMessage: "יש את זה?" }, d);
    expect(ctxOf(d)).not.toContain("The picture shows this store product");
    expect(ctxOf(d)).toContain("checked against the store's catalogue");
    for (const reason of ["image_unreadable", "no_catalogue", "error: socket hang up"]) {
      const d2 = photoTurn({ match: vi.fn(async () => ({ ...result("none", []), reason })) });
      await runV3Turn({ ...IN, incomingMessage: "יש את זה?" }, d2);
      expect(ctxOf(d2)).not.toContain("found no close match for the picture");
    }
  });
  // Not found, two drafts: a picture turn answered with a description only gets ONE round to ask (2026-12-14, st-not-1917).
  const notFoundTurn = (replies: string[]) => {
    H.stores = [];
    const d = deps(replies.map((reply, i) => respond({ reply, claims: [] }, i ? `r${i + 1}` : undefined)), { knowledge: vi.fn(async () => ""), businessLanguage: async () => "he", images: vi.fn(async () => ({ parts: [part], attached: ["i1"], failed: [] })) as any, visual: { match: vi.fn(async () => ({ ...result("none", []), reason: "None of the candidates is the same product." })) } } as any);
    H.history = [{ id: "i1", direction: "INBOUND", body: "", messageType: "image", mediaUrl: IMG, metadata: {}, createdAt: new Date() }];
    return d;
  };
  it("★ not found, a reply that only describes the picture: ONE round, and the draft that asks goes (st-not-1917)", async () => {
    const d = notFoundTurn(["בתמונה נראה סט שחור של טופ ספורט וטייץ.", "בתמונה נראה סט שחור של טופ ספורט וטייץ. איך קוראים לפריט, או שיש לך קישור אליו?"]);
    const r = await runV3Turn({ ...IN, incomingMessage: "" }, d);
    expect(d.generate).toHaveBeenCalledTimes(2);
    expect(JSON.stringify((d.generate.mock.calls[1] as any)[0].messages.at(-1))).toContain("ask her for the item's name or a link");
    expect(r.reply).toBe("בתמונה נראה סט שחור של טופ ספורט וטייץ. איך קוראים לפריט, או שיש לכם קישור אליו?"); // her address unknown: the plural (12-15)
    expect((r.trace as any).pictureAskRound).toEqual({ ok: true });
  });
  it("not found, a reply that already asks: no round", async () => {
    const d = notFoundTurn(["בתמונה נראה סט שחור. יש לך את שם הפריט או קישור?"]);
    const r = await runV3Turn({ ...IN, incomingMessage: "" }, d);
    expect(d.generate).toHaveBeenCalledTimes(1);
    expect((r.trace as any).pictureAskRound).toBeUndefined();
  });
  it("the round's draft still asks nothing: the first reply stands, marked", async () => {
    const d = notFoundTurn(["בתמונה נראה סט שחור של טופ ספורט.", "בתמונה נראה סט שחור של טופ ספורט עם כתפיות."]);
    const r = await runV3Turn({ ...IN, incomingMessage: "" }, d);
    expect(r.reply).toBe("בתמונה נראה סט שחור של טופ ספורט.");
    expect((r.trace as any).pictureAskRound).toEqual({ ok: false });
  });
  it("a high match never gets the round", async () => {
    const d = photoTurn({ match: vi.fn(async () => result("high", [["p7", "Linen midi dress"]])) }, "זו שמלת לינן מידי.");
    const r = await runV3Turn({ ...IN, incomingMessage: "" }, d);
    expect((r.trace as any).pictureAskRound).toBeUndefined();
  });
  it("★ a late match: no product named, the late note, and the reply waits no longer than the cap", async () => {
    process.env.VISUAL_MATCH_WAIT_MS = "60";
    try {
      const d = photoTurn({ match: vi.fn(() => new Promise(() => {})) });
      const t0 = Date.now();
      await runV3Turn({ ...IN, incomingMessage: "יש את זה?" }, d);
      expect(Date.now() - t0).toBeLessThan(2000);
      expect(ctxOf(d)).not.toContain("The picture shows this store product");
      expect(ctxOf(d)).toContain("the store's photo check did not finish in time");
    } finally { delete process.env.VISUAL_MATCH_WAIT_MS; }
  });
  it("★ a tenant without product cards (switch unset, or not in the list): never matched, no note", async () => {
    for (const set of [() => { delete process.env.MESSAGING_CARDS; }, () => { process.env.MESSAGING_CARDS_TENANTS = "someone-else"; }]) {
      set();
      const match = vi.fn(async () => result("high", [["p7", "Linen midi dress"]]));
      const d = photoTurn({ match });
      await runV3Turn({ ...IN, incomingMessage: "יש את זה?" }, d);
      expect(match).not.toHaveBeenCalled();
      expect(ctxOf(d)).not.toContain("The picture shows this store product");
      process.env.MESSAGING_CARDS = "on"; delete process.env.MESSAGING_CARDS_TENANTS;
    }
  });
  describe("★ the wait runs from her message; a late match neither claims nor denies (Supervisor 12-14, set 1)", () => {
    afterEach(() => { delete process.env.VISUAL_MATCH_WAIT_MS; });
    const slow = (ms: number, r: any) => vi.fn(() => new Promise((res) => setTimeout(() => res(r), ms)));
    it("her message came most of the wait ago: only the rest is waited, then the late note", async () => {
      process.env.VISUAL_MATCH_WAIT_MS = "400";
      const match = slow(250, result("high", [["p7", "Linen midi dress"]]));
      const d = photoTurn({ match });
      H.history[0].createdAt = new Date(Date.now() - 350);
      const r = await runV3Turn({ ...IN, incomingMessage: "יש את זה?" }, d);
      expect((r.trace as any).visualMatch).toMatchObject({ late: true });
      expect((r.trace as any).visualMatch.fromInboundMs).toBeGreaterThanOrEqual(300);
      expect(ctxOf(d)).toContain("the store's photo check did not finish in time");
      expect(ctxOf(d)).toContain("Do not say whether this item is or is not sold here");
      expect(ctxOf(d)).not.toContain("Linen midi dress");
    });
    it("a replay of an old message waits from now, not from its old time", async () => {
      process.env.VISUAL_MATCH_WAIT_MS = "400";
      const match = slow(100, result("high", [["p7", "Linen midi dress"]]));
      const d = photoTurn({ match });
      H.history[0].createdAt = new Date("2026-01-01T10:00:00Z");
      const r = await runV3Turn({ ...IN, incomingMessage: "יש את זה?", replay: { asOf: new Date("2026-01-01T10:00:05Z") } }, d);
      expect((r.trace as any).visualMatch).toMatchObject({ confidence: "high", products: ["p7"], fromInboundMs: 0 });
    });
    it("a live turn whose message came long ago still waits a little (a fifth, at most 3 s)", async () => {
      process.env.VISUAL_MATCH_WAIT_MS = "500";
      const match = slow(40, result("high", [["p7", "Linen midi dress"]]));
      const d = photoTurn({ match });
      H.history[0].createdAt = new Date(Date.now() - 60_000);
      const r = await runV3Turn({ ...IN, incomingMessage: "יש את זה?" }, d);
      expect((r.trace as any).visualMatch).toMatchObject({ confidence: "high" });
    });
    it("in time and none: the not-found note, which still never claims it is not sold (a none can be a shortlist miss)", async () => {
      const d = photoTurn({ match: vi.fn(async () => ({ ...result("none", []), reason: "None of the candidates has the cream hoodie in the picture." })) });
      await runV3Turn({ ...IN, incomingMessage: "יש את זה?" }, d);
      expect(ctxOf(d)).toContain("found no close match for the picture. Do NOT say it is or is not sold here");
    });
    it("a question a turn later is about her photo: the earlier photo is matched (its late result is cached by message id)", async () => {
      const match = vi.fn(async () => result("high", [["p7", "Linen midi dress"]]));
      const d = photoTurn({ match });
      H.history = [
        { id: "i1", direction: "INBOUND", body: "", messageType: "image", mediaUrl: IMG, metadata: {}, createdAt: new Date(Date.now() - 30_000) },
        { id: "o1", direction: "OUTBOUND", body: "...", messageType: "text", createdAt: new Date(Date.now() - 20_000) },
        { id: "t2", direction: "INBOUND", body: "וכמה הוא עולה?", messageType: "text", createdAt: new Date() },
      ];
      const r = await runV3Turn({ ...IN, incomingMessage: "וכמה הוא עולה?" }, d);
      expect((match.mock.calls[0] as any)[1]).toMatchObject({ cacheKey: "msg:i1" });
      expect((r.trace as any).visualMatch).toMatchObject({ confidence: "high", products: ["p7"] });
    });
  });
  it("★ no picture in the turn: never called", async () => {
    H.stores = [];
    const match = vi.fn();
    const d = deps([respond({ reply: "כן", claims: [] })], { knowledge: vi.fn(async () => ""), businessLanguage: async () => "he", visual: { match } } as any);
    H.history = [{ id: "t1", direction: "INBOUND", body: "יש משלוח?", messageType: "text", createdAt: new Date() }];
    await runV3Turn({ ...IN, incomingMessage: "יש משלוח?" }, d);
    expect(match).not.toHaveBeenCalled();
  });
  it("★ the story she replies to, confirmed by the owner: that product, no model call", async () => {
    H.stores = [];
    const match = vi.fn();
    const confirmed = vi.fn(async () => [{ productId: "p9", title: "Cloud hoodie" }]);
    const d = deps([respond({ reply: "כן!", claims: [] })], { knowledge: vi.fn(async () => ""), businessLanguage: async () => "he", images: vi.fn(async () => ({ parts: [part], attached: ["s1"], failed: [] })) as any, visual: { match, confirmed } } as any);
    H.history = [{ id: "s1", direction: "INBOUND", body: "יש במידה M?", messageType: "text", mediaUrl: IMG, metadata: { igContext: { kind: "story_reply", mediaId: "st9", mediaType: "image", mediaUrl: IMG } }, createdAt: new Date() }];
    await runV3Turn({ ...IN, incomingMessage: "יש במידה M?" }, d);
    expect(confirmed).toHaveBeenCalledWith(IN.tenantId, "st9");
    expect(match).not.toHaveBeenCalled();
    expect(ctxOf(d)).toContain("(product id p9)");
  });
});

describe("★ the NE'A two-turn sequence, as the prod replay ran it (2026-11-29: turn 2 still handed over)", () => {
  const ctxOf = (d: any) => JSON.stringify((d.generate.mock.calls[0] as any[])[0].messages);
  const RATES = "Zone: ישראל (IL)\n- משלוח עד הבית: cost 30\n- משלוח חינם: free, for orders from 399";
  // The turn hours before the replay's clock: the replay's own time is what counts.
  const replayTurn = () => {
    const asOf = new Date(Date.now() - 3 * 3600_000);
    H.history = [
      { direction: "INBOUND", body: "וכמה עולה משלוח", createdAt: new Date(asOf.getTime() - 60_000) },
      { direction: "OUTBOUND", body: "יש משלוח חינם בקנייה מעל ₪399.", senderName: "AI Bot", createdAt: new Date(asOf.getTime() - 30_000) },
      { direction: "INBOUND", body: "ואם מזמינה בפחות", createdAt: asOf },
    ];
    return { ...IN, incomingMessage: "ואם מזמינה בפחות", replay: { asOf } };
  };
  it("the cue: a short follow-up of the bot's own shipping line", () => {
    expect(shippingFollowUp("ואם מזמינה בפחות", "יש משלוח חינם בקנייה מעל ₪399.", false)).toBe(true);
    expect(shippingFollowUp("ואם בצבע כחול?", "יש לנו את זה באדום ובשחור.", false)).toBe(false);
    expect(shippingFollowUp("תודה רבה על העזרה שלך היום באמת שמחתי מאוד", "יש משלוח חינם מעל 399.", false)).toBe(false);
  });
  it("★ no earlier message of hers to fold (the shipping line was the bot's own, unasked): the bot's line alone cues the read", async () => {
    const at = new Date();
    H.history = [
      { direction: "OUTBOUND", body: "יש משלוח חינם בקנייה מעל ₪399.", senderName: "AI Bot", createdAt: new Date(at.getTime() - 30_000) },
      { direction: "INBOUND", body: "ואם מזמינה בפחות", createdAt: at },
    ];
    const shippingRates = vi.fn(async () => RATES);
    const d = deps([respond({ reply: "בהזמנה מתחת ל-399 ₪ המשלוח עד הבית עולה 30 ₪.", claims: [{ kind: "price", value: "30", sourceId: "SH1" }] })], { knowledge: vi.fn(async () => ""), shippingRates });
    const r = await runV3Turn({ ...IN, incomingMessage: "ואם מזמינה בפחות" }, d);
    expect((r.trace as any).followUpQuery).toBeUndefined();
    expect(shippingRates).toHaveBeenCalled();
  });
  it("★ replayed hours later: the follow-up folds, the store's rates are read and the price below the threshold is answered", async () => {
    const shippingRates = vi.fn(async () => RATES);
    const d = deps([respond({ reply: "בהזמנה מתחת ל-399 ₪ המשלוח עד הבית עולה 30 ₪.", claims: [{ kind: "price", value: "30", sourceId: "SH1" }] })], {
      knowledge: vi.fn(async () => "### Source 1: משלוחים\nהמחירים אינם כוללים דמי משלוח. משלוח חינם בקנייה מעל ₪399."), shippingRates,
    });
    const r = await runV3Turn(replayTurn() as any, d);
    expect((r.trace as any).followUpQuery).toContain("וכמה עולה משלוח");
    expect(shippingRates).toHaveBeenCalled();
    expect(ctxOf(d)).toContain("cost 30");
    expect(r.handoff).toBeFalsy();
  });
  it("★ rates unreadable and the model hands over for the price: it gets its round, and the checkout fact answers", async () => {
    const d = deps([
      respond({ reply: "", handoff: "missing_fact: מחיר המשלוח בהזמנה מתחת ל־399 ₪ לא מופיע במידע הזמין" }),
      respond({ reply: "יש משלוח חינם בקנייה מעל 399 ₪; בהזמנה קטנה יותר עלות המשלוח מוצגת בקופה, לפני התשלום.", claims: [{ kind: "fact", value: "shown at checkout", sourceId: "SH2" }] }),
    ], { knowledge: vi.fn(async () => "### Source 1: משלוחים\nמשלוח חינם בקנייה מעל ₪399."), shippingRates: vi.fn(async () => null) });
    const r = await runV3Turn(replayTurn() as any, d);
    expect((r.trace as any).shippingAsk).toEqual({ rates: false });
    expect(resolvableHandoff("missing_fact: מחיר המשלוח מתחת ל־399 לא מופיע", { shippingAsk: { rates: false } })).toBe(true);
    expect(resolvableHandoff("missing_fact: מחיר המשלוח מתחת ל־399 לא מופיע", {})).toBe(false);
    expect(r.handoff).toBeFalsy();
    expect(r.reply).toContain("מוצגת בקופה");
  });
});

describe("★ the replay of 3d518c4c: four new hand-overs (2026-11-29)", () => {
  const at = new Date();
  it("asked again: most of her words in one of her own earlier messages, two at least", () => {
    expect(asksAgain("איזה גוונים יש למייקאפ פודרה?", ["אילו גוונים יש במייקאפ הפודרה?"])).toBe(true);
    expect(asksAgain("משטח ההזזה מתאים לבלנדר שלי?", ["האם משטח ההזזה מתאים לבלנדר שלי?"])).toBe(true);
    expect(asksAgain("אז מתאים או לא?", ["זה מתאים לבלנדר שלי?"])).toBe(false);
    expect(asksAgain("ומה המחיר של הסומק?", ["אילו גוונים יש במייקאפ הפודרה?"])).toBe(false);
    expect(asksAgain("גוונים?", ["אילו גוונים יש?"])).toBe(false);
  });
  it("★ 61fe67: she asks the same again: the earlier answer said again goes out, no hand-over", async () => {
    const SAID = "כדי לוודא התאמה צריך בדיקה לפי המידות של בסיס המכשיר, רוחב ועומק בסנטימטרים.";
    H.history = [
      { direction: "INBOUND", body: "האם משטח ההזזה מתאים לבלנדר שלי?", createdAt: at },
      { direction: "OUTBOUND", body: SAID, senderName: "AI Bot", createdAt: at },
      { direction: "INBOUND", body: "משטח ההזזה מתאים לבלנדר שלי?", createdAt: at },
    ];
    const again = "צריך בדיקה לפי המידות של בסיס המכשיר כדי לוודא התאמה, רוחב ועומק בסנטימטרים.";
    const d = deps([respond({ reply: again }), respond({ reply: again })], { knowledge: vi.fn(async () => "") });
    const r = await runV3Turn({ ...IN, incomingMessage: "משטח ההזזה מתאים לבלנדר שלי?" }, d);
    expect(JSON.stringify(d.generate.mock.calls.map((c: any) => c[0].messages))).not.toContain("says again what you already told the customer");
    expect(r.handoff).toBeFalsy();
    expect(r.reply).toBe(again);
  });
  it("named across scripts: a Hebrew word with a Latin title word's consonants; the product in play, short or common words are not", () => {
    const CAT = [{ ref: "970", title: "קיט שיזוף" }, { ref: "1100", title: "קיט must have" }, { ref: "1079", title: "סומק קרמי" }, { ref: "968", title: "טוש נמשים - Chanis' mine freckles" }];
    expect(namedAcrossScripts("מה המאסט הבסיסי של חני? פודרה כבר יש לי כמה זה עולה?", CAT).map((p) => p.ref)).toEqual(["1100"]);
    expect(namedAcrossScripts("כמה עולה הפרקלס?", CAT).map((p) => p.ref)).toEqual(["968"]);
    expect(namedAcrossScripts("מה המאסט הבסיסי?", CAT, ["1100"])).toEqual([]);
    expect(namedAcrossScripts("כמה עולה הסומק הקרמי?", CAT)).toEqual([]);
    expect(namedAcrossScripts("יש לכם מסטיק?", CAT)).toEqual([]);
    expect(namedAcrossScripts("what is the must have kit?", CAT)).toEqual([]);
  });
  it("★ e8602b: a price handed over as missing for a product she named in Hebrew letters: the wider look reads it by id, and the answer is from it", async () => {
    const CAT = [{ ref: "970", title: "קיט שיזוף" }, { ref: "1100", title: "קיט must have" }];
    const ask = "מה המאסט הבסיסי של חני? כמה זה עולה?";
    H.history = [{ direction: "INBOUND", body: ask, createdAt: at }];
    const adapter = vi.fn(async (o: any) => (o.toolFunctionName === "woocommerce.get_product" && String(o.args?.product_id) === "1100"
      ? { ok: true, result: { id: 1100, name: "קיט must have", price: "694", stock_status: "instock" } } : { ok: true, result: [] }));
    const d = deps([
      respond({ reply: "", handoff: "missing_fact: מחיר המאסט הבסיסי אינו מצוין" }),
      respond({ reply: "קיט must have עולה 694 ₪.", claims: [{ kind: "price", value: "694", sourceId: "LP1" }] }, "r2"),
    ], { adapter, knowledge: vi.fn(async () => "### Source 1: המוצרים שלנו\nאיפור טבעי ליום יום."), productTurn: vi.fn(async () => ({ provider: "woocommerce", storeUrl: "https://store.example" })), catalogue: vi.fn(() => CAT) });
    const r = await runV3Turn({ ...IN, incomingMessage: ask }, d);
    expect(adapter.mock.calls.some((c: any) => c[0].toolFunctionName === "woocommerce.get_product" && String(c[0].args?.product_id) === "1100")).toBe(true);
    expect((r.trace as any).lookedBeforeHandoff).toMatchObject({ wider: true, products: true, named: ["קיט must have"] });
    expect(String((d.generate.mock.calls[1] as any)[0].messages.at(-1).content)).toContain("694");
    expect(r.handoff).toBeNull();
    expect(r.reply).toContain("694");
  });
  it("★ lck9hr: an ask worded as advice is never beside the hand-over line", async () => {
    const ask = "ביום חמישי הזמנתי 3 יחידות ומגיעה לי הרביעית מתנה, איך מקבלים אותה?";
    H.history = [{ direction: "INBOUND", body: ask, createdAt: at }];
    const d = deps([respond({ reply: "תנאי המבצע לא מופיעים במידע. כדאי לציין את מספר ההזמנה כדי שאפשר יהיה לבדוק את הזכאות.", handoff: "missing_fact: תנאי המבצע לא מופיעים" })], { knowledge: vi.fn(async () => "### Source 1: משלוחים\nמשלוח חינם מעל 399.") });
    const r = await runV3Turn({ ...IN, incomingMessage: ask }, d);
    expect(r.handoff).toBeTruthy();
    expect(r.reply).not.toContain("כדאי לציין");
  });
});

describe("★ the owner's opener on the first reply (2026-11-30, Alea and Noa)", () => {
  const ALEA = "תמיד להתחיל שיחה בצורה ידידותית עם בוקר טוב , צהריים טובים , ערב טוב או שלום יקירה";
  const NOA = "לפתוח שיחות כמו היי איזה כיף!! וכדומה אפשר גם להוסיף :)";
  const at = (h: number) => Date.UTC(2026, 10, 30, h - 2, 0, 0);
  it("Alea: the opener for the hour first; the draft's greeting replaced, never doubled; one that has it kept", async () => {
    const { withOwnerOpener } = await import("../services/reply-engine/v3/engine");
    const { ownerOpener } = await import("../services/reply-engine/owner-rules");
    const o = ownerOpener([ALEA]);
    expect(withOwnerOpener("היי! יש את זה במלאי בכחול.", o, at(8), "Asia/Jerusalem")).toBe("בוקר טוב יש את זה במלאי בכחול.");
    expect(withOwnerOpener("יש את זה במלאי בכחול.", o, at(19), "Asia/Jerusalem")).toBe("ערב טוב יש את זה במלאי בכחול.");
    expect(withOwnerOpener("בוקר טוב! יש במלאי.", o, at(19), "Asia/Jerusalem")).toBe("ערב טוב יש במלאי.");
    expect(withOwnerOpener("ערב טוב, יש במלאי.", o, at(19), "Asia/Jerusalem")).toBe("ערב טוב, יש במלאי.");
    expect(withOwnerOpener("יש במלאי.", null, at(8), "Asia/Jerusalem")).toBe("יש במלאי.");
  });
  it("Noa: an example of the kind; a draft that opens the same way stands, one with no greeting gets her words", async () => {
    const { withOwnerOpener } = await import("../services/reply-engine/v3/engine");
    const { ownerOpener } = await import("../services/reply-engine/owner-rules");
    const o = ownerOpener([NOA]);
    expect(withOwnerOpener("היי, איזה כיף שכתבת! יש במלאי.", o, at(8), "Asia/Jerusalem")).toBe("היי, איזה כיף שכתבת! יש במלאי.");
    expect(withOwnerOpener("יש במלאי בכחול.", o, at(8), "Asia/Jerusalem")).toBe("היי איזה כיף!! יש במלאי בכחול.");
    expect(withOwnerOpener("שלום, יש במלאי.", o, at(8), "Asia/Jerusalem")).toBe("היי איזה כיף!! יש במלאי.");
  });
  it("a flow step, the system or a broadcast before the bot is no reply: the opener still fires", async () => {
    const { repliedBefore } = await import("../services/reply-engine/v3/engine");
    expect(repliedBefore([{ direction: "OUTBOUND", senderName: "Flow" }, { direction: "INBOUND" }])).toBe(false);
    expect(repliedBefore([{ direction: "OUTBOUND", senderName: "System" }])).toBe(false);
    expect(repliedBefore([{ direction: "OUTBOUND", senderName: "AI Bot" }])).toBe(true);
    expect(repliedBefore([{ direction: "OUTBOUND", senderName: "liat@shop.co.il" }])).toBe(true);
  });
  it("in a turn: Alea's rule, her flow's greeting before it, an evening clock", async () => {
    H.agent = { customGuardrails: [ALEA] };
    const d = deps([respond({ reply: "היי, במה אפשר לעזור?" })], { images: vi.fn(async () => []), timeZone: async () => "Asia/Jerusalem", now: () => at(19) } as any);
    H.history = [{ id: "f1", direction: "OUTBOUND", senderName: "Flow", body: "היי דנה!", createdAt: new Date(at(19) - 60_000) }, { id: "q1", direction: "INBOUND", body: "היי", createdAt: new Date(at(19)) }];
    const r = await runV3Turn({ ...IN, incomingMessage: "היי" }, d);
    // Small talk sends its fixed line ("היי, איך אפשר לעזור?"): its greeting replaced, not doubled.
    expect(r.reply).toBe("ערב טוב איך אפשר לעזור?");
    expect((r.trace as any).ownerOpener).toBe(true);
  });
});

describe("★ the owner's question list holds on what goes out (1b, 2026-11-30, Noa)", () => {
  it("asked of the model in the context, and set in code when the draft joined them", async () => {
    H.rules = ["אם אתה שואל שאלות תכתוב בנקודות לדוגמא: 1. 2. 3."];
    const d = deps([respond({ reply: "בשמחה! לאיזה אירוע זה? ובאיזה צבע?" })], { images: vi.fn(async () => []) });
    H.history = [{ id: "o1", direction: "OUTBOUND", senderName: "AI Bot", body: "היי!", createdAt: new Date(Date.now() - 60_000) }, { id: "q1", direction: "INBOUND", body: "אני מחפשת שמלה", createdAt: new Date() }];
    const r = await runV3Turn({ ...IN, incomingMessage: "אני מחפשת שמלה" }, d);
    const sent = JSON.stringify((d.generate.mock.calls[0] as any)[0].messages);
    expect(sent).toMatch(/The business's rule for questions/);
    expect(r.reply).toBe("בשמחה!\n1. לאיזה אירוע זה?\n2. ובאיזה צבע?");
    expect((r.trace as any).ownerStyle).toMatchObject({ questionList: "set" });
    H.rules = [];
  });
});

describe("★ a voice note in the turn (item 3, 2026-11-30)", () => {
  it("its transcript is the customer's words, marked, with the confirm-numbers note", async () => {
    const transcribe = vi.fn(async () => ({ texts: new Map([["v1", "איפה ההזמנה שלי? מספר 2611180"]]), failed: [] }));
    const d = deps([respond({ reply: "בודקת, מה השם על ההזמנה?" })], { images: vi.fn(async () => []), transcribe } as any);
    H.history = [{ id: "v1", direction: "INBOUND", body: "[Voice message]", messageType: "audio", mediaUrl: "/api/uploads/0f8fad5b-d9cb-469f-a165-70867728950e.ogg", createdAt: new Date() }];
    const r = await runV3Turn({ ...IN, incomingMessage: "[Voice message]" }, d);
    const sent = JSON.stringify((d.generate.mock.calls[0] as any)[0].messages);
    expect(sent).toMatch(/Voice message, transcribed automatically: names, numbers and places may be misheard\] איפה ההזמנה שלי\?/);
    expect(sent).toMatch(/say it back and ask the customer to confirm it/);
    expect((r.trace as any).voice).toMatchObject({ notes: 1, heard: 1, empty: 0 });
  });
  it("an empty transcript: ask once to write it, never guess", async () => {
    const transcribe = vi.fn(async () => ({ texts: new Map([["v1", ""]]), failed: [] }));
    const d = deps([respond({ reply: "לא הצלחתי לשמוע, אפשר לכתוב?" })], { images: vi.fn(async () => []), transcribe } as any);
    H.history = [{ id: "v1", direction: "INBOUND", body: "[Voice message]", messageType: "audio", createdAt: new Date() }];
    await runV3Turn({ ...IN, incomingMessage: "[Voice message]" }, d);
    expect(JSON.stringify((d.generate.mock.calls[0] as any)[0].messages)).toMatch(/Never guess what it said/);
  });
});

describe("★ the replay of Smoovee's voice turn (2026-12-09): \"בוא ננסה לבדוק על משטח לטמי 4\"", () => {
  it("every search reads her words, never the note's label; the model is told the business spells it \"תמי\"", async () => {
    const transcribe = vi.fn(async () => ({ texts: new Map([["v1", "בוא ננסה לבדוק על משטח לטמי 4"]]), failed: [] }));
    const d = deps([respond({ reply: "לתמי 4 מתאימה סמובי אלכסה.", claims: [{ kind: "fact", value: "תמי 4: סמובי אלכסה", sourceId: "K1" }] })], { images: vi.fn(async () => []), transcribe } as any);
    d.knowledge = vi.fn(async () => "### Source 1: התאמות\nתמי 4 באבלס: סמובי אלכסה");
    H.history = [{ id: "v1", direction: "INBOUND", body: "[Voice message]", messageType: "audio", createdAt: new Date() }];
    const r = await runV3Turn({ ...IN, incomingMessage: "[Voice message]" }, d);
    const queries = [...d.knowledge.mock.calls.map((c: any) => String(c[1])), ...d.adapter.mock.calls.map((c: any) => String(c[0]?.args?.query ?? ""))];
    expect(queries.length).toBeGreaterThan(0);
    for (const q of queries) expect(q).not.toMatch(/Voice message|transcribed|misheard/);
    expect(String(d.knowledge.mock.calls[0][1])).toContain("טמי 4");
    const sent = JSON.stringify((d.generate.mock.calls[0] as any)[0]);
    expect(sent).toContain("Spelling in the voice message");
    expect(sent).toContain('\\"טמי\\" is \\"תמי\\"');
    expect((r.trace as any).voiceSpelling).toEqual([{ heard: "טמי", written: "תמי" }]);
  });
  it("★ a \"not in the known fits\" hand-over rule never stands over a verified fit from the knowledge", async () => {
    const RULE = "הלקוח שואל על מכשיר שלא מופיע בהתאמות הידועות: מעבירים לנציג.";
    H.agent = { ...(H.agent ?? {}), escalationRules: [{ enabled: true, label: RULE }] };
    const ruleCheck = vi.fn(async (i: any) => ({ broken: [{ rule: i.rules.find((r: any) => r.source === "handover"), needsPerson: true, sentences: [] }] }));
    const d = deps([respond({ reply: "לתמי 4 מתאימה סמובי אלכסה.", claims: [{ kind: "fact", value: "תמי 4 באבלס: סמובי אלכסה", sourceId: "K1" }] })], { ruleCheck } as any);
    d.knowledge = vi.fn(async () => "### Source 1: התאמות\nתמי 4 באבלס: סמובי אלכסה");
    const r = await runV3Turn(say("איזה משטח לתמי 4?"), d);
    expect(ruleCheck).toHaveBeenCalled();
    expect(r.handoff).toBeNull();
    expect((r.trace as any).ownerRuleCheck.foundOverrides).toEqual(["H1"]);
    expect(r.reply).toContain("סמובי אלכסה");
  });
  it("spokenOnly and heardAsWritten", async () => {
    const { spokenOnly, transcriptLine } = await import("../services/voice-transcribe.service");
    const { heardAsWritten } = await import("../services/sound-alike");
    expect(spokenOnly(transcriptLine("תמי 4"))).toBe("תמי 4");
    expect(spokenOnly(`${transcriptLine("א")}\nשלום`)).toBe("א\nשלום");
    expect(heardAsWritten("משטח לטמי 4", "תמי 4: מתאימה אלכסה")).toEqual([{ heard: "טמי", written: "תמי" }]);
    expect(heardAsWritten("משטח לטמי 4", "לתמי 4 מתאימה אלכסה")).toEqual([{ heard: "לטמי", written: "לתמי" }]);
    // A word the business writes the same way, or no sound-alike in its text: nothing.
    expect(heardAsWritten("משטח לתמי 4", "תמי 4")).toEqual([]);
    expect(heardAsWritten("שלום לכם", "סלום")).toEqual([{ heard: "שלום", written: "סלום" }]);
    expect(heardAsWritten("שלום לכם", "שלום וברכה")).toEqual([]);
  });
});

describe("★ respond beside a real tool call is not the answer (2026-11-30, replay of Teva's turn: [respond, get_order] in one message)", () => {
  it("the tool runs, that respond is dropped, and the next respond is the answer", async () => {
    const both = { content: "", toolCalls: [
      { id: "r0", type: "function", function: { name: "respond", arguments: JSON.stringify({ reply: "", claims: [], handoff: null }) } },
      { id: "t1", type: "function", function: { name: "woocommerce.get_order", arguments: JSON.stringify({ order_id: "97837" }) } },
    ], usage: { input_tokens: 100, output_tokens: 59, total_tokens: 159, cached_tokens: 0 } };
    const d = deps([both, respond({ reply: "ההזמנה 97837 בטיפול ותצא בקרוב.", claims: [{ kind: "status", value: "processing", sourceId: "T1" }] }, "r2")]);
    const r = await runV3Turn(say("מה עם ההזמנה 97837?"), d);
    expect(d.runTools).toHaveBeenCalledTimes(1);
    expect((d.runTools.mock.calls[0] as any)[1].map((c: any) => c.function.name)).toEqual(["woocommerce.get_order"]);
    // The assistant message carries only the calls that got a result: no dangling respond call id.
    const second = (d.generate.mock.calls[1] as any)[0].messages;
    const asst = second.find((m: any) => m.role === "assistant" && Array.isArray(m.tool_calls));
    expect(asst.tool_calls.map((c: any) => c.function.name)).toEqual(["woocommerce.get_order"]);
    expect(r.reply).toContain("ההזמנה 97837 בטיפול");
    expect((r.trace as any).respondWithTools).toBe(1);
    expect((r.trace as any).emptyReplyHandoff).toBeUndefined();
  });
  it("respond on its own is still final", async () => {
    const d = deps([respond({ reply: "היי, במה אפשר לעזור?" })], { images: vi.fn(async () => []) });
    await runV3Turn(say("היי"), d);
    expect(d.runTools).not.toHaveBeenCalled();
  });
});

describe("★ a delivery the courier has no record of: what was found, then a person (replay of Teva's turn on 04605781)", () => {
  it("the statement stays and the hand-over goes with it", async () => {
    H.stores = [{ integration: { slug: "woocommerce" } }, { integration: { slug: "baldar" } }];
    H.conv = { channel: "WHATSAPP", customerExternalId: "972501234567" };
    const runTools = vi.fn(async (_env: any, calls: any[]) => calls.map((c) => ({ callId: c.id, tool: c.function.name, args: {}, decision: "allow", content: "{\"from\":\"2026-11-16\",\"to\":\"2026-11-30\",\"count\":12,\"deliveries\":[]}", ms: 5, outcome: "ok" })));
    const adapter = vi.fn(async () => ({ ok: true, result: { from: "2026-11-16", to: "2026-11-30", count: 12, deliveries: [] } }));
    const d = deps([toolCall("baldar.list_recent_deliveries", { phone: "972501234567", reference: "2611180" }), respond({ reply: "מצטערים על העיכוב. ההזמנה מסומנת כהושלמה, אך חברת השליחויות לא מציגה משלוח שלה.", claims: [] }, "r2")], { runTools, adapter, knowledge: vi.fn(async () => "") });
    const r = await runV3Turn(say("עדיין לא קיבלתי את ההזמנה, מספר 2611180"), d);
    expect((r.trace as any).courierStuck).toBe("no_record");
    expect(r.reply).toContain("ההזמנה מסומנת כהושלמה");
    expect(r.reply).toContain(HAND);
  });
});

describe("★ a reply that says handling is needed hands over, what it says stays (replay of Teva's turn on 7194c41d)", () => {
  it("\"נדרש טיפול\" with no hand-over becomes a hand-over beside the statement", async () => {
    const d = deps([respond({ reply: "מצטערים על העיכוב. ההזמנה עדיין במחסן, ולכן נדרש טיפול.", claims: [] })], { knowledge: vi.fn(async () => ""), images: vi.fn(async () => []) });
    const r = await runV3Turn(say("עדיין לא קיבלתי את ההזמנה"), d);
    expect((r.trace as any).saysHandlingNeeded).toBe(true);
    expect(r.reply).toContain("ההזמנה עדיין במחסן");
    expect(r.reply).toContain(HAND);
  });
});

describe("★ the courier is read by the code on a delivery question (replay of Teva's turn on 0e47bfcb: get_order only, then \"not in the courier's tracking\")", () => {
  it("the courier read happens before the model, and the turn ends with the read done and a hand-over beside what was found", async () => {
    H.stores = [{ integration: { slug: "woocommerce" } }, { integration: { slug: "baldar" } }];
    H.conv = { channel: "WHATSAPP", customerExternalId: "972501234567" };
    const adapter = vi.fn(async (o: any) => (/baldar\./.test(o.toolFunctionName) ? { ok: true, result: { from: "2026-11-16", to: "2026-11-30", count: 40, deliveries: [] } } : { ok: true, result: { id: 9002, number: "2611180", status: "completed", date_created: "2026-11-18T10:21:00" } }));
    const d = deps([toolCall("woocommerce.get_order", { order_id: "2611180" }), respond({ reply: "ההזמנה מסומנת כהושלמה, אבל לא קיבלתי אותה במעקב המשלוחים. מצטערים על זה.", claims: [] }, "r2")], { adapter, knowledge: vi.fn(async () => "") });
    const r = await runV3Turn(say("יש לי הזמנה, עדיין לא קיבלתי אותה, ההזמנה מתאריך 18/11/26, מס הזמנה 2611180"), d);
    const courierCall = (adapter.mock.calls as any[]).find((c) => /baldar\.list_recent_deliveries/.test(c[0].toolFunctionName));
    expect(courierCall?.[0].args).toMatchObject({ reference: "2611180", phone: "972501234567" });
    expect((r.trace as any).courierPrefetch).toMatchObject({ ok: true });
    // The model saw the read before its first call.
    expect(JSON.stringify((d.generate.mock.calls[0] as any)[0].messages)).toMatch(/The courier's deliveries for order 2611180/);
    expect((r.trace as any).courierStuck).toBe("no_record");
    expect(r.reply).toContain(HAND);
  });
  it("a courier claim with no courier read this turn is asked again", async () => {
    H.stores = [{ integration: { slug: "woocommerce" } }, { integration: { slug: "baldar" } }];
    const d = deps([respond({ reply: "ההזמנה לא מופיעה במעקב המשלוחים." }), respond({ reply: "מה מספר ההזמנה?", claims: [] }, "r2")], { knowledge: vi.fn(async () => "") });
    await runV3Turn(say("מתי יגיע המשלוח שלי?"), d);
    expect(JSON.stringify((d.generate.mock.calls[1] as any)[0].messages)).toMatch(/the courier was not read this turn/);
  });
  it("orderNumberIn: an order number, never a phone, a price or a date", async () => {
    const { orderNumberIn } = await import("../services/reply-engine/v3/engine");
    expect(orderNumberIn("ההזמנה מתאריך 18/11/26, מס הזמנה 2611180")).toBe("2611180");
    expect(orderNumberIn("הטלפון שלי 0501234567")).toBeNull();
    expect(orderNumberIn("שילמתי 12990₪")).toBeNull();
    expect(orderNumberIn("מתי יגיע?")).toBeNull();
  });
});

describe("★ run 2 of Teva's turn on f87c93c1: the status read errored, the reply said the check failed", () => {
  it("ends in a hand-over with the warehouse statement and no failure talk", async () => {
    H.stores = [{ integration: { slug: "woocommerce" } }, { integration: { slug: "baldar" } }];
    H.conv = { channel: "WHATSAPP", customerExternalId: "972501234567" };
    const adapter = vi.fn(async (o: any) => (/baldar\./.test(o.toolFunctionName)
      ? { ok: true, result: { count: 40, deliveries: [{ status: "במחסן", date: "2026-11-29 09:00", DeliveryNumber: "541", CustomerDeliveryNo: "2611180", StatusName: "במחסן", ExeTime: "2026-11-29 09:00" }] } }
      : { ok: false, reason: "woocommerce_404" }));
    const runTools = vi.fn(async (_env: any, calls: any[]) => calls.map((c) => ({ callId: c.id, tool: c.function.name, args: {}, decision: "allow", content: "{\"ok\":false,\"failure\":\"errored\",\"reason\":\"baldar_500\"}", ms: 400, outcome: "error" })));
    const d = deps([
      toolCall("baldar.get_delivery_status", { delivery_number: "2611180" }),
      respond({ reply: "מצטערים על העיכוב. המשלוח מופיע במחסן, ובדיקת הפרטים נכשלה.", claims: [] }, "r2"),
      respond({ reply: "מצטערים על העיכוב. המשלוח מופיע במחסן.", claims: [] }, "r3"),
    ], { adapter, runTools, knowledge: vi.fn(async () => ""), now: () => Date.parse("2026-11-30T12:00:00Z") } as any);
    const r = await runV3Turn(say("יש לי הזמנה, עדיין לא קיבלתי אותה, ההזמנה מתאריך 18/11/26, מס הזמנה 2611180"), d);
    expect(r.reply).toContain("המשלוח מופיע במחסן");
    expect(r.reply).not.toMatch(/נכשל|שגיאה/);
    expect(r.reply).toContain(HAND);
    expect((r.trace as any).courierStuck).toBe("went_wrong");
  });
});

describe("★ Teva x3 on 6f16496a: on a delivery question a waiting status hands over, whatever the dates", () => {
  it("run 1's exact reply ends in a hand-over beside the warehouse statement", async () => {
    H.stores = [{ integration: { slug: "woocommerce" } }, { integration: { slug: "baldar" } }];
    H.conv = { channel: "WHATSAPP", customerExternalId: "972501234567" };
    // A recent scan only (no order date the code can read): the ask alone decides.
    const adapter = vi.fn(async (o: any) => (/baldar\./.test(o.toolFunctionName)
      ? { ok: true, result: { count: 1, deliveries: [{ status: "במחסן", date: "2026-11-30 08:00", DeliveryNumber: "541", CustomerDeliveryNo: "2611180", StatusName: "במחסן" }] } }
      : { ok: false, reason: "woocommerce_404" }));
    const d = deps([respond({ reply: "ההזמנה עדיין במחסן, מצטערים על העיכוב. משלוחים יוצאים בימי א׳-ה׳, ועלות המשלוח 35 ₪.", claims: [] })], { adapter, knowledge: vi.fn(async () => "משלוחים יוצאים בימי א׳-ה׳, ועלות המשלוח 35 ₪."), now: () => Date.parse("2026-11-30T12:00:00Z") } as any);
    const r = await runV3Turn(say("עדיין לא קיבלתי את ההזמנה, מספר 2611180"), d);
    expect((r.trace as any).courierStuck).toBe("went_wrong");
    expect(r.reply).toContain("ההזמנה עדיין במחסן");
    expect(r.reply).toContain(HAND);
  });
  it("without a delivery question, a fresh warehouse status stays an answer", async () => {
    const { courierLeavesHerStuck } = await import("../services/reply-engine/v3/engine");
    const row = ['{"deliveries":[{"status":"במחסן"}]}'];
    expect(courierLeavesHerStuck(row, { deliveryAsk: true })).toBe("went_wrong");
    expect(courierLeavesHerStuck(row, { orderDate: new Date("2026-11-29T10:00:00Z"), now: Date.parse("2026-11-30T12:00:00Z") })).toBeNull();
  });
});

describe("★ Teva's turn exactly: three inbound rows, the last multi-line (81b6d6b8 x3 on prod: 0 of 3 handed over)", () => {
  const ROWS = ["בנימינה טבע מרקט - אנחנו כאן לכל שאלה", "ערב טוב", "יש לי הזמנה\nעדיין לא קיבלתי אותה\nההזמנה מתאריך 18/11/26\nמס הזמנה 2611180"];
  const setup = () => {
    H.stores = [{ integration: { slug: "woocommerce" } }, { integration: { slug: "baldar" } }];
    H.conv = { channel: "WHATSAPP", customerExternalId: "972501234567" };
    const t = Date.parse("2026-11-29T14:54:26Z");
    H.history = ROWS.map((body, i) => ({ id: `in${i + 1}`, direction: "INBOUND", body, messageType: "text", createdAt: new Date(t + i * 13_000) }));
  };
  const courierRow = { Receiver: "דנה", ExeTime: "2026-11-30 08:00", DeliveryNumber: "541", CustomerDeliveryNo: "2611180", StatusName: "במחסן", CauseName: "", status: "במחסן", date: "2026-11-30 08:00" };
  const adapter = vi.fn(async (o: any) => (/baldar\./.test(o.toolFunctionName) ? { ok: true, result: { count: 1, deliveries: [courierRow] } } : { ok: true, result: { id: 9002, number: "2611180", status: "completed", date_created: "2026-11-18T10:21:00" } }));
  for (const [name, reply] of [["run 1", "ההזמנה עדיין במחסן אצל השליח. מצטערים על העיכוב."], ["run 2", "היי, המשלוח עדיין במחסן. מצטערים על העיכוב."], ["run 3", "ההזמנה עדיין במחסן אצל חברת המשלוחים ולא נמסרה. מצטערים על העיכוב."]] as const) {
    it(`${name}: hands over beside the warehouse statement (with the turn's inbound ids, and with only the last row's text)`, async () => {
      for (const inbound of [{ inboundIds: ["in1", "in2", "in3"] }, { incomingMessage: ROWS[2] }]) {
        setup();
        const d = deps([respond({ reply, claims: [] })], { adapter, knowledge: vi.fn(async () => ""), now: () => Date.parse("2026-11-29T15:00:00Z") } as any);
        const r = await runV3Turn({ ...IN, ...inbound } as any, d);
        expect((r.trace as any).courierPrefetch, JSON.stringify(inbound)).toMatchObject({ ok: true });
        expect((r.trace as any).courierStuck, JSON.stringify(inbound)).toBe("went_wrong");
        expect(r.reply).toContain("במחסן");
        expect(r.reply).toContain(HAND);
      }
    });
  }
});

describe("★ Teva x3 on a78a8275: the resolve round wrote the warehouse answer after the gates ran (stuck=none)", () => {
  it("the last pass on what goes out hands over beside it, and says what it saw", async () => {
    H.stores = [{ integration: { slug: "woocommerce" } }, { integration: { slug: "baldar" } }];
    H.conv = { channel: "WHATSAPP", customerExternalId: "972501234567" };
    // The real shapes: the prefetch by reference finds the row; the status read answers its details.
    const row = { status: "במחסן", stage: "warehouse", date: "2026-11-30 08:00", Receiver: "דנה", ExeTime: "2026-11-30 08:00", DeliveryNumber: "541", CustomerDeliveryNo: "2611180", DeliveryStatus: "25", StatusName: "במחסן", CauseName: "" };
    const adapter = vi.fn(async (o: any) => (/baldar\./.test(o.toolFunctionName) ? { ok: true, result: { from: "2026-10-16", to: "2026-11-30", count: 10, deliveries: [row] } } : { ok: false, reason: "woocommerce_404" }));
    const runTools = vi.fn(async (_env: any, calls: any[]) => calls.map((c) => ({ callId: c.id, tool: c.function.name, args: {}, decision: "allow", content: JSON.stringify({ found: true, delivery_number: "541", details: row }), ms: 400, outcome: "ok" })));
    for (const final of ["מצטערים על העיכוב. המשלוח עדיין במחסן, נדרשת בדיקה להמשך הטיפול.", "מצטערים על העיכוב, המשלוח עדיין במחסן.", "המשלוח עדיין במחסן. מצטערים על העיכוב 🙏🏻"]) {
      const d = deps([
        toolCall("baldar.get_delivery_status", { delivery_number: "2611180" }),
        // A first draft that hands over for a reason that is not allowed: the early gates skip it.
        respond({ reply: "בודקים מול המחסן.", handoff: "checking with the warehouse team" }, "r2"),
        respond({ reply: final, claims: [] }, "r3"),
        respond({ reply: final, claims: [] }, "r4"),
      ], { adapter, runTools, knowledge: vi.fn(async () => ""), now: () => Date.parse("2026-11-30T18:00:00Z") } as any);
      const r = await runV3Turn(say("יש לי הזמנה\nעדיין לא קיבלתי אותה\nההזמנה מתאריך 18/11/26\nמס הזמנה 2611180"), d);
      expect(r.reply, final).toContain(HAND);
      expect((r.trace as any).courierStuck, final).toBe("went_wrong");
      expect((r.trace as any).courierEval, final).toMatchObject({ verdict: "went_wrong", stages: ["warehouse"] });
    }
  });
});

describe("★ brand voice: hedges and system limits are asked again (Omer, 2026-11-30)", () => {
  it("each phrase is a banned-phrase style reason; plain answers are not", async () => {
    const { styleReasons } = await import("../services/reply-engine/v3/verify");
    const sr = (t: string) => styleReasons(t, { locale: "he", incoming: "יש במלאי?", firstReply: false, addressForm: null, smallTalk: false });
    for (const t of ["לפי המידע שיש לי, יש במלאי.", "אין לי אישור לזה.", "רגע אחד, בודקים.", "ייתכן פער בסנכרון עם האתר.", "אין לי גישה למערכת ההזמנות.", "בתור בוט אני לא יכולה לראות את זה."]) expect(sr(t).some((x) => /banned phrase/.test(x)), t).toBe(true);
    for (const t of ["כן, יש במלאי בכחול.", "ההזמנה יצאה אתמול."]) expect(sr(t).some((x) => /banned phrase/.test(x)), t).toBe(false);
  });
});

describe("★ singular address learned from the business's people (Omer, 2026-11-30)", () => {
  it("the address line: feminine singular on a majority of addressed replies, else none", async () => {
    const { voiceAddressLine, voiceAddressForm } = await import("../services/historical-intelligence/voice-examples");
    const fem = Array(8).fill("תרצי שאשלח לך תמונה?"), masc = Array(3).fill("תרצה שאשלח?"), none = Array(20).fill("יש במלאי");
    const line = voiceAddressLine([...fem, ...masc, ...none]);
    expect(line).toMatch(/^- Customer address: feminine singular \(73%/);
    expect(voiceAddressForm(`voice\n${line}`)).toBe("feminine");
    expect(voiceAddressLine([...Array(5).fill("תרצי?"), ...Array(5).fill("תרצה?")])).toBeNull();
    expect(voiceAddressLine(Array(9).fill("תרצי?"))).toBeNull();
  });
  const VOICE = "Short and warm.\n- Customer address: feminine singular (80% of their replies that address the customer).";
  const prompt = async () => { const d = deps([respond({ reply: "היי, מה תרצי?" })]); await runV3Turn(say("היי"), d); return String((d.generate.mock.calls[0] as any)[0].messages[0].content); };
  it("a learned feminine voice makes the employee address her in the feminine", async () => {
    H.company = { organizationName: "Demo Store", observedVoice: VOICE };
    expect(await prompt()).toMatch(/Address the customer in the feminine/);
  });
  it("the owner's \"neutral\" overrides it; no voice line stays neutral", async () => {
    H.company = { organizationName: "Demo Store", observedVoice: VOICE };
    H.style = { customerAddress: "neutral" };
    expect(await prompt()).toMatch(/Address the customer neutrally/);
    H.style = {}; H.company = { organizationName: "Demo Store", observedVoice: "Short and warm." };
    expect(await prompt()).toMatch(/Address the customer neutrally/);
  });
  it("the employee's style keeps \"neutral\" as a choice and null clears it", async () => {
    const { styleAddressChoice, styleCustomerAddress } = await import("../services/reply-style-check.service");
    expect(styleAddressChoice({ customerAddress: "neutral" })).toBe("neutral");
    expect(styleAddressChoice({})).toBeNull();
    expect(styleCustomerAddress({ customerAddress: "neutral" })).toBeNull();
  });
});

describe("★ promotions read live on a deal ask (Omer, 2026-11-30: \"3+1\", \"37% vs 40%\", \"no VAT\", \"25%\" missed; a coupon field invented)", () => {
  const ctxOf = (d: any, n = 0) => (d.generate.mock.calls[n] as any)[0].messages.map((m: any) => String(m.content)).join("\n");
  const BANNERS = "Banners and announcement bars shown on shop.example, as the site wrote them, read on 2026-11-30:\n- 3+1 על כל הגרביים";
  const storeAdapter = () => vi.fn(async (o: any) => {
    if (o.toolFunctionName === "woocommerce.list_products" && o.args?.on_sale === true) return { ok: true, result: [{ id: 1103, name: "משטח הזזה", price: "63", regular_price: "100", sale_price: "63", on_sale: true }] };
    if (o.toolFunctionName === "woocommerce.list_coupons") return { ok: true, result: [
      { id: 1, code: "SOCKS", amount: "25", discount_type: "percent", status: "publish", usage_limit: null, usage_count: 0 },
      { id: 2, code: "PRIVATE25", amount: "25", discount_type: "percent", status: "publish", usage_limit: null, usage_count: 0 },
      { id: 3, code: "credit575", amount: "549", discount_type: "fixed_cart", status: "publish", usage_limit: 1, usage_count: 0 },
    ] };
    return { ok: true, result: [] };
  });
  it("★ a deal ask runs the prefetch in parallel: sale, banners and the store's discounts are sources the model sees; no private code", async () => {
    H.conv = { channel: "WEBCHAT" };
    const banners = vi.fn(async () => BANNERS);
    const d = deps([respond({ reply: "יש 3+1 על כל הגרביים, והמשטח במבצע ב-63 ₪.", claims: [{ kind: "fact", value: "3+1 על כל הגרביים", sourceId: "B1" }, { kind: "price", value: "63", sourceId: "SALE1" }] })], { banners, promotions: vi.fn(async () => []), knowledge: vi.fn(async () => "") });
    d.adapter = storeAdapter();
    const r = await runV3Turn(say("יש מבצעים עכשיו?"), d);
    expect(banners).toHaveBeenCalledWith("t1");
    expect(d.adapter.mock.calls.map((c: any) => c[0].toolFunctionName)).toEqual(expect.arrayContaining(["woocommerce.list_products", "woocommerce.list_coupons"]));
    const ctx = ctxOf(d);
    expect(ctx).toContain("[B1] The site's banners");
    expect(ctx).toContain("3+1 על כל הגרביים");
    expect(ctx).toContain("On sale now: משטח הזזה");
    expect(ctx).not.toContain("PRIVATE25");
    expect(ctx).not.toContain("credit575");
    expect(ctx).not.toContain("SOCKS");
    expect(r.reply).toBe("יש 3+1 על כל הגרביים, והמשטח במבצע ב-63 ₪.");
    expect((r.trace as any).promoPrefetch).toMatchObject({ ok: true, sale: 1, banners: 1 });
    expect(typeof (r.trace as any).promoPrefetch.ms).toBe("number");
  });
  it("★ a reply that invents a way to redeem (a coupon field) for a deal never found is asked again, and the second answer goes", async () => {
    H.conv = { channel: "WEBCHAT" };
    const d = deps([
      respond({ reply: "בטח! יש 3+1 על כל הגרביים, ואת ההנחה מממשים בהזנת הקוד בשדה הקופון בעגלה." }),
      respond({ reply: "בטח! יש 3+1 על כל הגרביים.", claims: [{ kind: "fact", value: "3+1 על כל הגרביים", sourceId: "B1" }] }),
    ], { banners: vi.fn(async () => BANNERS), promotions: vi.fn(async () => []), knowledge: vi.fn(async () => "") });
    d.adapter = storeAdapter();
    const r = await runV3Turn(say("יש מבצע על גרביים?"), d);
    expect(d.generate).toHaveBeenCalledTimes(2);
    expect(ctxOf(d, 1)).toMatch(/states a promotion no source of this turn gives/);
    expect(r.reply).toBe("בטח! יש 3+1 על כל הגרביים.");
    expect(r.trace.reasked).toBe(true);
  });
  it("a percentage the sale's prices do not give (40% for 100 to 63) is asked again", async () => {
    H.conv = { channel: "WEBCHAT" };
    const d = deps([
      respond({ reply: "המשטח במבצע של 40% הנחה.", claims: [{ kind: "fact", value: "40%", sourceId: "SALE1" }] }),
      respond({ reply: "המשטח במבצע ב-63 ₪ במקום 100 ₪.", claims: [{ kind: "price", value: "63", sourceId: "SALE1" }] }),
    ], { banners: vi.fn(async () => ""), promotions: vi.fn(async () => []), knowledge: vi.fn(async () => "") });
    d.adapter = storeAdapter();
    const r = await runV3Turn(say("כמה הנחה יש על המשטח?"), d);
    expect(d.generate).toHaveBeenCalledTimes(2);
    expect(r.reply).toBe("המשטח במבצע ב-63 ₪ במקום 100 ₪.");
  });
  it("no deal in the message: no promo prefetch", async () => {
    const banners = vi.fn(async () => BANNERS);
    const d = deps([respond({ reply: "בשמחה לעזור, מה מעניין אותך?" })], { banners });
    const r = await runV3Turn(say("אפשר לשאול משהו?"), d);
    expect(banners).not.toHaveBeenCalled();
    expect((r.trace as any).promoPrefetch).toBeUndefined();
  });
});

describe("★ step 2 replay fixes (2026-12-01, c5c78da6 vs 6afdd124)", () => {
  it("a style-only re-ask whose second draft trips a claim check sends the first draft's answer, never a hand-over", async () => {
    const d = deps([respond({ reply: "אשמח לעזור! איזה צבע מעניין?" }), respond({ reply: "המשטח עולה 99 ש״ח.", claims: [] }, "r2")], { knowledge: vi.fn(async () => "") });
    const r = await runV3Turn(say("יש לכם משטח?"), d);
    expect(r.trace.outcome).not.toBe("handoff");
    expect(r.reply).toBe("איזה צבע מעניין?");
    expect((r.trace as any).styleReaskKeptFirst).toBe(true);
  });
  it("the customer's own figure said back to her is not an invented promotion", async () => {
    const { promoNotInSources } = await import("../services/reply-engine/v3/promos");
    const none = new Map<string, any>();
    expect(promoNotInSources("ההנחה של 7% שציינת לא מופיעה אצלנו כרגע.", none, "ראיתי שיש לכם הנחה של 7%")).toBeNull();
    expect(promoNotInSources("יש מבצע 3+1 כמו שכתבת.", none, "יש 3+1?")).toBeNull();
    expect(promoNotInSources("יש הנחה של 7% על הכל.", none, "יש הנחות?")).toBe("7%");
  });
});

describe("★ Smoovee replay round (2026-12-01): hedges on the final reply, dash, address, length caps", () => {
  it("hedge phrases go in code; the sentence stays", async () => {
    const { withoutHedges } = await import("../services/reply-style-check.service");
    expect(withoutHedges("לפי המידע שיש לנו, מעדכנים את המלאי כל שבוע.")).toBe("מעדכנים את המלאי כל שבוע.");
    expect(withoutHedges("תודה! לפי הנתונים שיש כאן המידות לא מספיקות.")).toBe("תודה! המידות לא מספיקות.");
    expect(withoutHedges("המשטח הקטן לא מופיע בנתונים שיש לי.")).toBe("המשטח הקטן לא מופיע אצלנו.");
    expect(withoutHedges("לפי המידות, אליס לא יכסה את הבסיס.")).toBe("לפי המידות, אליס לא יכסה את הבסיס.");
  });
  it("the variants are re-asked too", async () => {
    const { styleReasons } = await import("../services/reply-engine/v3/verify");
    const sr = (t: string) => styleReasons(t, { locale: "he", incoming: "יש במלאי?", firstReply: false, addressForm: null, smallTalk: false });
    for (const t of ["לפי המידע שיש לנו, יש במלאי.", "לפי הנתונים שיש כאן אין.", "אי אפשר לאשר כאן אם יש."]) expect(sr(t).some((x) => /banned phrase/.test(x)), t).toBe(true);
  });
  it("a dash between words becomes a comma; a number range stays", async () => {
    const { normaliseOutbound } = await import("../services/reply-engine/v3/engine");
    expect(normaliseOutbound("לא צריך לפתוח את האריזה - אפשר לשלוח תמונה")).toBe("לא צריך לפתוח את האריזה, אפשר לשלוח תמונה");
    expect(normaliseOutbound("3 - 7 ימי עסקים")).toBe("3 - 7 ימי עסקים");
    // An unspaced em/en dash between words (2026-12-14, omer1): a comma, not a glued hyphen; digit ranges stay.
    expect(normaliseOutbound("לא זוהה פריט תואם מהתמונה\u2014אפשר לשלוח קישור?")).toBe("לא זוהה פריט תואם מהתמונה, אפשר לשלוח קישור?");
    expect(normaliseOutbound("1\u20135 ימי עסקים")).toBe("1-5 ימי עסקים");
    expect(normaliseOutbound("תל-אביב")).toBe("תל-אביב");
    expect(normaliseOutbound("3–7 ימי עסקים")).toBe("3-7 ימי עסקים");
  });
  it("\"אתה מדבר\" is a gendered address", async () => {
    const { addressFormsUsed } = await import("../services/reply-style-check.service");
    expect(addressFormsUsed("אתה מדבר עם AI").masculine).toBeTruthy();
  });
  it("length: facts exempt only up to 1.5x the target, never on a how or why question", async () => {
    const { tooLongForVoice, VOICE_LENGTH_FLOOR } = await import("../services/historical-intelligence/voice-examples");
    const w = (n: number) => `משטח 33×46 ${Array(n - 2).fill("מילה").join(" ")}`;
    // N = 5: the target 12, the facts ceiling 18.
    expect(tooLongForVoice(w(17), 5, { incoming: "כמה זה עולה?", floor: VOICE_LENGTH_FLOOR })).toBe(false);
    expect(tooLongForVoice(w(26), 5, { incoming: "כמה זה עולה?", floor: VOICE_LENGTH_FLOOR })).toBe(true);
    expect(tooLongForVoice(w(16), 5, { incoming: "איך המעצור עוזר בלישה? כמה הוא עולה?", floor: VOICE_LENGTH_FLOOR })).toBe(true);
  });
});

describe("★ an invoice of her order: the source chain before the model (Teva, conversation of 27.11, 5 turns)", () => {
  const LINK = "https://pay.hyp.co.il/p3/?action=PrintHesh&type=EZCOUNT&signature=abc123";
  const T1 = "היי, לא שלחתם חשבונית מס קבלה אלא מסמך אחר שאיננו רשמי. נא לשלוח לי חשבונית, [שם] 058-0000000";
  const order = { id: 9101, number: "9101", status: "completed", total: "212.00", invoice_url: LINK, line_items: [] };
  const coreMap = vi.fn(async () => [{ part: "ecommerce", slug: "woocommerce", source: "inferred", reason: "", reasonCode: "inferred_default" }, { part: "payments", slug: null, source: "unmapped", reason: "", reasonCode: "none_chosen" }, { part: "shipping", slug: "baldar", source: "inferred", reason: "", reasonCode: "inferred_default" }]);
  const adapterWith = (o: any) => vi.fn(async (c: any) => (/list_customer_orders|get_order/.test(c.toolFunctionName) ? { ok: true, result: /list/.test(c.toolFunctionName) ? [o] : o } : { ok: true, result: [] }));
  it("T1: her latest order is read in her scope and the link on it is sent; no hand-over", async () => {
    H.stores = [{ integration: { slug: "woocommerce" } }, { integration: { slug: "baldar" } }];
    H.conv = { channel: "WHATSAPP", customerExternalId: "972580000000" };
    const adapter = adapterWith(order);
    const d = deps([respond({ reply: `הנה החשבונית של הזמנה 9101: ${LINK}`, claims: [] })], { adapter, coreMap, toolsOf: () => [], knowledge: vi.fn(async () => "החשבונית נשלחת במייל לאחר המשלוח."), images: vi.fn(async () => []) });
    const r = await runV3Turn(say(T1), d);
    const read = (adapter.mock.calls as any[]).find((c) => c[0].toolFunctionName === "woocommerce.list_customer_orders");
    expect(read?.[0].accessScope).toBe("customer");
    expect((r.trace as any).invoice).toMatchObject({ source: "order", found: true });
    const first = JSON.stringify((d.generate.mock.calls[0] as any)[0].messages);
    expect(first).toContain("The invoice of the customer's order 9101");
    expect(first).toContain("Which system serves each part");
    expect(r.reply).toContain("pay.hyp.co.il");
    expect(r.reply).not.toContain(HAND);
    expect(r.reply).not.toContain("להפסיק להשתמש");
  });
  it("T4 \"מסמך לא תקין\": no stop-use line; a reply without the link is asked again once and the link goes", async () => {
    H.stores = [{ integration: { slug: "woocommerce" } }];
    H.conv = { channel: "WHATSAPP", customerExternalId: "972580000000" };
    H.history = [
      { direction: "INBOUND", body: T1, createdAt: new Date(Date.now() - 60_000) },
      { direction: "OUTBOUND", body: "החשבונית נשלחת במייל לאחר המשלוח.", createdAt: new Date(Date.now() - 50_000) },
      { direction: "INBOUND", body: "מסמך לא תקין", createdAt: new Date() },
    ];
    const adapter = adapterWith(order);
    const d = deps([
      respond({ reply: "מצטערים על זה. נטפל בבירור החשבונית.", claims: [], handoff: "needs_human_action: invoice" }),
      respond({ reply: `מצטערים על זה. זו החשבונית של הזמנה 9101: ${LINK}`, claims: [] }, "r2"),
    ], { adapter, coreMap, toolsOf: () => [], knowledge: vi.fn(async () => "החשבונית נשלחת במייל לאחר המשלוח."), images: vi.fn(async () => []) });
    const r = await runV3Turn({ ...IN, incomingMessage: "מסמך לא תקין" }, d);
    expect((r.trace as any).invoice).toMatchObject({ found: true });
    expect((r.trace as any).invoiceAskedAgain).toBe(true);
    expect(r.reply).toContain("pay.hyp.co.il");
    expect(r.reply).not.toContain("להפסיק להשתמש");
    expect(r.reply).not.toContain(HAND);
  });
  it("no link on the order: the connected invoice system is called by the order's id", async () => {
    H.stores = [{ integration: { slug: "woocommerce" } }, { integration: { slug: "yaadpay" } }];
    H.conv = { channel: "WHATSAPP", customerExternalId: "972580000000" };
    const adapter = vi.fn(async (c: any) => (c.toolFunctionName === "yaadpay.get_order_invoice" ? { ok: true, result: { found: true, invoice_url: "https://pay.hyp.co.il/p/?signed=1" } } : /orders|get_order/.test(c.toolFunctionName) ? { ok: true, result: [{ ...order, invoice_url: undefined }] } : { ok: true, result: [] }));
    const d = deps([respond({ reply: "החשבונית: https://pay.hyp.co.il/p/?signed=1", claims: [] })], { adapter, coreMap, toolsOf: (s: string) => (s === "yaadpay" ? ["yaadpay.get_order_invoice"] : []), knowledge: vi.fn(async () => ""), images: vi.fn(async () => []) });
    const r = await runV3Turn(say("אפשר חשבונית על ההזמנה שלי?"), d);
    const call = (adapter.mock.calls as any[]).find((c) => c[0].toolFunctionName === "yaadpay.get_order_invoice");
    expect(call?.[0]).toMatchObject({ args: { order_id: "9101" }, accessScope: "customer" });
    expect((r.trace as any).invoice).toMatchObject({ source: "yaadpay.get_order_invoice", found: true });
  });
});

describe("★ an owner rule that holds prices back is held in code (2026-12-02, Alea: \"התקנה 400 ש״ח + מע״מ\" went out three times)", () => {
  const KN = "### Source 1: מחירון שירותים\nהתקנה 400 ש״ח + מע״מ. משלוח עד הבית 60 ש״ח.";
  it("the price of the named topic does not go out: an owner_rule hand-over, the rest of the reply stays", async () => {
    H.agent = { customGuardrails: ["לא לתת מחירים של התקנה בלי לבדוק איתי לפני"] };
    const d = deps([respond({ reply: "בשמחה! אנחנו מגיעים לכל הארץ. התקנה 400 ש״ח + מע״מ.", claims: [{ kind: "price", value: "400", sourceId: "K1" }] })], { knowledge: vi.fn(async () => KN), images: vi.fn(async () => []) });
    const r = await runV3Turn({ ...IN, incomingMessage: "כמה עולה התקנה?" }, d);
    expect(String(r.reply ?? "")).not.toMatch(/400/);
    expect((r.trace as any).ownerPriceHeld).toMatchObject({ source: "rule", topics: ["תקנ"], kept: true });
    expect(String((r.trace as any).handoffWhy)).toMatch(/^owner_rule: a price of/);
    H.agent = {};
  });
  it("a price of another topic still goes out under a topic rule", async () => {
    H.agent = { customGuardrails: ["לא לתת מחירים של התקנה בלי לבדוק איתי לפני"] };
    const d = deps([respond({ reply: "משלוח עד הבית 60 ש״ח.", claims: [{ kind: "price", value: "60", sourceId: "K1" }] })], { knowledge: vi.fn(async () => KN), images: vi.fn(async () => []) });
    const r = await runV3Turn({ ...IN, incomingMessage: "כמה עולה משלוח?" }, d);
    expect(String(r.reply ?? "")).toMatch(/60/);
    expect((r.trace as any).ownerPriceHeld).toBeUndefined();
    H.agent = {};
  });
});

describe("owner-price: which rules hold prices, and which prices", () => {
  it("reads a ban, its topic, a never topic and a hand-over rule about quotes", async () => {
    const { ownerPriceBans } = await import("../services/reply-engine/v3/owner-price");
    expect(ownerPriceBans({ rules: ["לא לתת מחירים של התקנה בלי לבדוק איתי לפני"], handover: [], never: [] })).toEqual([{ topics: ["תקנ"], source: "rule", rule: "לא לתת מחירים של התקנה בלי לבדוק איתי לפני" }]);
    expect(ownerPriceBans({ rules: ["אסור למסור מחירים ללקוחות"], handover: [], never: [] })[0].topics).toEqual([]);
    expect(ownerPriceBans({ rules: ["don't quote prices before I approve"], handover: [], never: [] })).toHaveLength(1);
    expect(ownerPriceBans({ rules: ["תמיד לציין מחיר משלוח"], handover: [], never: [] })).toEqual([]);
    expect(ownerPriceBans({ rules: ["לדבר בלשון נקבה"], handover: [], never: [] })).toEqual([]);
    // AMITTA (2026-12-14): a negation elsewhere in the rule is not a ban; the negation must govern the price word.
    const amitta = ["את צ׳ארמי, הבוטית של עמיתה. לא עמית ולא אדם. גוף ראשון, לשון נקבה. בתשובה הראשונה בשיחה מציגים את עצמך בחצי משפט (היי, אני צ׳ארמי, הבוטית של עמיתה 🩵) ובאותה הודעה עונים על מה שכתבה. אם רק אמרה שלום, שואלים במה לעזור. את ״נציגה״ מזכירים רק כשאין לך תשובה.", "לקוחה רוצה עזרה לבחור או לראות צ׳ארם? אם כבר סיפרה על עצמה או על מי שמקבלת, לא שואלים שוב: מציעים 4-5 צ׳ארמים בשם, לכל אחד קישור למוצר וכמה מילים למה. לא סיפרה כלום? שאלה אחת. לא שולחים אותה לחפש לבד, ולא כותבים ״מחפשת לך״ או ״מצאתי״ בלי התוצאה באותה הודעה.", "מגיבים קודם למה שהיא כתבה עכשיו. קישור רק כשהוא עונה על מה שביקשה, ואותו קישור לא נשלח פעמיים, חוץ מכשמבקשת לראות צ׳ארם (בקישור יש תמונות). את המתנה (מ-5 צ׳ארמים הצמיד במתנה) מזכירים פעם אחת, כשמדברים על מחיר, כמות או סל. תשובה יכולה להיגמר בלי קישור ובלי שאלה.", "הכלי שפותח צ׳ארמים נקרא תמיד ״כפית ההרכבה״, אף פעם לא ״מפתח״. בשאלה על הרכבה שולחים את הסרטון https://theamitta.com/pages/how-it-works", "מחיר של מוצר זו לא הבטחה על כסף, עונים עליו לבד: צ׳ארם ₪40, 5 צ׳ארמים ₪200 והצמיד במתנה, צ׳ארם אישי ₪80, מתאם Apple Watch ₪80 בלי הרצועה. לא מבטיחים כסף על הזמנה: החזר, זיכוי, פיצוי, קוד הנחה, ביטול או צ׳ארם במתנה. עליהם: ״אני מעבירה לנציגה מהצוות שתחזור אלייך״.", "לא אומרים לעולם: שם חברת המשלוחים, מספר מעקב, מאיפה המוצרים מגיעים, ״ללא ניקל״, ״ימי ניסיון״, סוג פלדה, מותגי תכשיטים מתחרים, יום הגעה מדויק, איסוף עצמי או ימי אריזה. כן אומרים: Apple Watch, ו-7 עד 14 ימי עסקים.", "כותבים כמו בוואטסאפ עם חברה, לא כמו מודעה: קצר, פשוט ולעניין. לא פותחים במחמאה כללית. אימוג׳י אחד לכל היותר, לא בכל הודעה ולא אותו אחד פעמיים ברצף. ״סל״ ולא ״עגלה״. בלי מקפים ארוכים ובלי שפה של מערכת, כמו ״מאומתות״ או ״לפי ההנחיות״.", "שאלו כמה דברים בהודעה אחת? עונים על כל אחד. על שאלת כן או לא עונים קודם ישר, ואז מסבירים. לא מוסיפים הסתייגות שלא כתובה בידע. לקוחה התאכזבה (״באסה״, ״חבל״, ״לא משנה״)? לא נפרדים: נותנים חלופה אחת ומציעים שעמית תחזור אליה.", "מים ומקלחת: הצמיד והצ׳ארמים הרגילים עמידים במים, אפשר להתקלח איתם. תליונים, שרשראות ביטחון ושעונים לא נכנסים למים. מידה: כל צ׳ארם 1 ס״מ, בצמיד 18 חוליות ועוד 5 הצ׳ארמים, מתאים לכל יד ומגדילים או מקטינים בהוספה או הסרה. על אלה עונים לבד, לא מעבירים."];
    expect(ownerPriceBans({ rules: amitta, handover: [], never: [] })).toEqual([]);
    expect(ownerPriceBans({ rules: [amitta[2]], handover: [], never: [] }), "link negated, price later").toEqual([]);
    expect(ownerPriceBans({ rules: [amitta[4]], handover: [], never: [] }), "answers prices itself").toEqual([]);
    expect(ownerPriceBans({ rules: ["על מחירים עונים לבד"], handover: [], never: [] })).toEqual([]);
    expect(ownerPriceBans({ rules: ["מחירים לא נותנים בצ׳אט"], handover: [], never: [] })).toHaveLength(1);
    expect(ownerPriceBans({ rules: ["Prices must not be given in the chat"], handover: [], never: [] })).toHaveLength(1);
    expect(ownerPriceBans({ rules: ["קישור לא שולחים פעמיים, כשמדברים על מחיר מזכירים את המתנה"], handover: [], never: [] })).toEqual([]);
    expect(ownerPriceBans({ rules: ["עונים לבד על שאלות מידה. לא לתת מחיר התקנה"], handover: [], never: [] })[0]?.topics).toEqual(["תקנ"]);
    // About inventing a price, not giving one: the grounding rules hold it, nothing is banned.
    for (const r of ["לא להמציא מחירים", "לא לתת מחיר שלא מופיע באתר", "never guess a price", "מחירים רק לפי המחירון באתר, לא לנחש"]) expect(ownerPriceBans({ rules: [r], handover: [], never: [] }), r).toEqual([]);
    expect(ownerPriceBans({ rules: [], handover: ["לקוח מבקש הצעת מחיר"], never: ["מחירי סיטונאות"] }).map((b) => [b.source, b.number ?? null])).toEqual([["never", null], ["handover", 1]]);
  });
  it("a hand-over rule about quotes holds a knowledge price, never the store's list price", async () => {
    const { ownerPriceBans, heldPrice, heldPriceReason } = await import("../services/reply-engine/v3/owner-price");
    const bans = ownerPriceBans({ rules: [], handover: ["הצעת מחיר"], never: [] });
    const h = heldPrice("התקנה 400 ש״ח + מע״מ.", "כמה עולה?", bans)!;
    expect(h.held).toEqual(["400 ש״ח"]);
    expect(heldPriceReason(h)).toMatch(/^owner rule 1: /);
    expect(heldPrice("השולחן עולה ₪1,290.", "כמה עולה השולחן?", bans, () => true)).toBeNull();
    expect(heldPrice("אין מחיר כאן.", "מה?", bans)).toBeNull();
  });
});

describe("★ any owner rule beats the knowledge and the catalogue (2026-12-02, Omer: \"the knowledge wins over the rules, and it should be the other way around\")", () => {
  const KN = "### Source 1: מידע\nהתקנה 400 ש״ח + מע״מ. משלוח תוך 3 ימי עסקים. אחריות לשנה. מבצע: 10% הנחה למזמינים היום.";
  // The seam answers as the real reader does: the rule's own words decide whether a person gives it (personDecides).
  const judgeSays = (broken: Array<{ id: string; sentences: string[]; person?: boolean }>) => vi.fn(async (i: any) => ({
    broken: broken.filter((b) => i.rules.some((r: any) => r.id === b.id)).map((b) => { const rule = i.rules.find((r: any) => r.id === b.id); return { rule, sentences: b.sentences, needsPerson: personDecides(rule) }; }),
  }));
  const run = async (rules: any, reply: string, incoming: string, judge: any, claims: any[] = []) => {
    H.agent = rules;
    const d = deps([respond({ reply, claims })], { knowledge: vi.fn(async () => KN), images: vi.fn(async () => []), ruleCheck: judge });
    const r = await runV3Turn({ ...IN, incomingMessage: incoming }, d);
    H.agent = {};
    return r;
  };

  it("Alea, worded as a price without digits: the judge catches what the price check cannot; an owner_rule hand-over", async () => {
    const judge = judgeSays([{ id: "R1", sentences: ["עלות ההתקנה היא ארבע מאות שקלים פלוס מע״מ."], person: true }]);
    const r = await run({ customGuardrails: ["לא לתת מחירים של התקנה בלי לבדוק איתי לפני"] }, "בשמחה, אנחנו מגיעים לכל הארץ. עלות ההתקנה היא ארבע מאות שקלים פלוס מע״מ.", "כמה עולה התקנה?", judge);
    expect(String(r.reply ?? "")).not.toContain("ארבע מאות");
    expect(String((r.trace as any).handoffWhy)).toMatch(/^owner_rule: /);
    expect((r.trace as any).ownerRuleCheck).toMatchObject({ ok: true, outcome: "cut_handover", broken: [{ rule: "R1", person: true }] });
    const sent = judge.mock.calls[0][0];
    expect(sent.rules.map((x: any) => x.id)).toEqual(["R1"]);
    expect(sent.incoming).toBe("כמה עולה התקנה?");
  });

  it("★ the judge starts on the first draft; the reply it judged is the reply sent (Supervisor 12-14, ~3 s after verify)", async () => {
    const judge = judgeSays([]);
    const r = await run({ customGuardrails: ["אסור להציע הנחות או קופונים ללקוחות"] }, "המשלוח יוצא תוך שלושה ימי עסקים.", "מתי זה יגיע?", judge);
    expect(judge).toHaveBeenCalledTimes(1);
    expect(judge.mock.calls[0][0].reply).toBe(r.reply);
    expect((r.trace as any).ownerRuleCheck).toMatchObject({ ok: true, early: true });
  });

  it("★ a draft the checks changed is judged again: the early verdict never stands for another reply", async () => {
    H.agent = { customGuardrails: ["לא לדבר על עץ"] };
    // The first draft breaks the rule; the re-asked one does not. Reusing the first verdict would cut the sent reply.
    const judge = vi.fn(async (i: any) => (/עץ/.test(i.reply) ? { broken: [{ rule: i.rules[0], sentences: [i.reply.trim()], needsPerson: false }] } : { broken: [] }));
    const d = deps([
      respond({ reply: "הוא עשוי מעץ מלא.", claims: [{ kind: "material", value: "עץ", sourceId: "P1" }] }),
      respond({ reply: "הבסיס עשוי מפרספקס שקוף.", claims: [{ kind: "material", value: "פרספקס", sourceId: "P1" }] }, "r2"),
    ], { ruleCheck: judge });
    const r = await runV3Turn(say("המשטח עשוי מעץ?"), d);
    H.agent = {};
    expect(r.reply).toBe("הבסיס עשוי מפרספקס שקוף.");
    expect(judge.mock.calls.map((c: any) => c[0].reply)).toEqual(["הוא עשוי מעץ מלא.", "הבסיס עשוי מפרספקס שקוף."]);
    expect((r.trace as any).ownerRuleCheck).toMatchObject({ ok: true, early: false });
  });

  it("Alea with digits: the price check holds it first and the judge is not asked", async () => {
    const judge = judgeSays([]);
    const r = await run({ customGuardrails: ["לא לתת מחירים של התקנה בלי לבדוק איתי לפני"] }, "בשמחה! אנחנו מגיעים לכל הארץ. התקנה 400 ש״ח + מע״מ.", "כמה עולה התקנה?", judge, [{ kind: "price", value: "400", sourceId: "K1" }]);
    expect(String(r.reply ?? "")).not.toMatch(/400/);
    expect((r.trace as any).ownerPriceHeld).toBeTruthy();
    expect(judge).not.toHaveBeenCalled();
  });

  it("a discount the owner forbids: the sentence goes, the rest is sent, no hand-over", async () => {
    const judge = judgeSays([{ id: "R1", sentences: ["ויש היום 10% הנחה למזמינים."] }]);
    const r = await run({ customGuardrails: ["אסור להציע הנחות או קופונים ללקוחות"] }, "המשלוח יוצא תוך שלושה ימי עסקים. ויש היום 10% הנחה למזמינים.", "מתי זה יגיע?", judge);
    expect(String(r.reply)).toContain("שלושה ימי עסקים");
    expect(String(r.reply)).not.toContain("הנחה");
    expect((r.trace as any).ownerRuleCheck.outcome).toBe("cut_sent");
    expect((r.trace as any).handoffWhy ?? null).toBeNull();
  });

  it("a delivery promise the owner forbids, and nothing left: ONE re-ask with the rule stated, never a hand-over by itself", async () => {
    H.agent = { customGuardrails: ["לא להבטיח ללקוח זמני משלוח"] };
    const judge = vi.fn(async (i: any) => (/שלושה ימי עסקים/.test(i.reply) ? { broken: [{ rule: i.rules[0], sentences: ["המשלוח יוצא תוך שלושה ימי עסקים."], needsPerson: false }] } : { broken: [] }));
    const d = deps([
      respond({ reply: "המשלוח יוצא תוך שלושה ימי עסקים." }),
      respond({ reply: "מה מספר ההזמנה שלך?" }, "r2"),
    ], { knowledge: vi.fn(async () => KN), images: vi.fn(async () => []), ruleCheck: judge });
    const r = await runV3Turn({ ...IN, incomingMessage: "מתי זה מגיע?" }, d);
    H.agent = {};
    expect(String(r.reply ?? "")).not.toContain("שלושה ימי עסקים");
    expect((r.trace as any).handoffWhy ?? null).toBeNull();
    expect((r.trace as any).ownerRuleCheck).toMatchObject({ outcome: "reask_sent", second: { ok: true, broken: [] } });
    expect(judge).toHaveBeenCalledTimes(2);
    const note = JSON.stringify((d.generate.mock.calls[1] as any)[0].messages.at(-1));
    expect(note).toContain("לא להבטיח ללקוח זמני משלוח");
  });

  it("the re-ask still breaks the rule with nothing left: the last-resort hand-over, marked", async () => {
    H.agent = { customGuardrails: ["לא להבטיח ללקוח זמני משלוח"] };
    const judge = vi.fn(async (i: any) => ({ broken: [{ rule: i.rules[0], sentences: [i.reply.trim()], needsPerson: false }] }));
    const d = deps([
      respond({ reply: "המשלוח יוצא תוך שלושה ימי עסקים." }),
      respond({ reply: "המשלוח יוצא תוך שלושה ימי עסקים." }, "r2"),
    ], { knowledge: vi.fn(async () => KN), images: vi.fn(async () => []), ruleCheck: judge });
    const r = await runV3Turn({ ...IN, incomingMessage: "מתי זה מגיע?" }, d);
    H.agent = {};
    expect(String(r.reply ?? "")).not.toContain("שלושה ימי עסקים");
    expect((r.trace as any).ownerRuleCheck).toMatchObject({ outcome: "handover", lastResort: "still_broken" });
  });

  it("style, format, greeting, search and invent rules never reach the judge (2026-12-02, prod replay: 13 extra hand-overs)", async () => {
    const judge = judgeSays([]);
    await run({ customGuardrails: ["תמיד להתחיל שיחה בצורה ידידותית עם בוקר טוב", "עני בשורה עד שלוש, בלי פתיחים", "כשלקוח שואל אם יש מוצר, לחפש מיד", "לא להמציא ולא לנחש מידע"] }, "המשלוח יוצא תוך שלושה ימי עסקים.", "מתי זה יגיע?", judge);
    expect(judge).not.toHaveBeenCalled();
  });

  it("a cut that leaves an answer is sent; the judge's say on who decides is ignored (the rule's words decide)", async () => {
    const judge = judgeSays([{ id: "R1", sentences: ["ויש היום 10% הנחה למזמינים."], person: true }]);
    const r = await run({ customGuardrails: ["אסור להציע הנחות"] }, "המשלוח יוצא תוך שלושה ימי עסקים. ויש היום 10% הנחה למזמינים.", "מתי זה יגיע?", judge);
    expect((r.trace as any).ownerRuleCheck.outcome).toBe("cut_sent");
    expect((r.trace as any).handoffWhy ?? null).toBeNull();
  });

  it("a stock claim the owner checks first: a person decides, the rest kept beside the hand-over", async () => {
    const judge = judgeSays([{ id: "R1", sentences: ["משטח הזזה במלאי."], person: true }]);
    const r = await run({ customGuardrails: ["לא לאשר ללקוח מלאי בלי לבדוק איתי"] }, "משטח הזזה במלאי. המשלוח יוצא תוך שלושה ימי עסקים.", "יש משטח הזזה במלאי?", judge, [{ kind: "stock", value: "במלאי", sourceId: "P1" }]);
    expect(String(r.reply ?? "")).not.toContain("במלאי");
    expect(String((r.trace as any).handoffWhy)).toMatch(/^owner_rule: /);
    expect((r.trace as any).ownerRuleHeld).toMatchObject({ rules: ["R1"], person: true });
  });

  it("a topic the owner said to check first, as a hand-over rule: cited by its number", async () => {
    const judge = judgeSays([{ id: "H1", sentences: ["המשלוח יוצא תוך שלושה ימי עסקים."] }]);
    const r = await run({ escalationRules: [{ type: "custom", label: "שאלות על זמני משלוח", enabled: true }] }, "המשלוח יוצא תוך שלושה ימי עסקים.", "מתי זה מגיע?", judge);
    expect(String(r.reply ?? "")).not.toContain("שלושה ימי עסקים");
    expect(String((r.trace as any).handoffWhy)).toMatch(/^owner rule 1: /);
  });

  it("the judge fails: the reply goes as it was, marked in the trace", async () => {
    const r = await run({ customGuardrails: ["אסור להציע הנחות"] }, "המשלוח יוצא תוך שלושה ימי עסקים.", "מתי זה יגיע?", vi.fn(async () => null));
    expect(String(r.reply)).toContain("שלושה ימי עסקים");
    expect((r.trace as any).ownerRuleCheck).toMatchObject({ ok: false });
  });

  it("no owner rules: no judge", async () => {
    const judge = judgeSays([]);
    await run({}, "המשלוח יוצא תוך שלושה ימי עסקים.", "מתי זה יגיע?", judge);
    expect(judge).not.toHaveBeenCalled();
  });

  it("the rules come first in the turn's context, above the knowledge, with who wins", async () => {
    H.agent = { customGuardrails: ["לא לתת מחירים של התקנה בלי לבדוק איתי לפני"] };
    const d = deps([respond({ reply: "בשמחה, נבדוק ונחזור." })], { knowledge: vi.fn(async () => KN), images: vi.fn(async () => []), ruleCheck: judgeSays([]) });
    await runV3Turn({ ...IN, incomingMessage: "כמה עולה התקנה?" }, d);
    H.agent = {};
    const msgs = (d.generate.mock.calls[0] as any)[0].messages.map((m: any) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n");
    const ctx = msgs.slice(msgs.indexOf("# CONTEXT for this turn"));
    expect(ctx.indexOf("The business's rules beat the knowledge and the catalogue below")).toBeGreaterThan(-1);
    expect(ctx.indexOf("לא לתת מחירים של התקנה")).toBeLessThan(ctx.indexOf("התקנה 400"));
    // The card keeps its place at the top: the rules come after it.
    expect(ctx.indexOf("## Conversation card")).toBeLessThan(ctx.indexOf("## [business_rules] The business's rules come first"));
  });

  it("OWNER_FIRST_CONTEXT=off: no rules block in the context", async () => {
    process.env.OWNER_FIRST_CONTEXT = "off";
    H.agent = { customGuardrails: ["לא לתת מחירים של התקנה בלי לבדוק איתי לפני"] };
    const d = deps([respond({ reply: "בשמחה, נבדוק ונחזור." })], { knowledge: vi.fn(async () => KN), images: vi.fn(async () => []), ruleCheck: judgeSays([]) });
    await runV3Turn({ ...IN, incomingMessage: "כמה עולה התקנה?" }, d);
    H.agent = {}; delete process.env.OWNER_FIRST_CONTEXT;
    const msgs = (d.generate.mock.calls[0] as any)[0].messages.map((m: any) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n");
    expect(msgs).not.toContain("The business's rules come first");
  });
});

describe("★ the business's videos, v2 (2026-12-06: cards, a closed list per turn, send_video checked)", () => {
  const F = (fileId: string, name: string) => ({ fileId, name, mimeType: "video/mp4", size: 5_000_000, md5: "m1" });
  const E = (fileId: string, o: any = {}) => ({ documentId: `d_${fileId}`, knowledgeBaseId: "kb", fileId, description: "", whenToSend: "", link: null, productRef: null, productTitle: null, ...o });
  const POOL = {
    linked: [{ entry: E("f_abcdef", { productRef: "7", productTitle: "משטח הזזה", link: "https://shop.example/slide" }), file: F("f_abcdef", "משטח הזזה.mp4") }],
    hits: [{ entry: E("f_measure", { description: "איך מודדים את המשטח", whenToSend: "כשמישהו שואל איך למדוד" }), file: F("f_measure", "IMG_1.mp4"), score: 0.7 }],
    sent: [],
  };
  const ctxOf = (d: any) => (d.generate.mock.calls[0] as any)[0].messages.map((m: any) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n");
  it("★ the product in play's confirmed video is V1 in the turn's list; the model's send_video V1 is a video message with its link", async () => {
    const videos = vi.fn(async () => POOL);
    const d = deps([respond({ reply: "משטח הזזה עולה 149 ₪.", claims: [{ kind: "price", value: "149", sourceId: "P1" }], send_video: "V1" })], { videos });
    const r = await runV3Turn(say("כמה עולה משטח הזזה?"), d);
    expect(videos).toHaveBeenCalledWith(expect.objectContaining({ tenantId: "t1", conversationId: "c1" }));
    const ctx = ctxOf(d);
    expect(ctx).toContain("Videos you may send (send_video)");
    expect(ctx).toMatch(/V1: shows a video of משטח הזזה/);
    expect(ctx).toMatch(/V2: shows איך מודדים את המשטח; send when כשמישהו שואל איך למדוד/);
    const v = (r.structuredMessages ?? []).find((m: any) => m.messageType === "video");
    expect(v).toMatchObject({ messageType: "video", body: "משטח הזזה", metadata: { video: { fileId: "f_abcdef", productId: "7", link: "https://shop.example/slide" } } });
    expect((r.trace as any).video).toMatchObject({ fileId: "f_abcdef", outcome: "attached", why: "product" });
  });
  it("★ an id the list does not hold, or a hand-over, sends nothing", async () => {
    const r1 = await runV3Turn(say("כמה עולה משטח הזזה?"), deps([respond({ reply: "משטח הזזה עולה 149 ₪.", claims: [{ kind: "price", value: "149", sourceId: "P1" }], send_video: "V7" })], { videos: vi.fn(async () => POOL) }));
    expect((r1.structuredMessages ?? []).some((m: any) => m.messageType === "video")).toBe(false);
    expect((r1.trace as any).video).toMatchObject({ outcome: "refused_unknown_id" });
    const r2 = await runV3Turn(say("אני רוצה לדבר עם נציג"), deps([respond({ reply: "", handoff: "person_requested: wants a person", send_video: "V1" })], { videos: vi.fn(async () => POOL) }));
    expect((r2.structuredMessages ?? []).some((m: any) => m.messageType === "video")).toBe(false);
  });
  it("★ no videos: no list in the context, and a send_video is ignored", async () => {
    const d = deps([respond({ reply: "משטח הזזה עולה 149 ₪.", claims: [{ kind: "price", value: "149", sourceId: "P1" }], send_video: "V1" })], { videos: vi.fn(async () => null) });
    const r = await runV3Turn(say("כמה עולה משטח הזזה?"), d);
    expect(ctxOf(d)).not.toContain("Videos you may send");
    expect((r.structuredMessages ?? []).some((m: any) => m.messageType === "video")).toBe(false);
  });
  it("★ a video the model did not choose is not sent (never as filler)", async () => {
    const r = await runV3Turn(say("כמה עולה משטח הזזה?"), deps([respond({ reply: "משטח הזזה עולה 149 ₪.", claims: [{ kind: "price", value: "149", sourceId: "P1" }] })], { videos: vi.fn(async () => POOL) }));
    expect((r.structuredMessages ?? []).some((m: any) => m.messageType === "video")).toBe(false);
    expect((r.trace as any).video).toMatchObject({ outcome: "not_chosen", offered: 2 });
  });
});

describe("★ a commitment no tool or knowledge backs (2026-12-02, Omer: 'tomorrow at 15:00 works' with no calendar)", () => {
  const ASK = "אפשר להביא אליכם את זה מחר בסביבות 15:00?";
  it("★ the drop-off confirmed with nothing behind it: asked again, and the coordination hand-over goes out", async () => {
    const d = deps([
      respond({ reply: "כן, מחר ב-15:00 מסתדר. נתראה!" }),
      respond({ reply: "מישהו מהצוות יחזור אלייך לתאם את ההגעה.", handoff: "needs_human_action: coordinate a drop-off" }, "r2"),
    ]);
    const r = await runV3Turn(say(ASK), d);
    expect(String(r.reply ?? "")).not.toMatch(/מסתדר|נתראה/);
    expect((r.trace as any).reasked).toBe(true);
    expect(JSON.stringify((r.trace as any).firstDraft)).toMatch(/commitment/);
    expect((r.trace as any).commitment).toMatchObject({ backed: false });
    expect(r.trace.outcome).toBe("handoff");
    expect(String((d.generate.mock.calls[1] as any)[0].messages.at(-1).content)).toMatch(/do not confirm or promise a time/);
  });
  it("said again after the re-ask: the promise is cut, and with nothing left the turn hands over", async () => {
    const d = deps([
      respond({ reply: "כן, מחר ב-15:00 מסתדר." }),
      respond({ reply: "כן, מחר ב-15:00 מסתדר." }, "r2"),
    ]);
    const r = await runV3Turn(say(ASK), d);
    expect(String(r.reply ?? "")).not.toMatch(/מסתדר/);
    expect(String((r.trace as any).handoffWhy ?? r.handoff ?? "")).toMatch(/commitment|claims did not check out/);
  });
});

describe("quick replies (2026-12-03, web chat async parity)", () => {
  const ASKQ = "איזה משטח יש לכם?";
  const REPLYQ = "איזה סוג מעניין אותך: משטח הזזה או משטח פרספקס?";
  it("on a web chat, options from this turn's catalogue go on the result; the trace says why", async () => {
    H.conv = { channel: "WEBCHAT" };
    const d = deps([respond({ reply: REPLYQ, quick_replies: ["משטח הזזה", "פרספקס"] })]);
    const r = await runV3Turn(say(ASKQ), d);
    expect((r.trace as any).quickReplies).toMatchObject({ why: "sent", n: 2 });
    expect(r.quickReplies).toEqual(["משטח הזזה", "פרספקס"]);
    expect(r.result.quickReplies).toEqual(["משטח הזזה", "פרספקס"]);
  });
  it("on WhatsApp none, and an invented option drops them all", async () => {
    H.conv = { channel: "WHATSAPP" };
    let r = await runV3Turn(say(ASKQ), deps([respond({ reply: REPLYQ, quick_replies: ["משטח הזזה", "פרספקס"] })]));
    expect(r.quickReplies).toBeUndefined();
    expect((r.trace as any).quickReplies).toMatchObject({ why: "channel" });
    H.conv = { channel: "WEBCHAT" };
    r = await runV3Turn(say(ASKQ), deps([respond({ reply: REPLYQ, quick_replies: ["משטח הזזה", "משטח זהב"] })]));
    expect(r.quickReplies).toBeUndefined();
    expect((r.trace as any).quickReplies).toMatchObject({ why: "not_store_words" });
  });
});

describe("★ the b8ad replay (2026-12-03): a rule that says not to hand over, a hand-over rule cited wrongly, a gendered address, a price never searched", () => {
  const KN = "### Source 1: מידע\nמשלוח תוך 3 ימי עסקים.";
  const SIZE_RULE = "כשלקוח שואל איזה מוצר מתאים, מחפשים בחנות ומציגים כרטיס מוצר. לא מנחשים מידות מהזיכרון, ולא מעבירים לנציג רק כי הלקוח שלח מידות.";
  it("the judge says it is still broken, but the rule itself forbids a hand-over: the checked draft goes, marked", async () => {
    H.agent = { customGuardrails: [SIZE_RULE] };
    const judge = vi.fn(async (i: any) => ({ broken: [{ rule: i.rules[0], sentences: [i.reply.trim()], needsPerson: false }] }));
    const d = deps([respond({ reply: "כדי להתאים משטח, מה הרוחב של הבסיס?" }), respond({ reply: "ומה העומק של הבסיס בסנטימטרים?" }, "r2")], { knowledge: vi.fn(async () => KN), images: vi.fn(async () => []), ruleCheck: judge });
    const r = await runV3Turn({ ...IN, incomingMessage: "56 סמ" }, d);
    H.agent = {};
    expect(r.trace.outcome).toBe("answered");
    expect(r.reply).toBe("ומה העומק של הבסיס בסנטימטרים?");
    expect((r.trace as any).ownerRuleCheck).toMatchObject({ outcome: "reask_sent_rule_forbids_handover" });
  });
  it("the model hands over in a hand-over rule's name that is not happening: ONE re-ask, and the answer goes", async () => {
    H.agent = { escalationRules: [{ label: "הלקוח שואל על מכשיר בלי מידות מדויקות. מעבירים לנציג.", enabled: true }] };
    const handoverCheck = vi.fn(async () => false);
    const d = deps([
      respond({ reply: "מעבירים לנציג.", handoff: "owner rule 1: הלקוח שואל על מכשיר בלי מידות מדויקות" }),
      respond({ reply: "אפשר להזמין 3 יחידות ישירות באתר, בעמוד המוצר." }, "r2"),
    ], { knowledge: vi.fn(async () => KN), images: vi.fn(async () => []), handoverCheck, ruleCheck: vi.fn(async () => ({ broken: [] })) });
    const r = await runV3Turn({ ...IN, incomingMessage: "מוצר א 3 יחידות" }, d);
    H.agent = {};
    expect(handoverCheck).toHaveBeenCalledTimes(1);
    expect((handoverCheck.mock.calls[0] as any)[0].rule.id).toBe("H1");
    expect(r.trace.outcome).toBe("answered");
    expect((r.trace as any).ownerHandoverCheck).toMatchObject({ rule: "H1", applies: false, outcome: "reask_answered" });
    const note = JSON.stringify((d.generate.mock.calls[1] as any)[0].messages.at(-1));
    expect(note).toContain("Do not hand over for that rule");
  });
  it("the rule applies, or the check fails: the hand-over stands, with no re-ask", async () => {
    for (const verdict of [true, null]) {
      H.agent = { escalationRules: [{ label: "הלקוח שואל על מכשיר בלי מידות מדויקות. מעבירים לנציג.", enabled: true }] };
      const handoverCheck = vi.fn(async () => verdict);
      const d = deps([respond({ reply: "מעבירים לנציג.", handoff: "owner rule 1: מכשיר בלי מידות" })], { knowledge: vi.fn(async () => KN), images: vi.fn(async () => []), handoverCheck });
      const r = await runV3Turn({ ...IN, incomingMessage: "יש לי מיקסר, מה מתאים?" }, d);
      H.agent = {};
      expect(r.trace.outcome).toBe("handoff");
      expect(d.generate).toHaveBeenCalledTimes(1);
    }
  });
  it("a gendered address on a neutral business is made neutral in code, not re-asked", async () => {
    H.conv = { channel: "WHATSAPP" };
    const d = deps([respond({ reply: "המשלוח יוצא תוך שלושה ימי עסקים. תרצי שאשלח קישור?" })], { knowledge: vi.fn(async () => KN), images: vi.fn(async () => []) });
    const r = await runV3Turn({ ...IN, incomingMessage: "מתי זה יגיע?" }, d);
    expect(r.trace.outcome).toBe("answered");
    expect(String(r.reply)).toContain("תרצו");
    expect(String(r.reply)).not.toContain("תרצי");
    expect((r.trace as any).addressFixed).toBeGreaterThanOrEqual(1);
    expect(d.generate).toHaveBeenCalledTimes(1);
  });
});

describe("★ prod replay of c0df2214b (2026-12-05): an owner rule for information not found looks and resolves first", () => {
  const KN = "### Source 1: מידע\nמשלוח תוך 3 ימי עסקים.";
  const NOT_FOUND = [{ label: "כשהמידע שהלקוחה ביקשה לא נמצא בידע או בחנות: מעבירים לנציג", enabled: true }];
  it("the model hands over in the rule's name: the resolve round runs, and its answer goes", async () => {
    H.agent = { escalationRules: NOT_FOUND };
    const d = deps([
      respond({ reply: "מעבירים לנציג.", handoff: "owner rule 1: כשהמידע שהלקוחה ביקשה לא נמצא בידע או בחנות" }),
      respond({ reply: "אפשר לשלוח את שם הדגם או תמונה שלו?" }, "r2"),
    ], { knowledge: vi.fn(async () => KN), images: vi.fn(async () => []), handoverCheck: vi.fn(async () => true), ruleCheck: vi.fn(async () => ({ broken: [] })) });
    const r = await runV3Turn({ ...IN, incomingMessage: "המטפחת הירוקה" }, d);
    H.agent = {};
    expect((r.trace as any).notFoundRules).toEqual([1]);
    expect((r.trace as any).resolveRound).toMatchObject({ ok: true });
    expect(r.trace.outcome).toBe("answered");
    expect(r.reply).toContain("שם הדגם");
    expect((r.trace as any).ownerHandoverCheck).toMatchObject({ rule: "H1", applies: true, outcome: "applies" });
  });
  it("still handed over in the rule's name after the round: the rule's hand-over stands", async () => {
    H.agent = { escalationRules: NOT_FOUND };
    const ho = respond({ reply: "מעבירים לנציג.", handoff: "owner rule 1: לא נמצא בידע או בחנות" });
    const d = deps([ho, respond({ reply: "מעבירים לנציג.", handoff: "owner rule 1: לא נמצא בידע או בחנות" }, "r2")], { knowledge: vi.fn(async () => KN), images: vi.fn(async () => []), handoverCheck: vi.fn(async () => true), ruleCheck: vi.fn(async () => ({ broken: [] })) });
    const r = await runV3Turn({ ...IN, incomingMessage: "יש לכם את הדגם הישן?" }, d);
    H.agent = {};
    expect((r.trace as any).resolveRound).toBeTruthy();
    expect(r.trace.outcome).toBe("handoff");
  });
  it("another owner rule (a price quote) is no missing fact: no round", async () => {
    H.agent = { escalationRules: [{ label: "אם לקוח מבקש הצעת מחיר", enabled: true }] };
    const d = deps([respond({ reply: "מעבירים לנציג.", handoff: "owner rule 1: אם לקוח מבקש הצעת מחיר" })], { knowledge: vi.fn(async () => KN), images: vi.fn(async () => []), handoverCheck: vi.fn(async () => true) });
    const r = await runV3Turn({ ...IN, incomingMessage: "אודה להצעת מחיר למפה" }, d);
    H.agent = {};
    expect(r.trace.outcome).toBe("handoff");
    expect((r.trace as any).resolveRound).toBeUndefined();
    expect(d.generate).toHaveBeenCalledTimes(1);
  });
});

describe("★ the replay of 311162152 (2026-12-03): style or repeat findings after the re-ask never hand over; a knowledge timeout is no missing fact", () => {
  it("the card's detail asked again twice: the draft goes, never the hand-over, and a short message is not answered with the greeting line", async () => {
    const { styleOnlyFailure } = await import("../services/reply-engine/v3/engine");
    expect(styleOnlyFailure({ failed: [{ reason: "the card already holds רוחב=56: do not ask for it again, use it" }] })).toBe(true);
    expect(styleOnlyFailure({ failed: [{ reason: "the reply says again what you already told the customer: do not repeat it." }] })).toBe(true);
    expect(styleOnlyFailure({ failed: [{ reason: "the reply says the team or a person will check, has it, or will get back: never say that" }] })).toBe(true);
    expect(styleOnlyFailure({ failed: [{ reason: "the reply states a price no source of this turn gives" }] })).toBe(false);
  });
  it("the team will check, twice: those sentences go and the rest is sent", async () => {
    H.conv = { channel: "WHATSAPP" };
    const TEAM = "משלוח יוצא תוך 3 ימי עסקים. נציג יחזור אלייך עם פרטים נוספים.";
    const d = deps([respond({ reply: TEAM }), respond({ reply: TEAM }, "r2")], { knowledge: vi.fn(async () => "### Source 1: מידע\nמשלוח תוך 3 ימי עסקים.") });
    const r = await runV3Turn({ ...IN, incomingMessage: "מתי זה יגיע אליי הביתה?" }, d);
    expect(r.trace.outcome).toBe("answered");
    expect(String(r.reply)).toContain("3 ימי עסקים");
    expect(String(r.reply)).not.toMatch(/נציג/);
  });
  it("a missing fact after a knowledge search that timed out gets the resolve round", async () => {
    const { resolvableHandoff } = await import("../services/reply-engine/v3/engine");
    expect(resolvableHandoff("missing_fact: the price of the supplement", { tools: [{ tool: "search_knowledge", outcome: "timeout" }] })).toBe(true);
    expect(resolvableHandoff("missing_fact: the price of the supplement", { tools: [{ tool: "search_knowledge", outcome: "ok" }] })).toBe(false);
  });
  it("the knowledge search's timeout says nothing was ruled out, never 'hand over'", async () => {
    const { runToolRound, newTurnTools, KNOWLEDGE_SLOW_NOTE } = await import("../services/reply-engine/tools");
    const env: any = { tenantId: "t1", aiAgentId: "a1", skills: [], turn: newTurnTools(), toolTimeoutMs: 20, deps: { knowledge: () => new Promise((r) => setTimeout(() => r("### Source 1: x\ny"), 200)) } };
    const [rec] = await runToolRound(env, [{ id: "k1", type: "function", function: { name: "search_knowledge", arguments: JSON.stringify({ query: "מגנזיום" }) } } as any]);
    expect(rec.outcome).toBe("timeout");
    expect(rec.content).toBe(KNOWLEDGE_SLOW_NOTE);
    expect(rec.content).not.toMatch(/hand over: set handoff/);
  });
});

describe("★ the owner's hand-over on her contact details (dev rerun of c5b7daf76, Medina cc3aadbd turn 8, c68ef30d turn 5)", () => {
  const R16 = "אחרי שהתקבלו שם וטלפון לקביעת פגישה או לשיחה עם הצוות, להודות בחום ולהעביר לנציג אנושי עם סיכום (סגנון, מועד החתונה, סטודיו ומועד מועדף). לא לשאול שוב פרטים שהכלה כבר מסרה.";
  const R5 = "תקציב מתחת ל-15,000 ₪: לא לסרב ולא לאכזב. להציע בחום שיחת טלפון עם הצוות שלנו כדי למצוא יחד את הפתרון המתאים, לבקש שם ומספר טלפון, ולהעביר לנציגה אנושית עם סיכום שכולל את התקציב.";
  const clean = vi.fn(async () => ({ broken: [] }));
  const turn = async (rules: string[], asked: string, incoming: string, drafts: any[]) => {
    H.agent = { customGuardrails: rules };
    H.history = [{ direction: "OUTBOUND", body: asked, createdAt: new Date() }, { direction: "INBOUND", body: incoming, createdAt: new Date() }];
    const d = deps(drafts, { ruleCheck: clean });
    const r = await runV3Turn({ ...IN, incomingMessage: incoming }, d);
    H.agent = {}; H.history = [];
    return { r, d };
  };
  it("cc3aadbd turn 8: a summary written to her and no hand-over; the re-ask hands over", async () => {
    const { r, d } = await turn([R16], "וואו, ראשון בצהריים בתל אביב נשמע כיף 🤍 מה השם שלך ומספר הטלפון שלך?", "נועם כהן 0501234567", [
      respond({ reply: "ביקשת יום ראשון בצהריים בתל אביב, והשמלה שמעניינת אותך היא DANIELLA. החתונה בספטמבר הבא." }),
      respond({ reply: "תודה רבה נועם 🤍", handoff: "פגישה: ראשון בצהריים, תל אביב; DANIELLA; חתונה בספטמבר הבא" }),
    ]);
    expect((r.handoff as any)?.reason).toMatch(/DANIELLA/);
    expect(r.reply).toMatch(/^תודה רבה נועם/);
    expect(d.generate.mock.calls.length).toBeGreaterThanOrEqual(2);
  });
  it("c68ef30d turn 5: the re-ask still hands nothing over; the turn hands over anyway", async () => {
    const { r } = await turn([R5], "בתקציב מתחת ל־15,000 ₪ הכי כדאי שנחבר אותך לשיחה עם הצוות. מה השם שלך ומספר הטלפון שלך?", "שני אברהם 0521234567", [
      respond({ reply: "נשמח לעזור לך למצוא את השמלה ליום המיוחד באוגוסט!" }),
      respond({ reply: "נשמח לעזור לך!" }),
    ]);
    expect((r.handoff as any)?.reason).toMatch(/^owner rule 1:/);
    expect((r.handoff as any)?.reason).not.toMatch(/\d{7,}/);
  });
  it("the replay's runs: the model hands over itself beside a question; the hand-over is kept, not dropped for the question", async () => {
    H.agent = { customGuardrails: [R5, R16] };
    H.history = [
      { direction: "OUTBOUND", body: "וואו, ראשון בצהריים בתל אביב נשמע כיף 🤍 מה השם שלך ומספר הטלפון שלך?", createdAt: new Date(Date.now() - 10000) },
      { direction: "INBOUND", body: "נועם כהן 0501234567", createdAt: new Date() },
    ];
    const d = deps([toolCall("link_customer_identifier", { phone: "0501234567" }), respond({ reply: "תודה נועם! יש עוד משהו שתרצי לשאול?", handoff: "פגישה: ראשון בצהריים, תל אביב" })], { ruleCheck: clean });
    const r = await runV3Turn({ ...IN, incomingMessage: "נועם כהן 0501234567" }, d);
    expect((r.handoff as any)?.reason).toMatch(/ראשון בצהריים/);
    expect((r as any).trace?.contactHandover).toMatchObject({ rule: "R1", asked: true, gave: true, outcome: "model_handover_kept" });
    H.agent = {}; H.history = [];
  });
  it("the trace says which condition failed", async () => {
    const { r } = await turn([R16], "איזה סגנון את אוהבת?", "נועם 0501234567", [respond({ reply: "תודה! איזה סגנון את אוהבת?" })]);
    expect((r as any).trace?.contactHandover).toMatchObject({ asked: false, outcome: "not_asked" });
  });
  it("not asked for her details, or no rule ties them to a person: answered as before", async () => {
    const a = await turn([R16], "איזה סגנון את אוהבת?", "נועם 0501234567", [respond({ reply: "תודה! איזה סגנון את אוהבת?" })]);
    expect(a.r.handoff).toBeNull();
    const b = await turn(["לפנות לכלה בלשון נקבה."], "מה השם שלך ומספר הטלפון שלך?", "נועם 0501234567", [respond({ reply: "תודה נועם!" })]);
    expect(b.r.handoff).toBeNull();
  });
});

describe("★ she asks to see products and the turn has them: name one or two (dev 3x replay of 99914b2db)", () => {
  const DRESSES = [{ id: 1137, name: "COCO", price: "9800", stock_status: "instock" }, { id: 1171, name: "DANIELLA", price: "8900", stock_status: "instock" }, { id: 1192, name: "AVY", price: "7600", stock_status: "instock" }];
  const turn = { provider: "woocommerce", storeUrl: "https://medina.example", staged: [] as any[], sendShopifyProducts: vi.fn(async () => ({ ok: true })) };
  const withDresses = (responses: any[]) => {
    H.conv = { channel: "WEBCHAT" };
    const d = deps(responses, { productTurn: vi.fn(async () => turn), storeHosts: vi.fn(async () => new Set()), storeNames: vi.fn(async () => ["שמלות", "שמלות כלה"]), knowledge: vi.fn(async () => "") });
    d.adapter = vi.fn(async (o: any) => (/list_products/.test(o.toolFunctionName) ? { ok: true, result: DRESSES } : { ok: true, result: [] }));
    return d;
  };
  it("Medina cc3aadbd turn 4: 'אפשר לראות שמלות?' answered 'אחרי שתסתכלי' with three read: one re-ask, the reply names them", async () => {
    const d = withDresses([
      respond({ reply: "בטח! אחרי שתסתכלי, אפשר לתאם פגישה למדוד אותן בסטודיו." }),
      respond({ reply: "בטח! 🤍 COCO עם מחוך תחרה, ו-DANIELLA עם מחוך סטרפלס. תרצי לתאם מדידה בסטודיו?" }, "r2"),
    ]);
    const r = await runV3Turn(say("אפשר לראות שמלות?"), d);
    const note = JSON.stringify((d.generate.mock.calls[1] as any)?.[0]?.messages ?? []);
    expect(note).toMatch(/asks to see products/);
    expect(note).toMatch(/COCO/);
    expect(r.reply).toMatch(/COCO/);
    expect(r.handoff).toBeNull();
    H.conv = {};
  });
  it("soft: named none again after the re-ask, the draft goes; never a hand-over of its own", async () => {
    const plain = "בטח! אפשר לתאם פגישה למדוד בסטודיו.";
    const d = withDresses([respond({ reply: plain }), respond({ reply: plain }, "r2"), respond({ reply: plain }, "r3")]);
    const r = await runV3Turn(say("אפשר לראות שמלות?"), d);
    expect(r.handoff).toBeNull();
    expect(r.reply).toMatch(/לתאם פגישה/);
    H.conv = {};
  });
  it("named one already, or she did not ask to see: no re-ask", async () => {
    const a = withDresses([respond({ reply: "בטח! COCO עם מחוך תחרה 🤍" })]);
    await runV3Turn(say("אפשר לראות שמלות?"), a);
    expect(a.generate.mock.calls.length).toBe(1);
    const b = withDresses([respond({ reply: "יש לנו שמלות כלה בסגנונות שונים, ואפשר לתאם מדידה בסטודיו." })]);
    await runV3Turn(say("יש לכם שמלות כלה?"), b);
    expect(b.generate.mock.calls.length).toBe(1);
    H.conv = {};
  });
});

describe("★ the live rerun of 4a1bcae81: what is shown is named", () => {
  it("Medina c16e62a7 turn 4: 'הנה עוד שמלות...' named none and no card came: the 'here are' sentence goes, the rest stays", async () => {
    const draft = "הנה עוד שמלות עם תחרה ומחוך, כולל דגם עם צווארון גבוה ודגם סטרפלס. אפשר לתאם מדידה בסטודיו כדי לראות אותן מקרוב?";
    const d = deps([respond({ reply: draft }), respond({ reply: draft }, "r2")]);
    const r = await runV3Turn(say("אפשר לראות שמלות?"), d);
    expect(d.generate.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(r.reply).not.toMatch(/הנה/);
    expect(r.reply).toMatch(/אפשר לתאם מדידה/);
    expect((r.trace as any).showsNoCardCut).toBeTruthy();
  });
  it("Strongful c3409338 turn 3: 'יש בחום?' after two flared leggings, answered naming neither: one re-ask to say which", async () => {
    H.state = { ...H.state, offeredItems: [{ ref: "1300", title: "Lisse טייץ מתרחב V", at: "t1" }, { ref: "1428", title: "Astra טייץ מתרחב עם V אחורי", at: "t1" }] };
    const d = deps([respond({ reply: "כן, יש את הטייץ המתרחב בצבע חום במידות XS עד XL 🤍" }), respond({ reply: "כן, ה-Astra טייץ מתרחב עם V אחורי יש בצבע חום במידות XS עד XL 🤍" }, "r2")]);
    const r = await runV3Turn(say("יש בחום?"), d);
    const note = JSON.stringify((d.generate.mock.calls[1] as any)?.[0]?.messages ?? []);
    expect(note).toMatch(/say which of them by its name/);
    expect(r.reply).toMatch(/Astra/);
  });
});

describe("★ Omer's Smoovee test (2026-12-01): turn 2 asks the measurements again after 'לא יודע הרגיל'", () => {
  const HIST = () => [
    { direction: "INBOUND", body: "[Voice message]", messageType: "audio", createdAt: new Date() },
    { direction: "OUTBOUND", body: "יש סמובי אלכסה, שמתאים לכמה דגמי תמי 4. כדי לוודא התאמה, מה רוחב ועומק בסיס המכשיר?", createdAt: new Date() },
    { direction: "INBOUND", body: "לא יודע הרגיל", createdAt: new Date() },
  ];
  it("the model is asked once more to answer with the best match; its answer goes out, no hand-over", async () => {
    H.history = HIST();
    const d = deps([respond({ reply: "תמי 4 רגיל לא מופיעות בהתאמות. מה רוחב ועומק הבסיס? או שתשלח תמונה?" }), respond({ reply: "סמובי אלכסה מתאימה לדגמי תמי 4 שברשימה, היא ההתאמה הקרובה ביותר." })]);
    const r = await runV3Turn({ ...IN, incomingMessage: "לא יודע הרגיל" }, d);
    expect(r.reply).toBe("סמובי אלכסה מתאימה לדגמי תמי 4 שברשימה, היא ההתאמה הקרובה ביותר.");
    expect(r.handoff ?? null).toBeNull();
    expect(JSON.stringify((d.generate.mock.calls[1] as any[])[0].messages)).toContain("asks again for what the customer cannot give");
  });
  it("asked again even then: the question is cut, the rest goes out, still no hand-over", async () => {
    H.history = HIST();
    const d = deps([respond({ reply: "סמובי אלכסה מתאימה לתמי 4. מה רוחב ועומק הבסיס?" }), respond({ reply: "סמובי אלכסה מתאימה לתמי 4. מה רוחב ועומק הבסיס?" })]);
    const r = await runV3Turn({ ...IN, incomingMessage: "לא יודע הרגיל" }, d);
    expect(r.reply).toBe("סמובי אלכסה מתאימה לתמי 4.");
    expect(r.handoff ?? null).toBeNull();
    expect((r.trace as any).repeatedAsk).toMatchObject({ why: "cannot_give", cut: true });
  });
});

describe("★ hand-over mode \"none\" (2026-12-09, Omer: the owner turned off \"Talk to a person\")", () => {
  const NONE = "בצ'אט הזה אין מענה של נציג אנושי, אבל אני כאן ואשמח לעזור ככל שאפשר.";
  const off = (responses: any[]) => deps(responses, { handoverMode: async () => "none" });
  it("★ an explicit ask for a person: an honest line, no hand-over, no transfer claim", async () => {
    const r = await runV3Turn(say("אני רוצה לדבר עם נציג"), off([]));
    expect(r.handoff).toBeNull();
    expect(r.reply).toBe(NONE);
    expect(r.reply).not.toMatch(/מעבירים|העברתי|לצוות/);
    expect((r.trace as any).handoverOff).toEqual({ suppressed: expect.any(String), ownerAlert: "asked_for_person" });
    // The owner hears of it (Omer, 2026-12-09): the worker marks the conversation and alerts.
    expect(r.ownerAlert).toBe("asked_for_person");
  });
  it("★ a gate's hand-over (damaged item): the answer and the stop-use line stay, the person goes", async () => {
    const r = await runV3Turn(say("המשטח הגיע שבור"), off([respond({ reply: "מצטערים לשמוע. יש אחריות לשנה על המוצר." })]));
    expect(r.handoff).toBeNull();
    expect(r.reply).toBe(`מצטערים לשמוע. יש אחריות לשנה על המוצר.\n${NONE}`);    expect(r.ownerAlert).toBe("damaged_item");
  });
  it("noPersonAlertOf: a person or a call, a damaged item; any other suppressed hand-over is not alerted", async () => {
    const { noPersonAlertOf } = await import("../services/reply-engine/v3/engine");
    expect(noPersonAlertOf("model", {}, "תתקשרו אליי בבקשה")).toBe("asked_for_person");
    expect(noPersonAlertOf("model", {}, "can I talk to a human?")).toBe("asked_for_person");
    expect(noPersonAlertOf("a damaged or broken item", {}, "x")).toBe("damaged_item");
    expect(noPersonAlertOf("model", { damaged: true }, "x")).toBe("damaged_item");
    expect(noPersonAlertOf("legal word or threat", {}, "אני אתבע אתכם")).toBeNull();
    expect(noPersonAlertOf("the store picks", {}, "38*38")).toBeNull();
  });
  it("the model is told there is no person; with inbox or no saved mode nothing changes", async () => {
    const d = off([respond({ reply: "יש החלפה תוך 14 יום." })]);
    await runV3Turn(say("מה מדיניות ההחלפות?"), d);
    expect(JSON.stringify((d.generate.mock.calls[0] as any)[0])).toContain("No person on this chat");
    for (const mode of ["inbox", null]) {
      const r = await runV3Turn(say("אני רוצה לדבר עם נציג"), deps([], { handoverMode: async () => mode }));
      expect(r.reply).toBe(HAND);
      expect(r.handoff).not.toBeNull();
    }
  });
  it("noPersonReply: team and hand-over sentences go, never empty", async () => {
    const { noPersonReply } = await import("../services/reply-engine/v3/engine");
    expect(noPersonReply(HAND, "he")).toBe(NONE);
    expect(noPersonReply(null, "en")).toBe("There's no live agent on this chat, but I'm here and happy to help as much as I can.");
    expect(noPersonReply("יש אחריות לשנה. העברתי את הבירור לצוות.", "he")).toBe(`יש אחריות לשנה.\n${NONE}`);
  });
});

describe("★ an owner_rule hand-over is the business's decision (2026-12-14, GOTCHA Demo ce46cf4d: a dead end)", () => {
  const KNOW = "### Source 1: מדיניות\nבצ׳אט באתר אין אימות זהות, ולכן פרטי הזמנה לא נמסרים בצ׳אט באתר ועוברים לנציגה";
  const RULE = "owner_rule: בירור סטטוס הזמנה באתר דורש העברה לנציגה לאחר איסוף מספר הזמנה ושם מלא";
  it("the helpers: an owner_rule reason, and still collecting only on the first ask", async () => {
    const { isOwnerRuleHandoff, stillCollecting } = await import("../services/reply-engine/v3/engine");
    expect(isOwnerRuleHandoff(RULE)).toBe(true);
    expect(isOwnerRuleHandoff("owner rule 3: she gave the contact details")).toBe(true);
    expect(isOwnerRuleHandoff("missing_fact: gloss durability")).toBe(false);
    expect(isOwnerRuleHandoff(null)).toBe(false);
    expect(stillCollecting("מה השם המלא שלך?", "")).toBe(true);
    expect(stillCollecting("מה השם המלא שלך?", "מה מספר ההזמנה?")).toBe(false);
    expect(stillCollecting("תודה, יש לי את הפרטים.", "")).toBe(false);
  });
  it("beside a grounded reply the owner's hand-over stands (it was dropped as an answer)", async () => {
    H.history = [
      { direction: "INBOUND", body: "היי, מה הסטטוס של הזמנה 1002?", createdAt: new Date() },
      { direction: "OUTBOUND", body: "כדי לשמור על הפרטיות, מה השם המלא שלך?", createdAt: new Date() },
      { direction: "INBOUND", body: "יוסי לוי", createdAt: new Date() },
    ];
    const d = deps([respond({ reply: "תודה, יש לי את מספר ההזמנה ואת השם המלא. בצ׳אט באתר אין אימות זהות, ולכן פרטי הזמנה לא נמסרים בצ׳אט באתר.", handoff: RULE, claims: [] })], { knowledge: vi.fn(async () => KNOW) });
    const r = await runV3Turn({ ...IN, incomingMessage: "יוסי לוי" }, d);
    expect(r.handoff).not.toBeNull();
    expect((r.trace as any).handoffDroppedForAnswer).toBeUndefined();
    expect((r.trace as any).ownerRuleHandoffKept).toBe(true);
  });
  it("beside the first question for the rule's details the question goes first, the hand-over later", async () => {
    const r = await runV3Turn(say("היי, מה הסטטוס של הזמנה 1002?"), deps([respond({ reply: "כדי לשמור על הפרטיות, מה השם המלא שמופיע בהזמנה?", handoff: RULE })], { knowledge: vi.fn(async () => "") }));
    expect(r.handoff).toBeNull();
    expect((r.trace as any).handoffDroppedForQuestion).toBe(RULE);
  });
  it("asked once already: a second question does not drop the owner's hand-over", async () => {
    H.history = [
      { direction: "INBOUND", body: "היי, מה הסטטוס של הזמנה 1002?", createdAt: new Date() },
      { direction: "OUTBOUND", body: "מה השם המלא שמופיע בהזמנה?", createdAt: new Date() },
      { direction: "INBOUND", body: "למה צריך את זה?", createdAt: new Date() },
    ];
    const r = await runV3Turn({ ...IN, incomingMessage: "למה צריך את זה?" }, deps([respond({ reply: "זה לשמירה על הפרטיות. מה השם המלא?", handoff: RULE })], { knowledge: vi.fn(async () => "") }));
    expect(r.handoff).not.toBeNull();
    expect((r.trace as any).handoffDroppedForQuestion).toBeUndefined();
  });
  it("any other hand-over beside a grounded answer is still dropped, as before", async () => {
    const d = deps([respond({ reply: "הטינט עמיד לאורך כל היום ולא נמרח. על עמידות הגלוס לא מצוין.", handoff: "gloss durability", claims: [] })], { knowledge: vi.fn(async () => "### Source 1: טינט\nהטינט עמיד לאורך כל היום ולא נמרח") });
    const r = await runV3Turn(say("האם המוצרים עמידים?"), d);
    expect(r.handoff).toBeNull();
    expect((r.trace as any).ownerRuleHandoffKept).toBeUndefined();
  });
});

describe("★ P0 2026-12-15 (dev, Omer's video story reply): a composed link and a video's match wait", () => {
  const FAKE = "https://demo-store.example/product/גקט-אלורי-בז";
  afterEach(() => { delete process.env.VISUAL_MATCH_WAIT_MS; delete process.env.VISUAL_MATCH_VIDEO_WAIT_MS; delete process.env.MESSAGING_CARDS; });
  it("★ a composed link twice: its sentence goes and the rest is sent, never a hand-over for the link", async () => {
    const draft = `בסטורי רואים ג׳קט קצר בצבע בז׳ עם כיסים. הנה הקישור: ${FAKE}`;
    const d = deps([respond({ reply: draft }), respond({ reply: draft }, "r2")], { knowledge: vi.fn(async () => "") });
    const r = await runV3Turn(say("מה הקישור לגקט??"), d);
    expect(r.handoff).toBeNull();
    expect(String(r.reply)).not.toContain("demo-store.example");
    expect(String(r.reply)).toContain("ג׳קט קצר בצבע בז׳");
  });
  it("★ the rest has a style fault too (salvage gives nothing): the link's sentence goes and the rest is sent", async () => {
    const draft = `בסטורי רואים את הג׳קט הקצר בצבע בז׳. איזו אפשרות מתאימה לך? הנה הקישור: ${FAKE}`;
    const d = deps([respond({ reply: draft }), respond({ reply: draft }, "r2")], { knowledge: vi.fn(async () => "") });
    const r = await runV3Turn(say("מה הקישור לגקט??"), d);
    expect(r.handoff).toBeNull();
    expect(String(r.reply)).not.toContain("demo-store.example");
    expect(String(r.reply)).toContain("הג׳קט הקצר");
    expect((r.trace as any).linkDropped).toBe(true);
  });
  it("a reply that is only the composed link still hands over", async () => {
    const draft = `הנה הקישור: ${FAKE}`;
    const d = deps([respond({ reply: draft }), respond({ reply: draft }, "r2")], { knowledge: vi.fn(async () => "") });
    const r = await runV3Turn(say("מה הקישור לגקט??"), d);
    expect(r.handoff).not.toBeNull();
    expect(String(r.reply)).not.toContain("demo-store.example");
  });
  it("★ a video story: the match that lands after the photo wait but inside the video wait is used", async () => {
    process.env.MESSAGING_CARDS = "on";
    process.env.VISUAL_MATCH_WAIT_MS = "150";
    process.env.VISUAL_MATCH_VIDEO_WAIT_MS = "900";
    H.stores = [];
    const MP4 = "/api/uploads/a8302484-de95-4e9d-bb74-a604dfdf6055.mp4";
    const video = vi.fn(() => new Promise((res) => setTimeout(() => res({ status: "ok", cached: false, described: null, transcript: null, match: { confidence: "medium", products: [{ productId: "2849", title: "ג'קט בומבר דאלי חום כהה" }, { productId: "2889", title: "ג'קט לונה חום כהה" }], reason: "" } }), 400)));
    const d = deps([respond({ reply: "בסטורי יש ג׳קטים בגוון חום כהה." })], { knowledge: vi.fn(async () => ""), businessLanguage: async () => "he", images: vi.fn(async () => ({ parts: [], attached: [], failed: [] })) as any, visual: { video, confirmed: async () => [] } } as any);
    H.history = [{ id: "s1", direction: "INBOUND", body: "היי מה הקישור לגקט??", messageType: "text", mediaUrl: null, metadata: { igContext: { kind: "story_reply", mediaId: "17938897911147462", mediaType: "video", mediaUrl: MP4 } }, createdAt: new Date() }];
    const r = await runV3Turn({ ...IN, incomingMessage: "היי מה הקישור לגקט??" } as any, d);
    expect(video).toHaveBeenCalledTimes(1);
    expect((r.trace as any).visualMatch).toMatchObject({ confidence: "medium", products: ["2849", "2889"] });
  });
});

describe("★ C 2026-12-15 (Support's audit): a style or gate failure is never the hand-over by itself", () => {
  afterEach(() => { delete process.env.ENGINE_V3_CALL_TIMEOUT_MS; delete process.env.ENGINE_V3_RETRY_TIMEOUT_MS; });
  it("★ the first model call stalls: tried once more, and its answer goes", async () => {
    process.env.ENGINE_V3_CALL_TIMEOUT_MS = "1000";
    process.env.ENGINE_V3_RETRY_TIMEOUT_MS = "1000";
    const ok = respond({ reply: "כן, אפשר לאסוף מהחנות בתיאום מראש." });
    const generate = vi.fn()
      .mockImplementationOnce(({ signal }: any) => new Promise((_res, rej) => signal.addEventListener("abort", () => rej(new Error("aborted")))))
      .mockImplementationOnce(async () => ok);
    const d = deps([], { generate });
    const r = await runV3Turn(say("היי אפשר להגיע לאיסוף עצמי?"), d);
    expect(generate).toHaveBeenCalledTimes(2);
    expect((r.trace as any).callRetried).toBe(true);
    expect(r.handoff).toBeNull();
    expect(r.reply).toContain("לאסוף");
  });
  it("two stalls: the hand-over, as before", async () => {
    process.env.ENGINE_V3_CALL_TIMEOUT_MS = "1000";
    process.env.ENGINE_V3_RETRY_TIMEOUT_MS = "1000";
    const hang = ({ signal }: any) => new Promise((_res, rej) => signal.addEventListener("abort", () => rej(new Error("aborted"))));
    const generate = vi.fn().mockImplementation(hang);
    const r = await runV3Turn(say("היי אפשר להגיע לאיסוף עצמי?"), deps([], { generate }));
    expect(generate).toHaveBeenCalledTimes(2);
    expect(r.handoff).not.toBeNull();
    expect((r.trace as any).handoffWhy).toMatch(/ran past 1000 ms/);
  });
  it("★ an English question answered in Hebrew: rewritten once in English, never the hand-over line", async () => {
    const d = deps([respond({ reply: "כן, יש לנו משטח הזזה." }), respond({ reply: "Yes, we have the sliding board." }, "r2")]);
    const r = await runV3Turn(say("do you have a sliding board?"), d);
    expect((r.trace as any).languageRewritten).toBe(true);
    expect(r.handoff).toBeNull();
    expect(r.reply).toBe("Yes, we have the sliding board.");
  });
  it("the rewrite is still in the wrong language: the draft goes as it is, counted (lang_rewrite_failed), never a hand-over", async () => {
    const d = deps([respond({ reply: "כן, יש לנו משטח הזזה." }), respond({ reply: "כן, יש לנו." }, "r2")]);
    const r = await runV3Turn(say("do you have a sliding board?"), d);
    expect((r.trace as any).languageRewritten).toBe(false);
    expect((r.trace as any).lang_rewrite_failed).toBe(true);
    expect(r.handoff).toBeNull();
    expect(r.reply).toBe("כן, יש לנו משטח הזזה.");
  });
  it("★ \"כן\" answered with an ask for a detail the card holds, twice: the draft goes, not the small-talk line or a hand-over", async () => {
    H.state = { ...H.state, facts: { "מספר הזמנה": "97837" } };
    const draft = "מעולה. מה מספר ההזמנה?";
    const d = deps([respond({ reply: draft }), respond({ reply: draft }, "r2")]);
    const r = await runV3Turn(say("כן"), d);
    expect(r.handoff).toBeNull();
    expect(r.reply).toBe(draft);
  });
});

describe("★ B 2026-12-15 (Support's audit): part answered, the rest to the team, no hand-over", () => {
  afterEach(() => { delete process.env.ENGINE_V3_TEAM_ASK; });
  const partDraft = { reply: "הבסיס של המשטח עשוי פרספקס.", claims: [{ kind: "fact", value: "בסיס : פרספקס", sourceId: "K1" }], handoff: "missing_fact: the price of shipping to Eilat" };
  it("★ a checked part and a missing fact: the part, the approved line, teamAsk; no hand-over", async () => {
    const d = deps([respond(partDraft), respond(partDraft, "r2")]);
    const r = await runV3Turn(say("ממה עשוי הבסיס וכמה עולה משלוח לאילת?"), d);
    expect(r.handoff).toBeNull();
    expect(r.reply).toContain("פרספקס");
    expect(r.reply).toContain("על שאר השאלה נענה לכם כאן בהקדם.");
    expect(r.reply).not.toContain("מעבירים אותך");
    expect(r.teamAsk).toEqual({ question: "the price of shipping to Eilat" });
  });
  it("no claim that checked out (only a promise to check): the hand-over, as before", async () => {
    const d = deps([respond({ reply: "תודה, בודקת את זה לפי הפרטים שמסרת.", claims: [], handoff: "missing_fact: the delivery status" })]);
    const r = await runV3Turn(say("איפה המשלוח שלי?"), d);
    expect(r.teamAsk).toBeUndefined();
    expect(r.handoff).not.toBeNull();
  });
  it("a person asked for, or an action: never a team question", async () => {
    const d = deps([respond({ ...partDraft, handoff: "person_requested: wants a person" })]);
    const r = await runV3Turn(say("ממה עשוי הבסיס? ואני רוצה לדבר עם נציג"), d);
    expect(r.teamAsk).toBeUndefined();
    expect(r.handoff).not.toBeNull();
  });
  it("switched off: the hand-over, as before", async () => {
    process.env.ENGINE_V3_TEAM_ASK = "off";
    const d = deps([respond(partDraft), respond(partDraft, "r2")]);
    const r = await runV3Turn(say("ממה עשוי הבסיס וכמה עולה משלוח לאילת?"), d);
    expect(r.teamAsk).toBeUndefined();
    expect(r.handoff).not.toBeNull();
  });
});

describe("★ Omer's dev retest 2026-12-15 (5f911a6e, 37ad7734): look-alikes as options; no product link beside its card", () => {
  beforeEach(() => { process.env.MESSAGING_CARDS = "on"; delete process.env.MESSAGING_CARDS_TENANTS; });
  afterEach(() => { delete process.env.MESSAGING_CARDS; });
  const MP4 = "/api/uploads/a8302484-de95-4e9d-bb74-a604dfdf6055.mp4";
  const LUNA = "ג'קט לונה חום כהה", DALI = "ג'קט בומבר דאלי חום כהה";
  const storyTurn = (replies: string[]) => {
    H.stores = [];
    const video = vi.fn(async () => ({ status: "ok", cached: true, described: null, transcript: null, match: { confidence: "medium", products: [{ productId: "2889", title: LUNA }, { productId: "2849", title: DALI }], reason: "" } }));
    const d = deps(replies.map((reply, i) => respond({ reply, claims: [] }, i ? `r${i + 1}` : undefined)), { knowledge: vi.fn(async () => ""), businessLanguage: async () => "he", images: vi.fn(async () => ({ parts: [], attached: [], failed: [] })) as any, visual: { video, confirmed: async () => [] } } as any);
    H.history = [{ id: "s1", direction: "INBOUND", body: "הי מה הקישור לגקטטט המהמם?❤️❤️", messageType: "text", mediaUrl: null, metadata: { igContext: { kind: "story_reply", mediaId: "17938897911147462", mediaType: "video", mediaUrl: MP4 } }, createdAt: new Date() }];
    return d;
  };
  const ctx = (d: any) => JSON.stringify((d.generate.mock.calls[0] as any[])[0].messages);
  it("★ the note: options named, never one singled out even for 'the link'; the link is on the card", async () => {
    const d = storyTurn(["נראה שזה אחד משני אלה: ג׳קט לונה חום כהה או ג׳קט בומבר דאלי חום כהה ❤️ הקישורים בכרטיסים."]);
    await runV3Turn({ ...IN, incomingMessage: "הי מה הקישור לגקטטט המהמם?❤️❤️" } as any, d);
    expect(ctx(d)).toContain("not even when the customer asks for");
    expect(ctx(d)).toContain("never write a product link in the text");
  });
  it("★ turn 5f911a6e's shape (both named): sent as it is, one call", async () => {
    const d = storyTurn([`הג׳קטים המהממים הם ג׳קט לונה חום כהה וג׳קט בומבר דאלי חום כהה ❤️`]);
    const r = await runV3Turn({ ...IN, incomingMessage: "הי מה הקישור לגקטטט המהמם?❤️❤️" } as any, d);
    expect(d.generate).toHaveBeenCalledTimes(1);
    expect(r.reply).toContain("לונה");
    expect(r.reply).toContain("דאלי");
  });
  it("★ turn 37ad7734's shape (one singled out): asked again, and the draft that names both goes", async () => {
    const d = storyTurn([`הנה הקישור לג׳קט בומבר דאלי חום כהה ❤️`, `נראה שזה אחד משני אלה: ג׳קט לונה חום כהה או ג׳קט בומבר דאלי חום כהה ❤️`]);
    const r = await runV3Turn({ ...IN, incomingMessage: "הי מה הקישור לגקטטט המהמם?❤️❤️" } as any, d);
    expect(d.generate).toHaveBeenCalledTimes(2);
    expect(JSON.stringify((d.generate.mock.calls[1] as any)[0].messages.at(-1))).toContain("look-alike products");
    expect(r.reply).toContain("לונה");
    expect(r.reply).toContain("דאלי");
    expect(r.handoff).toBeNull();
  });
});

describe("★ withoutCardLinks (2026-12-15): a product's link goes from the text when its card goes", () => {
  const ENC = "https://demo-store.example/product/%d7%9e%d7%a2%d7%99%d7%9c-%d7%93%d7%90%d7%9c%d7%99/";
  const card = { messageType: "woo_product_carousel", metadata: { commerce: { products: [{ productId: "2849", permalink: `${ENC}?utm_source=gotcha&utm_medium=instagram` }] } } };
  it("the carded product's link, any encoding or tracking, with its colon", async () => {
    const { withoutCardLinks } = await import("../services/reply-engine/v3/engine");
    const r = withoutCardLinks("הנה הקישור לג׳קט בומבר דאלי: https://demo-store.example/product/%D7%9E%D7%A2%D7%99%D7%9C-%D7%93%D7%90%D7%9C%D7%99/ ❤️", [card]);
    expect(r.dropped).toBe(1);
    expect(r.text).toBe("הנה הקישור לג׳קט בומבר דאלי ❤️");
    expect(withoutCardLinks("ראי כאן: https://demo-store.example/product/מעיל-דאלי", [card]).dropped).toBe(1);
  });
  it("another link stays; no product card, nothing changes", async () => {
    const { withoutCardLinks } = await import("../services/reply-engine/v3/engine");
    expect(withoutCardLinks("מדיניות: https://demo-store.example/returns", [card])).toEqual({ text: "מדיניות: https://demo-store.example/returns", dropped: 0 });
    expect(withoutCardLinks(`הנה: ${ENC}`, [{ messageType: "video", metadata: { link: ENC } }]).dropped).toBe(0);
  });
});

describe("★ late-match 2026-12-15: a late match asks for one follow-up; the follow-up sends the match once", () => {
  beforeEach(() => { process.env.MESSAGING_CARDS = "on"; delete process.env.MESSAGING_CARDS_TENANTS; });
  afterEach(() => { delete process.env.MESSAGING_CARDS; delete process.env.ENGINE_V3_LATE_MATCH; delete process.env.VISUAL_MATCH_WAIT_MS; delete process.env.VISUAL_MATCH_VIDEO_WAIT_MS; });
  const MP4 = "/api/uploads/a8302484-de95-4e9d-bb74-a604dfdf6055.mp4";
  const story = (video: any, replies: string[]) => {
    H.stores = [];
    const d = deps(replies.map((reply, i) => respond({ reply, claims: [] }, i ? `r${i + 1}` : undefined)), { knowledge: vi.fn(async () => ""), businessLanguage: async () => "he", images: vi.fn(async () => ({ parts: [], attached: [], failed: [] })) as any, visual: { video, confirmed: async () => [] } } as any);
    H.history = [{ id: "s1", direction: "INBOUND", body: "יש את זה?", messageType: "text", mediaUrl: null, metadata: { igContext: { kind: "story_reply", mediaId: "m77", mediaType: "video", mediaUrl: MP4 } }, createdAt: new Date() }];
    return d;
  };
  const late = () => vi.fn(() => new Promise(() => {}));
  const found = (titles: string[]) => vi.fn(async () => ({ status: "ok", cached: true, described: null, transcript: null, match: { confidence: "medium", products: titles.map((title, i) => ({ productId: `p${i}`, title })), reason: "" } }));
  it("★ late, answered, switch on for the tenant: result.lateMatch with the picture's message", async () => {
    process.env.ENGINE_V3_LATE_MATCH = "t1"; process.env.VISUAL_MATCH_WAIT_MS = "50"; process.env.VISUAL_MATCH_VIDEO_WAIT_MS = "50";
    const r = await runV3Turn({ ...IN, incomingMessage: "יש את זה?" } as any, story(late(), ["בסטורי רואים ג׳קט חום. איך קוראים לפריט?"]));
    expect((r.trace as any).visualMatch).toMatchObject({ late: true });
    expect(r.lateMatch).toEqual({ pictureMessageId: "s1", cacheKey: "ig:m77" });
  });
  it("switch off, or a match in time: no lateMatch", async () => {
    process.env.VISUAL_MATCH_WAIT_MS = "50"; process.env.VISUAL_MATCH_VIDEO_WAIT_MS = "50";
    expect((await runV3Turn({ ...IN, incomingMessage: "יש את זה?" } as any, story(late(), ["בסטורי רואים ג׳קט חום."]))).lateMatch).toBeUndefined();
    process.env.ENGINE_V3_LATE_MATCH = "on";
    expect((await runV3Turn({ ...IN, incomingMessage: "יש את זה?" } as any, story(found(["ג'קט לונה"]), ["אולי זה ג׳קט לונה."]))).lateMatch).toBeUndefined();
  });
  it("★ the follow-up: the match is there, the note asks for one short line, no new lateMatch", async () => {
    process.env.ENGINE_V3_LATE_MATCH = "on";
    const d = story(found(["ג'קט לונה חום כהה", "ג'קט בומבר דאלי חום כהה"]), ["מצאתי: נראה שזה ג׳קט לונה חום כהה או ג׳קט בומבר דאלי חום כהה."]);
    const r = await runV3Turn({ ...IN, incomingMessage: "יש את זה?", lateFollowUp: { pictureMessageId: "s1", sentBodies: ["בסטורי רואים ג׳קט חום."] } } as any, d);
    expect(JSON.stringify((d.generate.mock.calls[0] as any)[0].messages)).toContain("The store's photo check has now finished");
    expect(r.reply).toContain("לונה");
    expect(r.lateMatch).toBeUndefined();
  });
  it("★ P0 0b9623da: a new picture still being matched is the focus: no product card from earlier goes with the checking reply", async () => {
    process.env.ENGINE_V3_LATE_MATCH = "on"; process.env.VISUAL_MATCH_WAIT_MS = "50"; process.env.VISUAL_MATCH_VIDEO_WAIT_MS = "50";
    const d = story(late(), ["x"]);
    d.generate = vi.fn(async () => respond({ reply: "רואים חולצת פסים בהירה. אנחנו בודקים אותה עכשיו.", claims: [], products: ["2849"] } as any)) as any;
    const send = vi.fn(async () => ({ ok: true }));
    d.productTurn = vi.fn(async () => ({ staged: [], sendShopifyProducts: send })) as any;
    const r = await runV3Turn({ ...IN, incomingMessage: "מה הקישור לחולצה?" } as any, d);
    expect(r.structuredMessages ?? []).toHaveLength(0);
    expect(send).not.toHaveBeenCalled();
    expect((r.trace as any).cardIds?.why).toBe("picture_pending");
    expect(r.lateMatch).toEqual({ pictureMessageId: "s1", cacheKey: "ig:m77" });
  });
  it("★ P0 cf72710c: a turn later, the story is found among her last messages even when the reply and its card came between", async () => {
    process.env.VISUAL_MATCH_WAIT_MS = "50"; process.env.VISUAL_MATCH_VIDEO_WAIT_MS = "50";
    const d = story(found(["חולצת ואלרי פסים בז'/אפור", "חולצת ואלרי פסים חאקי/שמנת"]), ["זו נראית כמו חולצת ואלרי פסים בז'/אפור או חולצת ואלרי פסים חאקי/שמנת."]);
    H.history = [
      { ...H.history[0], createdAt: new Date(Date.now() - 60_000) },
      { id: "o1", direction: "OUTBOUND", body: "רואים חולצת פסים. אנחנו בודקים אותה עכשיו.", messageType: "text", metadata: { source: "ai_bot" }, createdAt: new Date(Date.now() - 50_000) },
      { id: "o2", direction: "OUTBOUND", body: "ג'קט - 230 ILS", messageType: "woo_product", metadata: { source: "ai_bot" }, createdAt: new Date(Date.now() - 50_000) },
      { id: "i2", direction: "INBOUND", body: "[Shared post]", messageType: "text", metadata: null, createdAt: new Date(Date.now() - 5_000) },
      { id: "i3", direction: "INBOUND", body: "מה הקישור לחולצה?", messageType: "text", metadata: null, createdAt: new Date() },
    ];
    const r = await runV3Turn({ ...IN, incomingMessage: "מה הקישור לחולצה?" } as any, d);
    expect((r.trace as any).visualMatch).toMatchObject({ confidence: "medium" });
  });
  it("★ Omer's checking line: a description or anything else becomes \"שנייה, כבר מוצאים לכם את זה\"", async () => {
    process.env.ENGINE_V3_LATE_MATCH = "on"; process.env.VISUAL_MATCH_WAIT_MS = "50"; process.env.VISUAL_MATCH_VIDEO_WAIT_MS = "50";
    const r = await runV3Turn({ ...IN, incomingMessage: "יש את זה?" } as any, story(late(), ["בתמונה רואים חולצת פסים בהירה. אנחנו בודקים אותה עכשיו."]));
    expect(r.reply).toBe("שנייה, כבר מוצאים לכם את זה");
    expect((r.trace as any).checkingLineFixed).toBe(true);
    expect(r.lateMatch).toEqual({ pictureMessageId: "s1", cacheKey: "ig:m77" });
  });
  it("★ P0 16:14 b1b5ebbb: the follow-up names a product an earlier reply named: sent, not \"said again\", never a hand-over", async () => {
    process.env.ENGINE_V3_LATE_MATCH = "on";
    const d = story(found(["חולצת ואלרי פסים בז'/אפור", "חולצת ואלרי פסים חאקי/שמנת"]), ["החולצה נראית כמו אחת משתיים: חולצת ואלרי פסים בז'/אפור או חולצת ואלרי פסים חאקי/שמנת."]);
    H.history = [...H.history, { id: "o0", direction: "OUTBOUND", body: "החולצה נראית כמו אחת משתיים: חולצת ואלרי פסים בז'/אפור או חולצת ואלרי פסים חאקי/שמנת.", messageType: "text", metadata: { source: "ai_bot" }, createdAt: new Date(Date.now() - 600_000) }];
    const r = await runV3Turn({ ...IN, incomingMessage: "יש את זה?", lateFollowUp: { pictureMessageId: "s1", sentBodies: ["שנייה, כבר מוצאים לכם את החולצה הזאת"] } } as any, d);
    expect(r.handoff).toBeNull();
    expect(r.reply).toContain("חולצת ואלרי פסים בז'/אפור");
  });
  it("★ the follow-up is never silent: a draft that hands over becomes the products by name (a match) or the fixed ask (none)", async () => {
    process.env.ENGINE_V3_LATE_MATCH = "on"; process.env.VISUAL_MATCH_WAIT_MS = "50"; process.env.VISUAL_MATCH_VIDEO_WAIT_MS = "50";
    const give = (video: any) => { const d = story(video, ["x"]); d.generate = vi.fn(async () => respond({ reply: "", claims: [], handoff: { reason: "missing_fact", question: "איזו חולצה?" } } as any)) as any; return d; };
    const m = await runV3Turn({ ...IN, incomingMessage: "יש את זה?", lateFollowUp: { pictureMessageId: "s1", sentBodies: ["שנייה, כבר מוצאים לכם את זה"] } } as any, give(found(["ג'קט לונה חום כהה", "ג'קט בומבר דאלי חום כהה"])));
    expect(m.handoff).toBeNull();
    expect(m.reply).toBe("• ג'קט לונה חום כהה\n• ג'קט בומבר דאלי חום כהה");
    expect((m.trace as any).lateKeptFromHandoff).toMatchObject({ with: "names" });
    const n = await runV3Turn({ ...IN, incomingMessage: "יש את זה?", lateFollowUp: { pictureMessageId: "s1", sentBodies: ["שנייה, כבר מוצאים לכם את זה"] } } as any, give(late()));
    expect(n.handoff).toBeNull();
    expect(n.reply).toBe("לא הצלחנו לזהות בוודאות מהתמונה. אפשר לשלוח לנו את שם הפריט או קישור אליו?");
  });
  it("★ voice (Supervisor 12-15): look-alikes open with no yes, a past singular you becomes plural, and our voice stays \"we\"", async () => {
    process.env.ENGINE_V3_LATE_MATCH = "on";
    const d = story(found(["ג'קט לונה חום כהה", "ג'קט בומבר דאלי חום כהה"]), ["כן, בתמונה זה נראה כמו ג'קט לונה חום כהה או ג'קט בומבר דאלי חום כהה. איזה מהם התכוונת?"]);
    const r = await runV3Turn({ ...IN, incomingMessage: "יש את זה?", lateFollowUp: { pictureMessageId: "s1", sentBodies: ["בסטורי רואים ג׳קט חום. אנחנו בודקים את זה עכשיו."] } } as any, d);
    expect(String(r.reply).startsWith("בתמונה זה נראה כמו")).toBe(true);
    expect(r.reply).toContain("איזה מהם התכוונתם?");
    expect((r.trace as any).voiceFixed).toBe(true);
    expect(JSON.stringify((d.generate.mock.calls[0] as any)[0].messages)).toContain("Do not open with a yes");
  });
  it("★ voice: the none follow-up after a \"we\" reply says \"לא הצלחנו\"; after an \"I\" reply it keeps \"לא הצלחתי\"", async () => {
    process.env.ENGINE_V3_LATE_MATCH = "on"; process.env.VISUAL_MATCH_WAIT_MS = "50"; process.env.VISUAL_MATCH_VIDEO_WAIT_MS = "50";
    const line = "לא הצלחתי לזהות בוודאות מהתמונה. אפשר לשלוח את שם הפריט או קישור אליו?";
    const we = await runV3Turn({ ...IN, incomingMessage: "יש את זה?", lateFollowUp: { pictureMessageId: "s1", sentBodies: ["בתמונה רואים מכונית אדומה. אנחנו בודקים את התמונה עכשיו."] } } as any, story(late(), [line]));
    expect(we.reply).toContain("לא הצלחנו לזהות");
    const i = await runV3Turn({ ...IN, incomingMessage: "יש את זה?", lateFollowUp: { pictureMessageId: "s1", sentBodies: ["בתמונה רואים מכונית אדומה. אני בודקת את זה עכשיו."] } } as any, story(late(), [line]));
    expect(i.reply).toContain("לא הצלחתי לזהות");
  });
  it("★ the follow-up, no result yet or a none: ONE line that asks for the name or a link (the check is closed), no product, no link", async () => {
    process.env.ENGINE_V3_LATE_MATCH = "on"; process.env.VISUAL_MATCH_WAIT_MS = "50"; process.env.VISUAL_MATCH_VIDEO_WAIT_MS = "50";
    const none = vi.fn(async () => ({ status: "ok", cached: true, described: null, transcript: null, match: { confidence: "none", products: [], reason: "None of the candidates is the same jacket." } }));
    for (const video of [late(), none]) {
      const d = story(video, ["לא הצלחתי לזהות בוודאות את הפריט מהתמונה. איך קוראים לו, או שיש לך קישור אליו?"]);
      const r = await runV3Turn({ ...IN, incomingMessage: "יש את זה?", lateFollowUp: { pictureMessageId: "s1", sentBodies: ["בסטורי רואים ג׳קט חום, אני בודקת את זה עכשיו."] } } as any, d);
      const ctx = JSON.stringify((d.generate.mock.calls[0] as any)[0].messages);
      expect(ctx).toContain("finished without a sure match");
      expect(ctx).not.toContain("The store's photo check has now finished");
      expect(r.reply).toContain("קישור");
      expect(r.handoff).toBeNull();
      expect(r.lateMatch).toBeUndefined();
    }
  });
  it("the follow-up, a product already named since: LateMatchNothing, no model call", async () => {
    process.env.ENGINE_V3_LATE_MATCH = "on";
    const { LateMatchNothing } = await import("../services/reply-engine/v3/engine");
    const d2 = story(found(["ג'קט לונה חום כהה"]), ["x"]);
    await expect(runV3Turn({ ...IN, incomingMessage: "יש את זה?", lateFollowUp: { pictureMessageId: "s1", sentBodies: ["זה ג'קט לונה חום כהה"] } } as any, d2)).rejects.toBeInstanceOf(LateMatchNothing);
    expect(d2.generate).not.toHaveBeenCalled();
  });
  it("★ switch on and the match still running: the first reply says it is checking now, never asks for the name; its promise is not re-asked", async () => {
    process.env.ENGINE_V3_LATE_MATCH = "t1"; process.env.VISUAL_MATCH_WAIT_MS = "50"; process.env.VISUAL_MATCH_VIDEO_WAIT_MS = "50";
    const d = story(late(), ["שנייה, כבר מוצאים לכם את הג׳קט הזה"]);
    const r = await runV3Turn({ ...IN, incomingMessage: "יש את זה?" } as any, d);
    const ctx = JSON.stringify((d.generate.mock.calls[0] as any)[0].messages);
    expect(ctx).toContain("the store's photo check is still running");
    expect(ctx).toContain("do not ask for the item's name or a link");
    expect(ctx).toContain("שנייה, כבר מוצאים לכם את {item}");
    expect(ctx).not.toContain("ask the customer for the product's name or a link");
    expect(d.generate).toHaveBeenCalledTimes(1);
    expect(r.handoff).toBeNull();
    expect(r.reply).toBe("שנייה, כבר מוצאים לכם את הג׳קט הזה");
    expect((r.trace as any).checkingLineFixed).toBeUndefined();
    expect(r.lateMatch).toEqual({ pictureMessageId: "s1", cacheKey: "ig:m77" });
  });
  it("switch off: exactly today's late note (asks for the name or a link), and no lateMatch", async () => {
    process.env.VISUAL_MATCH_WAIT_MS = "50"; process.env.VISUAL_MATCH_VIDEO_WAIT_MS = "50";
    const d = story(late(), ["בסטורי רואים ג׳קט חום. איך קוראים לפריט, או שיש לך קישור?"]);
    const r = await runV3Turn({ ...IN, incomingMessage: "יש את זה?" } as any, d);
    const ctx = JSON.stringify((d.generate.mock.calls[0] as any)[0].messages);
    expect(ctx).toContain("the store's photo check did not finish in time");
    expect(ctx).not.toContain("still running");
    expect(r.lateMatch).toBeUndefined();
  });
});
describe("voice fixes (Supervisor 12-15)", () => {
  it("withoutYesOpening, pluralPastYou, ourVoicePlural, speaksAsI", async () => {
    const e = await import("../services/reply-engine/v3/engine");
    expect(e.withoutYesOpening("כן, זה נראה כמו X או Y.")).toBe("זה נראה כמו X או Y.");
    expect(e.withoutYesOpening("כן זה נראה כמו X.")).toBe("זה נראה כמו X.");
    expect(e.withoutYesOpening("כנראה שזה X.")).toBe("כנראה שזה X.");
    expect(e.withoutYesOpening("Yes, it looks like X.")).toBe("it looks like X.");
    expect(e.pluralPastYou("איזה מהם התכוונת? ומה חיפשת?")).toBe("איזה מהם התכוונתם? ומה חיפשתם?");
    expect(e.pluralPastYou("התכוונתי לזה")).toBe("התכוונתי לזה");
    expect(e.pluralYouInQuestion("הקישור בכרטיס. איזו מהן נראית לך?")).toBe("הקישור בכרטיס. איזו מהן נראית לכם?");
    expect(e.pluralYouInQuestion("שלחתי לך את הקישור. מה דעתך?")).toBe("שלחתי לך את הקישור. מה דעתך?");
    expect(e.pluralYouInQuestion("זה מתאים לך? ומה שלך?")).toBe("זה מתאים לכם? ומה שלך?");
    expect(e.ourVoicePlural("לא הצלחתי לזהות, ובדקתי שוב.")).toBe("לא הצלחנו לזהות, ובדקנו שוב.");
    expect(e.speaksAsI(["אני בודקת את זה עכשיו."])).toBe(true);
    expect(e.speaksAsI(["אנחנו בודקים את זה עכשיו."])).toBe(false);
    expect(e.speaksAsI(["בתמונה רואים ז׳קט."])).toBe(false);
  });
});
describe("★ P0 12-15: a blank wait var is the default, not 0 ms", () => {
  it("VISUAL_MATCH_WAIT_MS= and VISUAL_MATCH_VIDEO_WAIT_MS= (blank) keep 15 s and 22 s; a number still wins", async () => {
    const v = await import("../services/reply-engine/v3/visual-note");
    expect(v.visualMatchWaitMs({ VISUAL_MATCH_WAIT_MS: "" } as any)).toBe(15000);
    expect(v.visualMatchWaitMs({ VISUAL_MATCH_WAIT_MS: "  " } as any)).toBe(15000);
    expect(v.visualVideoWaitMs({ VISUAL_MATCH_WAIT_MS: "", VISUAL_MATCH_VIDEO_WAIT_MS: "" } as any)).toBe(22000);
    expect(v.visualMatchWaitMs({ VISUAL_MATCH_WAIT_MS: "1500" } as any)).toBe(1500);
    expect(v.visualMatchWaitMs({ VISUAL_MATCH_WAIT_MS: "0" } as any)).toBe(0);
    expect(v.visualMatchWaitMs({ VISUAL_MATCH_WAIT_MS: "abc" } as any)).toBe(15000);
  });
});

describe("★ a variant option beats a material word in the title (2026-12-15, dev demo2 cab59a)", () => {
  const ME = JSON.stringify({ id: 1425, name: "צמיד פנדורה ME קישורים כסף סטרלינג", variants: [{ title: "17 ס\"מ / זהב", inStock: true }, { title: "17 ס\"מ / זהב ורוד", inStock: true }, { title: "17 ס\"מ / כסף", inStock: true }] });
  const VARS = JSON.stringify({ product_variations: [{ option: "17 ס\"מ / זהב", stock_status: "instock" }] });
  it("deniedOptions: the denied option is in the product's options", async () => {
    const e = await import("../services/reply-engine/v3/engine");
    expect(e.deniedOptions("צמיד ה-ME קישורים מופיע בכסף סטרלינג, ולא מופיע בזהב.", [ME])).toEqual(["זהב"]);
    expect(e.deniedOptions("הוא לא מגיע בזהב ורוד", [ME])).toEqual(["זהב ורוד"]);
    expect(e.deniedOptions("לא מופיע בזהב", [VARS])).toEqual(["זהב"]);
    expect(e.deniedOptions("It is not available in gold", [JSON.stringify({ attributes: [{ name: "Color", options: ["Silver", "gold"] }] })])).toEqual(["gold"]);
    // Not an option of what was read: left alone.
    expect(e.deniedOptions("לא מופיע בשחור", [ME])).toEqual([]);
    expect(e.deniedOptions("יש אותו גם בזהב במידה 17", [ME])).toEqual([]);
  });
  it("a draft that denies an option the read has is asked again; the corrected draft goes", async () => {
    const d = deps([respond({ reply: "צמיד ה-ME קישורים מופיע בכסף סטרלינג, ולא מופיע בזהב.", claims: [] }), respond({ reply: "כן, צמיד ה-ME קישורים קיים גם בזהב במידה 17.", claims: [] }, "r2")],
      { adapter: vi.fn(async () => ({ ok: true, result: [JSON.parse(ME)] })) } as any);
    const r = await runV3Turn({ ...IN, incomingMessage: "יש את צמיד ME קישורים גם בזהב? במידה 17" }, d);
    expect(r.reply).toBe("כן, צמיד ה-ME קישורים קיים גם בזהב במידה 17.");
  });
});

describe("★ web chat cards are the products the text names by their own words (Supervisor 2026-12-15, demo2)", () => {
  const T = ["צמיד פנדורה ME קישורים כסף סטרלינג", "צמיד טניס כסף סטרלינג נוצץ", "תליון כסף סטרלינג עיגול עם לב", "תליון ציפוי זהב 14K דבורה עם זרקונים",
    "תליון כסף סטרלינג חמסה", "צמיד ציפוי זהב 14K שרשרת עם פלטה לחריטה", "צארמ כסף סטרלינג אות B", "צארמ כסף סטרלינג אות A", "צארמ כסף סטרלינג אות M", "צארמ כסף סטרלינג אות S",
    "צמיד מומנטס כסף סטרלינג סוגר לב עץ משפחה", "צמיד מומנטס כסף סטרלינג סוגר הילה נוצץ", "צמיד שרשרת כסף סטרלינג פפיון ורוד", "דיסני, צארמ כסף סטרלינג סטיץ' עם ורד",
    "תליון כסף סטרלינג מדליון מנעול", "תליון כסף סטרלינג לב לחריטה", "שרשרת כסף סטרלינג תליון הילה עגולה נוצצת", "שרשרת כסף סטרלינג חמישה לבבות נוצצים", "צארמ כסף סטרלינג לב נוצץ", "צארמ כסף סטרלינג לב ורוד"];
  const names = async (text: string) => { const e = await import("../services/reply-engine/v3/engine"); return T.filter((t) => e.namesByOwnWords(text, t, T)); };
  it("the real turns: only what the text names", async () => {
    expect(await names("יש צמיד טניס מכסף סטרלינג, ואפשר לשלב איתו תליון לב עם זרקונים או חמסה. איזה תליון יותר מתאים לך?")).toEqual(["צמיד טניס כסף סטרלינג נוצץ", "תליון כסף סטרלינג חמסה"]);
    expect(await names("לחברה ליום הולדת, צ'ארם הוא מתנה קטנה ומדויקת: סטיץ' עם ורד, לב מכסף או צ'ארם Family. יש לה כבר צמיד פנדורה?")).toEqual(["דיסני, צארמ כסף סטרלינג סטיץ' עם ורד"]);
    expect(await names("משלוח עד הבית מגיע תוך עד 2 ימי עסקים. אם זו שרשרת עם חריטה, המשלוח יכול לקחת עד 5 ימי עסקים. רוצה שאציג לך שרשראות שמתאימות כמתנת יום הולדת?")).toEqual([]);
    expect(await names("ליום הולדת אפשר לבחור שרשרת עם תליון לב או אות ✨ תרצי שאציג לך כמה אפשרויות?")).toEqual([]);
    expect(await names("לא. לפני מקלחת או כניסה לים כדאי להוריד את הצמיד.")).toEqual([]);
    expect(await names("יש כמה אפשרויות מכסף סטרלינג: צמיד מומנטס עם סוגר לב ועץ משפחה, צמיד עם פפיון ורוד, או צמיד טניס משובץ.")).toEqual(["צמיד טניס כסף סטרלינג נוצץ", "צמיד מומנטס כסף סטרלינג סוגר לב עץ משפחה", "צמיד שרשרת כסף סטרלינג פפיון ורוד"]);
    expect(await names("כן, צמיד ME קישורים קיים גם בזהב ובמידה 17 ס״מ.")).toEqual(["צמיד פנדורה ME קישורים כסף סטרלינג"]);
    expect(await names("גם תליון מדליון מנעול או תליון לב לחריטה עולים 299 ש״ח כל אחד.")).toEqual(["תליון כסף סטרלינג מדליון מנעול", "תליון כסף סטרלינג לב לחריטה"]);
  });
  it("an offer turn carries no card: the engine drops the product the text does not name", async () => {
    const d = deps([respond({ reply: "משלוח עד הבית מגיע תוך עד 2 ימי עסקים, אבל אין התחייבות שיגיע עד שישי. רוצה שאציג לך שרשראות?", claims: [] })]);
    const sendShopifyProducts = vi.fn(async () => ({ ok: true }));
    (d as any).productTurn = vi.fn(async () => ({ sendShopifyProducts }));
    (d as any).catalogue = vi.fn(() => T.map((title, n) => ({ ref: String(100 + n), title, url: null, handle: null })));
    const r = await runV3Turn({ ...IN, incomingMessage: "אם אני מזמינה עכשיו שרשרת, זה יגיע עד שישי?" }, d);
    expect(sendShopifyProducts).not.toHaveBeenCalled();
    expect(r.reply).toContain("שאציג");
  });
});

describe("★ a named product's colour or size: never \"not stated\" while its options are read (2026-12-15, demo2 18:50)", () => {
  const LINE = 'woocommerce.list_products ok PRODUCT_1: "צמיד פנדורה ME קישורים כסף סטרלינג" | ILS 399 | in stock | within budget | store text: «מידה: 16 ס"מ, 17 ס"מ, 18 ס"מ, 19 ס"מ, 20 ס"מ, 21 ס"מ · צבע: זהב, זהב ורוד, כסף · צמיד מכסף סטרלינג בקישורים רחבים.»';
  it("the option lists come from the search's store text and from a product JSON", async () => {
    const e = await import("../services/reply-engine/v3/engine");
    const l = e.productOptionLists([LINE]);
    expect(l).toEqual([{ title: "צמיד פנדורה ME קישורים כסף סטרלינג", options: [{ name: "מידה", values: ["16 ס\"מ", "17 ס\"מ", "18 ס\"מ", "19 ס\"מ", "20 ס\"מ", "21 ס\"מ"] }, { name: "צבע", values: ["זהב", "זהב ורוד", "כסף"] }] }]);
    const j = e.productOptionLists([JSON.stringify({ id: 1425, name: "X bracelet", attributes: [{ name: "Color", options: ["Gold", "Silver"] }] })]);
    expect(j[0].options[0]).toEqual({ name: "Color", values: ["Gold", "Silver"] });
    expect(e.deniedOptions("הוא לא מופיע בזהב", [LINE])).toEqual(["זהב"]);
    const hit = e.askedOptionsOf("יש את צמיד ME קישורים גם בזהב? במידה 17", l, []);
    expect(hit?.asked).toEqual(["17 ס\"מ", "זהב"]);
    expect(e.optionsLine(l[0], "he")).toBe("צמיד פנדורה ME קישורים כסף סטרלינג קיים באפשרויות האלה: מידה: 16 ס\"מ, 17 ס\"מ, 18 ס\"מ, 19 ס\"מ, 20 ס\"מ, 21 ס\"מ; צבע: זהב, זהב ורוד, כסף.");
  });
  const turn = (drafts: string[]) => {
    const d = deps(drafts.map((reply, n) => respond({ reply, claims: [] }, `r${n + 1}`)), { adapter: vi.fn(async () => ({ ok: true, result: [{ id: 1425, name: "צמיד פנדורה ME קישורים כסף סטרלינג", attributes: [{ name: "מידה", options: ["16 ס\"מ", "17 ס\"מ"] }, { name: "צבע", options: ["זהב", "זהב ורוד", "כסף"] }] }] })) } as any);
    return runV3Turn({ ...IN, incomingMessage: "יש את צמיד ME קישורים גם בזהב? במידה 17" }, d);
  };
  it("a \"not stated\" draft is asked again with the list; the answer from it goes", async () => {
    const r = await turn(["לא מצוין אם צמיד ה-ME קישורים קיים בזהב.", "כן, צמיד ה-ME קישורים קיים גם בזהב ובמידה 17."]);
    expect(r.handoff).toBeNull();
    expect(r.reply).toBe("כן, צמיד ה-ME קישורים קיים גם בזהב ובמידה 17.");
  });
  it("still \"not stated\" after the re-ask: the options from the read, never a hand-over", async () => {
    const r = await turn(["לא מצוין אם צמיד ה-ME קישורים קיים בזהב.", "לא מצוין אם הוא קיים בזהב."]);
    expect(r.handoff, JSON.stringify({ h: r.handoff, w: (r.trace as any).handoffWhy, o: (r.trace as any).optionsFromRead, c: (r.trace as any).claims })).toBeNull();
    expect(r.reply).toBe("צמיד פנדורה ME קישורים כסף סטרלינג קיים באפשרויות האלה: מידה: 16 ס\"מ, 17 ס\"מ; צבע: זהב, זהב ורוד, כסף.");
    expect((r.trace as any).optionsFromRead).toMatchObject({ asked: ["17 ס\"מ", "זהב"] });
  });
});

describe("\"we don't have it\" only on a search that ran (AMITTA prod 12-14 09:42)", () => {
  const REAL = "לצילום הייתי בוחרת ב״צ׳ארם מצלמה חריטה״, לחתולים ״צ׳ארם I Love My Cat״ או למוזיקה ״צ׳ארם מוזיקה״. לא מצאתי בחיפוש צ׳ארם שמתאים במיוחד למזל שור, לים או לחורף.";
  const ASK = "אני אוהבת צילום, חתולים, מוזיקה, ים, חורף ומזל שור. איזה צ׳ארמים יש לכם?";
  const records = (states: string[]) => vi.fn(async (_env: any, calls: any[]) => calls.map((c, i) => ({ callId: c.id, tool: c.function.name, args: {}, decision: "allow", content: states[i] === "unknown" ? "{\"ok\":false,\"reason\":\"rate_limited\"}" : "PRODUCT_1: \"צ׳ארם מוזיקה\"", ms: 5, outcome: states[i] === "unknown" ? "error" : "ok", searchState: states[i] })));
  const searches = (n: number) => ({ content: "", toolCalls: Array.from({ length: n }, (_, i) => ({ id: `s${i}`, type: "function", function: { name: "woocommerce.list_products", arguments: JSON.stringify({ query: ["Taurus", "ocean", "winter"][i] ?? "cat" }) } })), usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110, cached_tokens: 0 } });

  it("★ a throttled search: the claim is asked again, and the answer without it goes", async () => {
    const d = deps([searches(3), respond({ reply: REAL }), respond({ reply: "לצילום הייתי בוחרת ב״צ׳ארם מצלמה חריטה״, לחתולים ״צ׳ארם I Love My Cat״ או למוזיקה ״צ׳ארם מוזיקה״." }, "r2")], { runTools: records(["unknown", "miss", "empty"]) });
    const r = await runV3Turn(say(ASK), d);
    expect(r.trace.reasked).toBe(true);
    expect(JSON.stringify(r.trace)).toMatch(/says the store does not have/);
    expect(r.reply).not.toMatch(/לא מצאתי/);
    expect(r.trace.handoffWhy).toBeNull();
  });
  it("★ asked again and said again: that sentence goes, the rest is sent", async () => {
    const d = deps([searches(3), respond({ reply: REAL }), respond({ reply: REAL }, "r2"), respond({ reply: REAL }, "r3")], { runTools: records(["unknown", "miss", "empty"]) });
    const r = await runV3Turn(say(ASK), d);
    expect(r.reply).toContain("צ׳ארם מוזיקה");
    expect(r.reply).not.toMatch(/לא מצאתי/);
    expect(r.trace.handoffWhy).toBeNull();
  });
  it("★ dev web chat 12-16: no search of the model's, the prefetch found nothing; \"לא מופיעה בין המוצרים\" is asked again", async () => {
    const SNORKEL = "מעילי חורף הם הכי קרובים שיש לנו ל-winter coat. מסכת שנורקל לא מופיעה בין המוצרים בחנות.";
    const adapter = vi.fn(async (o: any) => (/list_products/.test(o.toolFunctionName) ? { ok: true, result: [] } : { ok: true, result: [] }));
    const d = deps([respond({ reply: SNORKEL }), respond({ reply: "מעילי חורף הם הכי קרובים שיש לנו ל-winter coat." }, "r2")], { adapter });
    const r = await runV3Turn(say("ומה עם winter coat או snorkel mask?"), d);
    expect(JSON.stringify(r.trace)).toMatch(/says the store does not have/);
    expect(r.reply ?? "").not.toMatch(/לא מופיעה/);
  });
  it("★ a search about each item ran and found results, none of the kind: the claim may stand", async () => {
    const named = vi.fn(async (_env: any, calls: any[]) => calls.map((c, i) => ({ callId: c.id, tool: c.function.name, args: { query: ["צ׳ארם מצלמה", "מזל שור ים חורף"][i] }, decision: "allow", content: "PRODUCT_1: \"צ׳ארם מוזיקה\"", ms: 5, outcome: "ok", searchState: "miss" })));
    const d = deps([searches(2), respond({ reply: REAL })], { runTools: named });
    const r = await runV3Turn(say(ASK), d);
    expect(r.reply).toMatch(/לא מצאתי/);
    expect(r.trace.reasked).toBe(false);
  });
});


describe("★ what goes with it on v3 (Supervisor 12-14: the complementary tool on every channel, behind the tenant's toggle)", () => {
  // The model asks the complementary tool; the runner is the engine's own runAdapterTool, as the live one calls it.
  const results: any[] = [];
  const realRunner = () => vi.fn(async (env: any, calls: any[]) => Promise.all(calls.map(async (c) => {
    const out = await env.ctx.runAdapterTool({ toolFunctionName: c.function.name, args: JSON.parse(c.function.arguments) });
    results.push(out);
    return { callId: c.id, tool: c.function.name, args: JSON.parse(c.function.arguments), decision: "allow", content: JSON.stringify(out), ms: 1 };
  })));
  const PAIR = { id: 1702, name: "מכנסי אלבירה חומים", price: "199", stock_status: "instock", recommendation_source: "bought_together", bought_together_share: 100 };
  const complementary = (o: { on?: boolean; result?: any[]; shown?: string[] } = {}) => ({
    on: vi.fn(async () => o.on ?? true),
    run: vi.fn(async () => ({ ok: true as const, result: o.result ?? [PAIR], anchorName: "חולצת דיילי אפורה", sources: { linked: 0, otherKinds: 0, boughtTogether: 1, picked: null } })),
    claim: vi.fn(async () => true),
    release: vi.fn(async () => undefined),
    shown: vi.fn(async () => o.shown ?? ["1059"]),
  });
  let surfaceSpy: any;
  beforeEach(() => {
    results.length = 0;
    surfaceSpy = vi.spyOn(surfaceModule, "buildSurface").mockImplementation(async () => ({ tools: [], names: [], dropped: { policy: [], cap: [] } }) as any);
    H.conv = { channel: "INSTAGRAM" };
    H.state = { ...H.state, offeredItems: [{ ref: "1059", title: "חולצת דיילי אפורה" }] };
  });
  afterEach(() => surfaceSpy.mockRestore());
  const ask = "מה הולך טוב עם החולצה הזאת?";

  it("toggle on, a Woo store: offered (on Instagram too), and the call gets the bought-together partner; the anchor is excluded", async () => {
    const c = complementary();
    const d = deps([toolCall("woocommerce.complementary_products", { product_id: "1059" }), respond({ reply: "לחולצה הזאת לקוחות לקחו גם את מכנסי אלבירה החומים." })], { complementary: c, runTools: realRunner() });
    await runV3Turn(say(ask), d);
    expect(surfaceSpy.mock.calls[0][0]).toMatchObject({ wooComplementary: true });
    expect(c.on).toHaveBeenCalledWith("t1", "c1");
    expect(c.run).toHaveBeenCalledTimes(1);
    const [, anchor, , opts] = (c.run.mock.calls[0] as any);
    expect(anchor).toBe("1059");
    expect(opts.exclude).not.toContain("1059");
    expect(results[0]).toEqual({ ok: true, result: [PAIR] });
    expect(c.release).not.toHaveBeenCalled();
  });

  it("toggle off: not offered, and a call anyway runs nothing", async () => {
    const c = complementary({ on: false });
    const d = deps([toolCall("woocommerce.complementary_products", { product_id: "1059" }), respond({ reply: "בשמחה." })], { complementary: c, runTools: realRunner() });
    await runV3Turn(say(ask), d);
    expect(surfaceSpy.mock.calls[0][0]).toMatchObject({ wooComplementary: false });
    expect(results[0]).toMatchObject({ ok: false, reason: expect.stringContaining("off") });
    expect(c.run).not.toHaveBeenCalled();
  });

  it("a Shopify store: unchanged (the Woo tool is never offered; Shopify's own tool comes from its adapter)", async () => {
    H.stores = [{ integration: { slug: "shopify" } }];
    const c = complementary();
    const d = deps([respond({ reply: "בשמחה." })], { complementary: c });
    await runV3Turn(say(ask), d);
    expect(c.on).not.toHaveBeenCalled();
    expect(surfaceSpy.mock.calls[0][0]).toMatchObject({ wooComplementary: false });
  });

  it("a product never shown in this chat: refused, nothing read, nothing claimed", async () => {
    // 1059 is in play; the model names 5555, which this chat never showed (cards, offered items, this turn's data).
    const c = complementary({ shown: ["1059"] });
    const d = deps([toolCall("woocommerce.complementary_products", { product_id: "5555" }), respond({ reply: "בשמחה." })], { complementary: c, runTools: realRunner() });
    await runV3Turn(say(ask), d);
    expect(results[0]).toMatchObject({ ok: false, reason: expect.stringContaining("never shown") });
    expect(c.claim).not.toHaveBeenCalled();
    expect(c.run).not.toHaveBeenCalled();
  });

  it("★ grounding: nothing goes with it: the result says so in words, the claim is released, and the rule is in the prompt", async () => {
    const c = complementary({ result: [] });
    const d = deps([toolCall("woocommerce.complementary_products", { product_id: "1059" }), respond({ reply: "כרגע אין לי מוצר מהחנות להמליץ איתה." })], { complementary: c, runTools: realRunner() });
    await runV3Turn(say(ask), d);
    expect(results[0].ok).toBe(true);
    expect(results[0].result.products).toEqual([]);
    expect(results[0].result.note).toMatch(/general knowledge/);
    expect(c.release).toHaveBeenCalledWith("c1", "1059");
    expect(V3_RULES).toMatch(/never suggest items or kinds of items from your general knowledge/);
    const sys = JSON.stringify((d.generate.mock.calls[0] as any)[0].messages);
    expect(sys).toMatch(/What goes with a product/);
  });
});

import { complementaryOnFor, WOO_COMPLEMENTARY_TOOL } from "../services/woo-chat-turn.service";
describe("★ complementaryOnFor: one setting for all channels", () => {
  const widget = (on: boolean) => ({ credentials: { commerce: { productMessagingEnabled: true, suggestComplementary: on } } });
  const db = (channel: string, widgets: any[]) => ({
    conversation: { findFirst: async () => ({ channel, channelAccountId: channel === "WEBCHAT" ? "w1" : "ig1" }) },
    channelAccount: { findMany: vi.fn(async () => widgets) },
  });
  it("Instagram reads the tenant's web chat widgets; a web chat reads its own", async () => {
    const ig = db("INSTAGRAM", [widget(false), widget(true)]);
    // connectedWooStore is live: without a store it is off, which is what an unconnected tenant must get.
    expect(await complementaryOnFor("t1", "c1", ig)).toBe(false);
    expect((ig.channelAccount.findMany.mock.calls[0] as any)[0].where).toMatchObject({ tenantId: "t1", channel: "WEBCHAT", isActive: true });
    const wc = db("WEBCHAT", [widget(true)]);
    await complementaryOnFor("t1", "c1", wc);
    expect((wc.channelAccount.findMany.mock.calls[0] as any)[0].where).toMatchObject({ id: "w1", tenantId: "t1", channel: "WEBCHAT" });
  });
  it("the tool contract: a direct 'what goes with it' ask is a use, and an empty result is never filled from general knowledge", () => {
    const desc = WOO_COMPLEMENTARY_TOOL.function.description;
    expect(desc).toMatch(/asks what goes with a product/);
    expect(desc).toMatch(/AN EMPTY RESULT/);
  });
});
