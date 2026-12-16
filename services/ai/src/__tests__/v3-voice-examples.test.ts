/** v3 and the business's real example replies (voice-examples.ts): style in the prompt, never copied, never a source. */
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
import { renderObservedVoice } from "../services/historical-intelligence/brand-voice.stage";
import { voiceWithoutExamples, EXAMPLES_HEADER } from "../services/historical-intelligence/voice-examples";

const EXAMPLE = "אוי, ממש מצטערות על זה! שולחות לך חדש בהקדם ומעדכנות";
const VOICE = renderObservedVoice({ summary: "קצר וחם.", guidance: "- פותחים בהיי", emojiPalette: [] }, [{ situation: "complaint", text: EXAMPLE }, { situation: "product", text: "כן, יש גם בשחור מט ומגיע תוך שבוע" }]);

beforeEach(() => { H.history = []; H.company = { organizationName: "Demo Store", observedVoice: VOICE }; });

describe("★ v3 and the business's real example replies (2026-11-24)", () => {
  it("a reply copying 8+ consecutive words of an example is re-asked; the own-words draft goes", async () => {
    const d = deps([respond({ reply: "אוי, ממש מצטערות על זה! שולחות לך חדש בהקדם." }), respond({ reply: "היי! מה בא לך לראות?" }, "r2")]);
    const r = await runV3Turn(say("היי, רציתי לשאול משהו"), d);
    const reask = (d.generate.mock.calls[1] as any)[0].messages.at(-1).content;
    expect(reask).toMatch(/copies one of the business's example replies/);
    expect(r.reply).toBe("היי! מה בא לכם לראות?"); // an unknown address: the plural (12-15)
  });
  it("the examples are in the prompt, under the style-only header", async () => {
    const d = deps([respond({ reply: "היי, איך אפשר לעזור?" })]);
    await runV3Turn(say("יש לכם את זה בשחור? ומה עם המשלוח?"), d);
    expect((d.generate.mock.calls[0] as any)[0].messages[0].content).toContain(EXAMPLES_HEADER);
  });
  it("★ the engine never verifies a fact against an example: a claim sourced from one is re-asked", async () => {
    const d = deps([
      respond({ reply: "יש בשחור מט.", claims: [{ kind: "material", value: "שחור מט", sourceId: "business" }] }),
      respond({ reply: "היי! מה בא לך לראות?" }, "r2"),
    ]);
    const r = await runV3Turn(say("היי, רציתי לשאול משהו"), d);
    expect(r.trace.reasked).toBe(true);
    expect(r.reply).toBe("היי! מה בא לכם לראות?"); // an unknown address: the plural (12-15)
  });
  it("★ an example is no source: a fact from it is not verified", () => {
    const stripped = voiceWithoutExamples(VOICE)!;
    expect(stripped).not.toContain("מגיע תוך שבוע");
    expect(stripped).not.toContain(EXAMPLES_HEADER);
    expect(stripped).toContain("- פותחים בהיי");
    expect(voiceWithoutExamples(null)).toBeNull();
  });
});

describe("★ v3 checks the business's length, its opening, and a range the knowledge states (2026-11-24)", () => {
  const OPEN = "- Opening: the first reply in a conversation opens with a greeting (often with the customer's name) in 84% of conversations; later replies open straight with the answer (\"כן\", \"אפשר\"), with a greeting only 6% of the time.";
  const voice5 = renderObservedVoice({ summary: "קצר וחם.", guidance: "- היי", emojiPalette: [] }, [], { medianWords: 5, openingLine: OPEN });
  it("★ no exact range while the knowledge says 3-7 business days: re-asked with the range", async () => {
    H.company = { organizationName: "Smoovee" };
    const knowledge = vi.fn(async () => "### Source 1: שאלות נפוצות\nQ: תוך כמה זמן הסמובי מגיע אלי הביתה? A: המשלוחים יוצאים תוך יום עסקים, ומגיעים בין 3-7 ימי עסקים.");
    const d = deps([respond({ reply: "שתי ההזמנות נשלחו. אין לי טווח ימים מדויק לגבי ההגעה." }), respond({ reply: "בדרך כלל 3-7 ימי עסקים, ושתי ההזמנות כבר נשלחו." }, "r2")], { knowledge });
    const r = await runV3Turn(say("בוקר אור תוך כמה ימים מגיעים ההזמנות ? יש לי 2 בדרך"), d);
    const reask = (d.generate.mock.calls[1] as any)?.[0]?.messages.at(-1).content ?? "";
    expect(reask).toMatch(/בין 3-7 ימי עסקים/);
    expect(r.reply).toContain("3-7 ימי עסקים");
  });
  it("★ the first reply opening without the business's greeting is re-asked", async () => {
    H.company = { organizationName: "ALEA", observedVoice: voice5 };
    const d = deps([respond({ reply: "קיבלנו את המידות, תודה." }), respond({ reply: "היי! קיבלנו את המידות, תודה." }, "r2")]);
    const r = await runV3Turn(say("שלחתי לכם מידות"), d);
    expect((d.generate.mock.calls[1] as any)[0].messages.at(-1).content).toMatch(/opens a conversation with a greeting/);
    expect(r.reply).toBe("היי! קיבלנו את המידות, תודה.");
  });
  it("★ a long reply is never re-asked for its length (2026-12-15, Support's audit): one call, sent as it is", async () => {
    H.company = { organizationName: "ALEA", observedVoice: voice5 };
    H.history = [{ direction: "OUTBOUND", body: "היי!", createdAt: new Date(Date.now() - 60_000) }];
    const long = "תודה רבה על הפנייה שלך אלינו היום, אנחנו שמחים מאוד לעזור לך בכל שאלה שיש לך על המוצרים ואנחנו כאן בשבילך גם בטלפון, במייל ובצ׳אט באתר, בכל ימות השבוע מהבוקר ועד הערב, עם צוות שמכיר היטב את כל המוצרים שלנו";
    const d = deps([respond({ reply: long })]);
    const r = await runV3Turn({ ...IN, incomingMessage: "רציתי לשאול משהו" } as any, d);
    expect(d.generate).toHaveBeenCalledTimes(1);
    expect(r.reply).toBe(long);
    expect((r.trace as any).tooLong).toBeUndefined();
    expect(r.trace.outcome).not.toBe("handoff");
    // No word-count target anywhere in what the model reads; the voice's other lines stay.
    const sent = JSON.stringify((d.generate.mock.calls[0] as any)[0].messages);
    expect(sent).not.toMatch(/Reply length/);
    expect(sent).toMatch(/קצר וחם/);
    expect(sent).toMatch(/reasonable length and to the point/);
  });
});

describe("★ no word-count target reaches the model (2026-12-15: a learned \"usually 4 words\" gave telegraphic replies)", () => {
  it("the voice's length line is dropped, and the reply rule asks for a reasonable, full answer", async () => {
    const { voiceWithoutLength } = await import("../services/historical-intelligence/voice-examples");
    const v = renderObservedVoice({ summary: "קצר וחם.", guidance: "- היי", emojiPalette: [] }, [], { medianWords: 4 });
    expect(v).toMatch(/- Reply length: usually 4 words/);
    expect(voiceWithoutLength(v)).not.toMatch(/Reply length/);
    expect(voiceWithoutLength(v)).toMatch(/קצר וחם/);
    expect(voiceWithoutLength(null)).toBeNull();
    const { V3_RULES } = await import("../services/reply-engine/v3/prompt");
    expect(V3_RULES).toMatch(/reasonable length and to the point/);
  });
});

describe("★ a long draft with a failed fact never hands over by itself (2026-11-28, replay of 1f69cbef: \"size not declared\" + \"far longer\")", () => {
  it("statesUndeclared finds the sentence by the check's own pattern", async () => {
    const { statesUndeclared } = await import("../services/reply-engine/v3/verify");
    const r = "the reply states a size it did not declare as a claim with its source";
    expect(statesUndeclared(r, "המשטח במידות 50 ס״מ.")).toBe(true);
    expect(statesUndeclared(r, "אפשר להזמין באתר.")).toBe(false);
    expect(statesUndeclared("the reply states a price it did not declare as a claim with its source", "זה 99 ש״ח.")).toBe(true);
  });
  it("★ twice a size undeclared in a long draft: the size sentence goes, the rest is sent, no hand-over", async () => {
    H.company = { organizationName: "Teva", observedVoice: renderObservedVoice({ summary: "קצר וחם.", guidance: "- היי", emojiPalette: [] }, [], { medianWords: 5 }) };
    H.history = [];
    const D = "המשטח מגיע במידות 50 ס״מ. אפשר להזמין אותו באתר שלנו בקלות, לבחור את הצבע שמתאים לכם, ולקבל אותו עד הבית תוך כמה ימי עסקים בלבד, עם אפשרות להחזרה אם משהו לא מתאים ואנחנו כאן בשבילך גם בטלפון, במייל ובצ׳אט באתר, בכל ימות השבוע מהבוקר ועד הערב, עם צוות שמכיר היטב את כל המוצרים שלנו.";
    const d = deps([respond({ reply: D, claims: [] }), respond({ reply: D, claims: [] }, "r2")], { knowledge: vi.fn(async () => "") });
    const r = await runV3Turn({ ...IN, incomingMessage: "איך מזמינים משטח?" } as any, d);
    expect(r.trace.outcome).not.toBe("handoff");
    expect(r.reply).not.toMatch(/50 ס״מ/);
    expect(r.reply).toMatch(/אפשר להזמין אותו באתר/);
  });
});

describe("★ the 30-word floor on a turn (2026-11-29, prod Teva: a ~4-word voice made normal answers fail)", () => {
  it("★ a 20-word answer at a 4-word voice is sent as it is, never re-asked", async () => {
    H.company = { organizationName: "Teva", observedVoice: renderObservedVoice({ summary: "קצר וחם.", guidance: "- היי", emojiPalette: [] }, [], { medianWords: 4 }) };
    H.history = [];
    const A20 = "כן, יש לנו אגוזי מלך טבעיים, שקדים ואגוזי לוז, כולם בלי מלח ובלי תוספות, בשקיות של חצי קילו בחנות.";
    const d = deps([respond({ reply: A20 })], { knowledge: vi.fn(async () => "### Source 1: אגוזים\nאגוזי מלך טבעיים, שקדים ואגוזי לוז, בלי מלח ובלי תוספות, בשקיות של חצי קילו") });
    const r = await runV3Turn({ ...IN, incomingMessage: "יש לכם אגוזים טבעיים בלי מלח?" } as any, d);
    expect(d.generate).toHaveBeenCalledTimes(1);
    expect(r.reply).toBe(A20);
  });
});

describe("★ brand voice step 2 (2026-12-01, replay d998adee vs 68bd58d4: Alea emoji 66% vs 12%, \"שלום\" vs \"היי\")", () => {
  it("the emoji line and its share; a share the learned guidance states is read too", async () => {
    const { voiceEmojiLine, voiceEmojiShare } = await import("../services/historical-intelligence/voice-examples");
    const replies = [...Array(3).fill("היי 🙂"), ...Array(22).fill("כן יש")];
    expect(voiceEmojiLine(replies)).toBe("- Emoji: in 12% of their replies.");
    expect(voiceEmojiLine(replies.slice(0, 10))).toBeNull();
    expect(voiceEmojiShare("x\n- Emoji: in 12% of their replies.")).toBe(12);
    expect(voiceEmojiShare("- Emoji rarely, in about 8% of messages.")).toBe(8);
    expect(voiceEmojiShare("Short and warm.")).toBeNull();
  });
  it("an emoji only while the conversation stays at the business's share; cut in code otherwise", async () => {
    const { withinEmojiShare } = await import("../services/historical-intelligence/voice-examples");
    expect(withinEmojiShare("כן, יש במלאי 🙂", [], 12)).toEqual({ text: "כן, יש במלאי", cut: true });
    expect(withinEmojiShare("כן, יש במלאי 🙂", Array(8).fill("היי"), 12)).toEqual({ text: "כן, יש במלאי 🙂", cut: false });
    expect(withinEmojiShare("כן, יש במלאי 🙂", ["היי 😊", ...Array(7).fill("היי")], 12).cut).toBe(true);
    expect(withinEmojiShare("כן 🙂", [], null)).toEqual({ text: "כן 🙂", cut: false });
    expect(withinEmojiShare("❤️", [], 0)).toEqual({ text: "❤️", cut: false });
  });
  it("an owner rule asking for emoji means some, never most; one against them is not that", async () => {
    const { ownerAsksEmoji } = await import("../services/historical-intelligence/voice-examples");
    expect(ownerAsksEmoji(["להוסיף אמוג'ים"])).toBe(true);
    expect(ownerAsksEmoji(["בלי אימוג'ים בכלל"])).toBe(false);
    expect(ownerAsksEmoji(["לענות קצר"])).toBe(false);
  });
  it("the greeting words line, and a greeting the people never use takes theirs", async () => {
    const { voiceGreetingWordsLine, voiceGreetingWords, withBusinessGreeting } = await import("../services/historical-intelligence/voice-examples");
    const pairs = [...Array(7).fill({ customer: "שאלה", agent: "היי מותק, כן", firstOfConversation: true }), ...Array(4).fill({ customer: "שאלה", agent: "בוקר טוב! יש", firstOfConversation: true })];
    const line = voiceGreetingWordsLine(pairs as any);
    expect(line).toBe('- Greeting words: "היי", "בוקר טוב".');
    expect(voiceGreetingWords(`v\n${line}`)).toEqual(["היי", "בוקר טוב"]);
    expect(withBusinessGreeting("שלום רחל, יש במלאי", ["היי", "בוקר טוב"])).toEqual({ text: "היי רחל, יש במלאי", swapped: true });
    expect(withBusinessGreeting("בוקר טוב! יש", ["היי", "בוקר טוב"]).swapped).toBe(false);
    expect(withBusinessGreeting("יש במלאי", ["היי"]).swapped).toBe(false);
    expect(withBusinessGreeting("שלום, יש", []).swapped).toBe(false);
  });
  it("★ on the turn: the greeting word set and the emoji cut, on what goes out", async () => {
    H.company = { organizationName: "Alea", observedVoice: "קצר וחם.\n- Emoji: in 12% of their replies.\n- Greeting words: \"היי\", \"בוקר טוב\"." };
    H.history = [{ direction: "INBOUND", body: "יש את השמלה בכחול?", createdAt: new Date() }];
    const d = deps([respond({ reply: "שלום! כן, יש בכחול 🙂" })], { knowledge: vi.fn(async () => "") });
    const r = await runV3Turn({ ...IN, incomingMessage: "יש את השמלה בכחול?" } as any, d);
    expect(r.reply).toBe("היי! כן, יש בכחול");
    expect((r.trace as any).voiceGreeting).toBe("set");
    expect((r.trace as any).emojiCut).toBeTruthy();
  });
});
