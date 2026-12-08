/**
 * Support gap 4 follow-up (2026-12-08, dev 3x of 8f259708e): the rule "for shipping abroad, write to us in the website
 * chat", asked in the website chat, was answered with an invented "yes" and once with "our rule sends these questions
 * to the chat". A rule that sends the customer where they already are means "continue here": answer from a source or
 * hand over; never an unsourced yes or no, never talk about the rule. (Harness as in v3-owner-rule-fact.)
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
    conversation: { findFirst: vi.fn(async () => ({ id: "c1", tenantId: "t1", channel: (H as any).channel ?? "WEBCHAT", customerExternalId: "972500000000", aiAgentId: "a1" })) },
    aIAgent: { findUnique: vi.fn(async () => ({ id: "a1", tenantId: "t1", name: "Noa", role: "sales", model: null, style: {}, customGuardrails: (H as any).rules ?? null })) },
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

import { runV3Turn, UNCLEAR_ASK_NOTE, onlyNotKnown, unclearAskNote, realClaims } from "../services/reply-engine/v3/engine";
import { rulesSendingHere, talksAboutRules, sameChannelRuleNote, deadEnd } from "../services/reply-engine/v3/same-channel";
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


const RULE = "לשאלות על משלוח לחו\"ל: לכתוב לנו הודעה בצ'אט באתר";
const ASK = "אתם שולחים לחו\"ל?";

beforeEach(() => { H.state = { ...H.state, facts: {}, offeredItems: [] }; (H as any).rules = [RULE]; (H as any).channel = "WEBCHAT"; });


describe("★ rules that send the customer where they are", () => {
  it("found on the channel they name, not on another", () => {
    expect(rulesSendingHere([RULE, "פריט אלפא לא זמין"], "WEBCHAT")).toEqual([RULE]);
    expect(rulesSendingHere([RULE], "SHOPIFY_LIVE_CHAT")).toEqual([RULE]);
    expect(rulesSendingHere([RULE], "WHATSAPP")).toEqual([]);
    expect(sameChannelRuleNote([], "WEBCHAT")).toBeUndefined();
  });
  it("talking about the rule is found; ordinary words are not", () => {
    expect(talksAboutRules("הכלל שלנו מפנה שאלות על משלוח לחו״ל להודעה בצ׳אט באתר, וכבר אפשר להמשיך כאן.")).not.toBeNull();
    expect(talksAboutRules("According to our rules, we cannot.")).not.toBeNull();
    expect(talksAboutRules("בכלל לא צריך להירשם. נציג ימשיך איתך כאן.")).toBeNull();
    expect(talksAboutRules("המשלוח בדרך כלל לוקח שלושה ימים.")).toBeNull();
  });
});

describe("★ through the engine in the website chat", () => {
  it("★ the context says the rule means continue here", async () => {
    H.history = [{ direction: "INBOUND", body: ASK, createdAt: new Date() }];
    const { seen, d } = deps();
    await runV3Turn({ ...IN, incomingMessage: ASK }, d as any);
    const p = JSON.stringify(seen[0]?.messages ?? []);
    expect(p).toContain("A rule that sends the customer where they already are");
    expect(p).toContain('means \\"continue here\\"');
  });
  it("★ an invented yes is re-asked", async () => {
    H.history = [{ direction: "INBOUND", body: ASK, createdAt: new Date() }];
    const { seen, d } = deps();
    (d as any).generate = vi.fn(async (o: any) => { seen.push(o); return respond({ reply: "כן, לגבי משלוח לחו״ל אפשר להמשיך לברר כאן בצ׳אט." }, `r${seen.length}`); });
    const r = await runV3Turn({ ...IN, incomingMessage: ASK }, d as any);
    expect((r.trace as any).firstDraft.reasons.join(" ")).toMatch(/answers yes or no and no source says so/);
  });
  it("★ talk about the rule is re-asked", async () => {
    H.history = [{ direction: "INBOUND", body: ASK, createdAt: new Date() }];
    const { seen, d } = deps();
    (d as any).generate = vi.fn(async (o: any) => { seen.push(o); return respond({ reply: "הכלל שלנו מפנה שאלות על משלוח לחו״ל להודעה בצ׳אט באתר, וכבר אפשר להמשיך כאן." }, `r${seen.length}`); });
    const r = await runV3Turn({ ...IN, incomingMessage: ASK }, d as any);
    expect((r.trace as any).firstDraft.reasons.join(" ")).toMatch(/tells the customer about the business's rules/);
  });
  it("on WhatsApp the same rule is not about here: no note", async () => {
    (H as any).channel = "WHATSAPP";
    H.history = [{ direction: "INBOUND", body: ASK, createdAt: new Date() }];
    const { seen, d } = deps();
    await runV3Turn({ ...IN, incomingMessage: ASK }, d as any);
    expect(JSON.stringify(seen[0]?.messages ?? [])).not.toContain("A rule that sends the customer where they already are");
  });
});

const DEAD = "המידע על משלוחים לחו״ל לא מצוין כאן. אפשר להמשיך לברר את זה כאן.";
const nk = (x: string) => /לא\s+מצוין|not stated/.test(x);

describe("★ a dead end: neither an answer nor a hand-over (dev 3x of f51556d75)", () => {
  it("found: beside a not-stated or under a here-rule; not alone, with a claim, or on an ordinary line", () => {
    expect(deadEnd(DEAD, { claims: 0, hereRule: true, notKnown: nk })).toEqual({ kept: "" });
    expect(deadEnd(DEAD, { claims: 0, hereRule: false, notKnown: nk })).toEqual({ kept: "המידע על משלוחים לחו״ל לא מצוין כאן." });
    // Alone it can be the answer to "how do I reach you?" (reply-engine-v3.test #4): not a dead end.
    expect(deadEnd("אפשר לכתוב כאן ונמשיך מכאן.", { claims: 0, hereRule: false, notKnown: nk })).toBeNull();
    expect(deadEnd("אפשר לכתוב כאן ונמשיך מכאן.", { claims: 0, hereRule: true, notKnown: nk })).toEqual({ kept: "" });
    expect(deadEnd("המשלוח לוקח 3 ימים. אפשר לשאול כאן עוד.", { claims: 1, hereRule: false, notKnown: nk })).toBeNull();
    expect(deadEnd("יש לנו משלוח עד הבית. אפשר לשאול כאן עוד.", { claims: 0, hereRule: false, notKnown: nk })).toBeNull();
    expect(deadEnd("נציג ימשיך איתך כאן בשיחה.", { claims: 0, hereRule: false, notKnown: nk })).toBeNull();
  });
  it("★ through the engine: the dead end twice becomes a real hand-over, with neither sentence", async () => {
    H.history = [{ direction: "INBOUND", body: ASK, createdAt: new Date() }];
    const { seen, d } = deps();
    (d as any).generate = vi.fn(async (o: any) => { seen.push(o); return respond({ reply: DEAD }, `r${seen.length}`); });
    const r: any = await runV3Turn({ ...IN, incomingMessage: ASK }, d as any);
    expect(String(r.trace?.firstDraft?.reasons ?? "")).toMatch(/keep asking here/);
    expect(r.handoff).toBeTruthy();
    expect(String(r.reply ?? "")).not.toMatch(/לא מצוין|לברר את זה כאן/);
  });
});

describe("★ only \"not known\" is a hand-over (Omer 23.11; dev 3x of 2adbccb9d)", () => {
  const A = "אין כאן מידע אם אפשר לשלוח לחו״ל.";
  const B = "המידע על משלוחים לחו״ל לא מצוין כאן, אז אין לי אפשרות לאשר אם אתם שולחים לחו״ל.";
  const C = "אין כאן מידע אם יש משלוחים לחו״ל, אז אי אפשר לאשר זאת כרגע.";
  it("the three dev replies; not a partial answer, a question or an answer", () => {
    for (const r of [A, B, C]) expect(onlyNotKnown(r), r).toBe(true);
    expect(onlyNotKnown("יש משלוח עד הבית בכל הארץ, ולגבי חו״ל זה לא מצוין.")).toBe(false);
    expect(onlyNotKnown("לא מצוין כאן. על איזה מוצר מדובר?")).toBe(false);
    expect(onlyNotKnown("המשלוח לוקח שלושה ימים.")).toBe(false);
  });
  it("★ through the engine, after a resolve round that checks out (the dev path): a hand-over with the line alone", async () => {
    // No here-rule: nothing else catches it, the resolve round's draft checks out, and that used to stand.
    (H as any).rules = [];
    H.history = [{ direction: "INBOUND", body: ASK, createdAt: new Date() }];
    const { seen, d } = deps();
    (d as any).generate = vi.fn(async (o: any) => { seen.push(o); return respond({ reply: C }, `r${seen.length}`); });
    const r: any = await runV3Turn({ ...IN, incomingMessage: ASK }, d as any);
    expect(r.handoff).toBeTruthy();
    expect(String(r.reply ?? "")).not.toMatch(/אין כאן מידע|אי אפשר לאשר/);
    expect(r.trace?.onlyNotKnownHandoff).toBe(true);
  });
  it("★ a dead-end hand-over survives a resolve round whose draft checks out", async () => {
    H.history = [{ direction: "INBOUND", body: ASK, createdAt: new Date() }];
    const { seen, d } = deps();
    // First drafts: the dead end; the resolve round's draft: the same dead end (no claim to fail).
    (d as any).generate = vi.fn(async (o: any) => { seen.push(o); return respond({ reply: DEAD }, `r${seen.length}`); });
    const r: any = await runV3Turn({ ...IN, incomingMessage: ASK }, d as any);
    expect(r.handoff).toBeTruthy();
    expect(r.trace?.resolveRound?.handoffDropped).toBeUndefined();
  });
});

describe("★ respond.answered (dev 3x of 96ed47c98: the regex gates lose to paraphrase)", () => {
  const PARA = "אין מידע זמין כאן שמאשר אם אנחנו שולחים לחו״ל. אפשר לברר את זה כאן.";
  it("the schema asks for it, and the prompt says what each value means", async () => {
    const { V3_RESPOND_TOOL } = await import("../services/reply-engine/v3/prompt");
    const p: any = (V3_RESPOND_TOOL as any).function.parameters;
    expect(p.properties.answered.enum).toEqual(["yes", "partly", "no", "asking"]);
    expect(p.required).toContain("answered");
  });
  it("★ answered no, no hand-over, any wording: a hand-over with the line alone", async () => {
    (H as any).rules = [];
    H.history = [{ direction: "INBOUND", body: ASK, createdAt: new Date() }];
    const { seen, d } = deps();
    (d as any).generate = vi.fn(async (o: any) => { seen.push(o); return respond({ reply: "בדקתי ואין לי תשובה ודאית לגבי זה.", answered: "no" }, `r${seen.length}`); });
    const r: any = await runV3Turn({ ...IN, incomingMessage: ASK }, d as any);
    expect(r.handoff).toBeTruthy();
    expect(String(r.reply ?? "")).not.toMatch(/תשובה ודאית/);
  });
  it("answered asking (a question back) or partly: no forced hand-over", async () => {
    (H as any).rules = [];
    H.history = [{ direction: "INBOUND", body: "כמה?", createdAt: new Date() }];
    const { seen, d } = deps();
    (d as any).generate = vi.fn(async (o: any) => { seen.push(o); return respond({ reply: "על איזה מוצר מדובר?", answered: "asking" }, `r${seen.length}`); });
    const r: any = await runV3Turn({ ...IN, incomingMessage: "כמה?" }, d as any);
    expect(r.trace?.answeredNoHandoff).toBeUndefined();
  });
  it("★ the paraphrase with a claim that only says 'not known': still a dead end; the hand-over line goes alone", async () => {
    H.history = [{ direction: "INBOUND", body: ASK, createdAt: new Date() }];
    const { seen, d } = deps();
    (d as any).generate = vi.fn(async (o: any) => { seen.push(o); return respond({ reply: PARA, claims: [{ kind: "fact", value: "אין מידע זמין", sourceId: "business_rules" }] }, `r${seen.length}`); });
    const r: any = await runV3Turn({ ...IN, incomingMessage: ASK }, d as any);
    expect(r.handoff).toBeTruthy();
    expect(String(r.reply ?? "")).not.toMatch(/לברר את זה כאן|אין מידע/);
    expect(realClaims([{ value: "אין מידע זמין" }, { value: "המשלוח 3 ימים" }])).toHaveLength(1);
  });
  it("★ item 1: the question to ask, verbatim, in the conversation's language", () => {
    expect(unclearAskNote("he")).toContain('Ask exactly: "על איזה מוצר מדובר?"');
    expect(unclearAskNote("en")).toContain('Ask exactly: "Which product do you mean?"');
    expect(UNCLEAR_ASK_NOTE).not.toMatch(/[֐-׿]/);
  });
});

describe("★ the model's own missing_fact hand-over is not dropped after a resolve round (dev g4b of 05f8d8610)", () => {
  const G4B = "לא מצוין כאן אם יש משלוחים לחו״ל.";
  it("the exact text is only not known", () => {
    expect(onlyNotKnown(G4B)).toBe(true);
  });
  it("★ through the engine: hand-over kept, the line alone", async () => {
    (H as any).rules = [];
    H.history = [{ direction: "INBOUND", body: ASK, createdAt: new Date() }];
    const { seen, d } = deps();
    (d as any).generate = vi.fn(async (o: any) => { seen.push(o); return respond({ reply: G4B, handoff: "missing_fact: האם העסק שולח לחו״ל לא מצוין במקורות הזמינים" }, `r${seen.length}`); });
    const r: any = await runV3Turn({ ...IN, incomingMessage: ASK }, d as any);
    expect(r.handoff).toBeTruthy();
    expect(String(r.reply ?? "")).not.toContain("לא מצוין");
    expect(r.trace?.resolveRound?.handoffDropped).toBeUndefined();
  });
  it("a real answer beside the model's non-binding hand-over is still kept as the answer (the drop's purpose)", async () => {
    (H as any).rules = [];
    H.history = [{ direction: "INBOUND", body: ASK, createdAt: new Date() }];
    const { seen, d } = deps();
    (d as any).generate = vi.fn(async (o: any) => { seen.push(o); return respond({ reply: "יש משלוח עד הבית בכל הארץ תוך שלושה ימים.", handoff: "missing_fact: abroad not stated" }, `r${seen.length}`); });
    const r: any = await runV3Turn({ ...IN, incomingMessage: ASK }, d as any);
    expect(r.trace?.onlyNotKnownHandoff).toBeUndefined();
  });
});

