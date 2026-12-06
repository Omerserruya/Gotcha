/** The replay script's plan: which turns, cut where, by which employee; never sandbox, test or imported. */
import { describe, it, expect, vi } from "vitest";
vi.mock("../services/connectors", () => ({}));
vi.mock("../services/reply-engine/engine", () => ({ runReplyEngineTurn: vi.fn(), HANDOFF_LINE: { he: "מעבירים אותך עכשיו לטיפול של נציג אנושי שימשיך מכאן.", en: "A person from the team will continue with you here." } }));
import { parseArgs, planReplay, gateAsOf, stagesLine, searchLine, reportPath, pinnedDropReasons, lookLine, shippingLine, stepBackFromSystemPins } from "../scripts/replay-v2";

const at = (m: number) => new Date(Date.UTC(2026, 10, 10, 10, m));
function db(convs: any[], msgs: Record<string, any[]>, agent: any = { id: "noa" }, opts: { ownerRecent?: boolean; handovers?: Record<string, any[]> } = {}) {
  const calls: any = { conv: [], msg: [] };
  return {
    calls,
    aIAgent: { findFirst: async () => agent },
    conversation: { findMany: async (a: any) => { calls.conv.push(a); return convs.slice(0, a.take); } },
    message: { findMany: async (a: any) => { calls.msg.push(a); return msgs[a.where.conversationId] ?? []; }, findFirst: async () => opts.ownerRecent ? { id: "x" } : null },
    conversationHandover: { findMany: async ({ where }: any) => opts.handovers?.[where.conversationId] ?? [] },
  };
}

describe("replay-v2 plan", () => {
  it("args: tenants required, defaults 15 per tenant and a 150 cap", () => {
    expect(() => parseArgs([])).toThrow();
    expect(parseArgs(["--tenants", "a,b"])).toMatchObject({ tenants: ["a", "b"], perTenant: 15, cap: 150, dry: false, keep: false });
    expect(parseArgs(["--tenants", "a", "--dry", "--keep", "--cap", "20"])).toMatchObject({ dry: true, keep: true, cap: 20 });
  });
  it("live, non-test, non-sandbox conversations with a customer message, newest first", async () => {
    const d = db([], {});
    await planReplay(parseArgs(["--tenants", "t1"]), d);
    expect(d.calls.conv[0].where).toMatchObject({ tenantId: "t1", isTest: false, origin: "LIVE", NOT: { customerExternalId: { startsWith: "sandbox:" } }, messages: { some: { direction: "INBOUND" } } });
    expect(d.calls.conv[0].orderBy).toEqual({ lastMessageAt: "desc" });
    expect(d.calls.conv[0].take).toBe(15);
  });
  it("★ --before freezes the set: only conversations whose last message is before it; per-tenant and cap unchanged", async () => {
    const { parseBefore } = await import("../scripts/replay-v2");
    const d = db([], {});
    await planReplay(parseArgs(["--tenants", "t1", "--before", "2026-11-18T00:00:00Z"]), d);
    expect(d.calls.conv[0].where.lastMessageAt).toEqual({ lt: new Date("2026-11-18T00:00:00Z") });
    expect(d.calls.conv[0].take).toBe(15);
    const d2 = db([], {});
    await planReplay(parseArgs(["--tenants", "t1"]), d2);
    expect(d2.calls.conv[0].where.lastMessageAt).toBeUndefined();
    expect(() => parseBefore("yesterday")).toThrow(/ISO/);
  });
  it("★ --ids pins the set: exactly those conversations, no per-tenant cut; with --before, only earlier messages", async () => {
    const { parseIds, parseBefore } = await import("../scripts/replay-v2");
    expect(parseIds("c1, c2,c2")).toEqual(["c1", "c2"]);
    expect(parseIds("@set.txt", () => "c1\nc2\n\nc3")).toEqual(["c1", "c2", "c3"]);
    expect(parseIds(undefined)).toBeNull();
    expect(() => parseIds(" , ")).toThrow(/no conversation/);
    const d = db([{ id: "c1", assignedAiAgentId: "a" }], {});
    await planReplay(parseArgs(["--tenants", "t1", "--ids", "c1,c2", "--before", "2026-11-18T00:00:00Z"]), d);
    expect(d.calls.conv[0].where.id).toEqual({ in: ["c1", "c2"] });
    expect(d.calls.conv[0].where.lastMessageAt).toBeUndefined();
    expect(d.calls.conv[0].take).toBeUndefined();
    expect(d.calls.msg[0].where.createdAt).toEqual({ lt: new Date("2026-11-18T00:00:00Z") });
    // Without --ids, --before selects by last message and every message of those conversations is read.
    const d2 = db([{ id: "c1", assignedAiAgentId: "a" }], {});
    await planReplay(parseArgs(["--tenants", "t1", "--before", "2026-11-18T00:00:00Z"]), d2);
    expect(d2.calls.msg[0].where.createdAt).toBeUndefined();
    expect(parseBefore(undefined)).toBeNull();
  });
  it("one turn per customer message, as of it, with what was actually sent after it; the assigned employee first", async () => {
    const d = db([{ id: "c1", assignedAiAgentId: "maya" }, { id: "c2", assignedAiAgentId: null }], {
      c1: [
        { id: "m1", direction: "INBOUND", body: "היי", createdAt: at(1) },
        { id: "m2", direction: "OUTBOUND", body: "רגע", createdAt: at(2), senderName: "AI Bot", metadata: { kind: "holding" } },
        { id: "m3", direction: "OUTBOUND", body: "היי! מה מחפשים?", createdAt: at(2), senderName: "AI Bot" },
        { id: "m4", direction: "INBOUND", body: "תיק", createdAt: at(3) },
        { id: "m5", direction: "INBOUND", body: " ", createdAt: at(4) },
      ],
      c2: [{ id: "m6", direction: "INBOUND", body: "שלום", createdAt: at(5) }],
    });
    const plan = (await planReplay(parseArgs(["--tenants", "t1"]), d)).get("t1")!;
    expect(plan.map((p) => [p.conversationId, p.messageId, p.aiAgentId])).toEqual([["c1", "m1", "maya"], ["c1", "m4", "maya"], ["c2", "m6", "noa"]]);
    expect(plan[0].asOf).toEqual(at(1));
    expect(plan[0].sentAfter).toEqual(["AI Bot: היי! מה מחפשים?"]);
    expect(plan[1].sentAfter).toEqual([]);
  });
  it("the cap counts across tenants", async () => {
    const msgs = { c1: Array.from({ length: 5 }, (_, i) => ({ id: `m${i}`, direction: "INBOUND", body: `q${i}`, createdAt: at(i) })) };
    const plan = await planReplay(parseArgs(["--tenants", "t1,t2", "--cap", "3"]), db([{ id: "c1", assignedAiAgentId: "a" }], msgs));
    // Over the cap is a skip line now, never a silent drop (2026-11-23: Tehila and Alea planned 0 turns).
    expect(plan.get("t1")!.filter((t) => !t.skip).length).toBe(3);
    expect(plan.get("t1")!.filter((t) => t.skip === "over_cap").length).toBe(2);
    expect(plan.get("t2")!.every((t) => t.skip === "over_cap")).toBe(true);
  });
  it("★ pinned turns all run, whatever the cap, across every tenant (2026-11-23)", async () => {
    const rows = Array.from({ length: 5 }, (_, i) => ({ id: `m${i}`, tenantId: i < 3 ? "t1" : "t2", conversationId: "c1" }));
    const d: any = db([{ id: "c1", assignedAiAgentId: "a" }], { c1: Array.from({ length: 5 }, (_, i) => ({ id: `m${i}`, direction: "INBOUND", body: `q${i}`, createdAt: at(i) })) });
    const plainFind = d.message.findMany;
    d.message.findMany = async (a: any) => (a.where?.id?.in ? rows.filter((r) => a.where.id.in.includes(r.id)) : plainFind(a));
    const plan = await planReplay(parseArgs(["--turns", "m0,m1,m2,m3,m4", "--cap", "2"]), d);
    expect([...plan.values()].flat().filter((t) => !t.skip).length).toBeGreaterThanOrEqual(5);
  });
  it("★ automated mail is skipped as live skips it (the engine's own check)", async () => {
    const d = db([{ id: "c1", assignedAiAgentId: "a", channel: "GMAIL", customerExternalId: "noreply@accounts.example.com" }, { id: "c2", assignedAiAgentId: "a", channel: "GMAIL", customerExternalId: "dana@gmail.com" }], {
      c1: [{ id: "m1", direction: "INBOUND", body: "Reset your password", createdAt: at(1) }],
      c2: [{ id: "m2", direction: "INBOUND", body: "Do you have it in blue?", createdAt: at(2) }, { id: "m3", direction: "INBOUND", body: "news", createdAt: at(3), metadata: { email: { bulk: "list" } } }],
    });
    const plan = (await planReplay(parseArgs(["--tenants", "t1"]), d)).get("t1")!;
    expect(plan.map((p) => [p.messageId, p.skip ?? null])).toEqual([["m1", "automated"], ["m2", null], ["m3", "automated"]]);
  });
  it("no employee anywhere: each of its turns is a no_agent skip line, never a silent drop (2026-11-23)", async () => {
    const plan = await planReplay(parseArgs(["--tenants", "t1"]), db([{ id: "c1", assignedAiAgentId: null }], { c1: [{ id: "m1", direction: "INBOUND", body: "x", createdAt: at(1) }] }, null));
    expect(plan.get("t1")!.map((t) => t.skip)).toEqual(["no_agent"]);
  });
});

describe("replay-v2: the worker's Gate 1, as of each message (prod replay 4)", () => {
  const inb = (id: string, m: number, body = "שאלה") => ({ id, direction: "INBOUND", body, createdAt: at(m) });
  const bot = (id: string, m: number) => ({ id, direction: "OUTBOUND", body: "תשובה", createdAt: at(m), senderName: "AI Bot" });
  const person = (id: string, m: number) => ({ id, direction: "OUTBOUND", body: "עניתי", createdAt: at(m), senderName: "dana@shop.co.il" });
  const phone = (id: string, m: number) => ({ id, direction: "OUTBOUND", body: "מהטלפון", createdAt: at(m), senderName: "Shop", metadata: { source: "whatsapp_business_app" } });
  const escalation = (id: string, m: number) => ({ id, direction: "INBOUND", body: "", messageType: "system", createdAt: at(m), metadata: { systemEvent: "ai_bot_escalation" } });

  it("★ a person replied (inbox or phone) before the message -> human_owned; the bot's own replies do not count", () => {
    expect(gateAsOf([inb("a", 1), person("b", 2), inb("c", 3)], 2, [], false)).toBe("human_owned");
    expect(gateAsOf([inb("a", 1), phone("b", 2), inb("c", 3)], 2, [], false)).toBe("human_owned");
    expect(gateAsOf([inb("a", 1), bot("b", 2), inb("c", 3)], 2, [], false)).toBeNull();
    // Only what came BEFORE the message.
    expect(gateAsOf([inb("a", 1), person("b", 2)], 0, [], false)).toBeNull();
  });
  it("★ handed over: the history says a person, or an escalation event; a hand-back to the AI clears both", () => {
    expect(gateAsOf([inb("a", 1), inb("c", 3)], 1, [{ toHandler: "human", at: at(2) }], false)).toBe("handed_over");
    expect(gateAsOf([inb("a", 1), escalation("e", 2), inb("c", 3)], 2, [], false)).toBe("handed_over");
    const handedBack = [{ toHandler: "human", at: at(2) }, { toHandler: "ai_agent", at: at(4) }];
    expect(gateAsOf([inb("a", 1), person("b", 3), inb("c", 5)], 2, handedBack, false)).toBeNull();
    // A handover after the message does not reach back.
    expect(gateAsOf([inb("a", 1)], 0, [{ toHandler: "human", at: at(2) }], false)).toBeNull();
  });
  it("★ owner_recent only for a conversation's first messages (nothing sent yet)", () => {
    expect(gateAsOf([inb("a", 1)], 0, [], true)).toBe("owner_recent");
    expect(gateAsOf([inb("a", 1), bot("b", 2), inb("c", 3)], 2, [], true)).toBeNull();
  });
  it("★ the plan marks skipped turns with the reason, and they do not count against the cap", async () => {
    const d = db([{ id: "c1", assignedAiAgentId: "maya", channel: "WEBCHAT" }], {
      c1: [inb("m1", 1), bot("m2", 2), inb("m3", 3), person("m4", 4), inb("m5", 5), inb("m6", 6)],
    });
    // Cap 3: m5 and m6 are both listed, so the two skips did not use it up.
    const plan = (await planReplay(parseArgs(["--tenants", "t1", "--cap", "3"]), d)).get("t1")!;
    expect(plan.map((p) => [p.messageId, p.skip ?? null])).toEqual([["m1", null], ["m3", null], ["m5", "human_owned"], ["m6", "human_owned"]]);
  });
  it("★ the owner on the phone in the 24h before a WhatsApp conversation's first message", async () => {
    const d = db([{ id: "c1", assignedAiAgentId: "maya", channel: "WHATSAPP", customerExternalId: "972" }], { c1: [inb("m1", 1)] }, { id: "noa" }, { ownerRecent: true });
    const plan = (await planReplay(parseArgs(["--tenants", "t1"]), d)).get("t1")!;
    expect(plan[0].skip).toBe("owner_recent");
  });
});

describe("the stages line (numbers and tool names only)", () => {
  it("★ marks, rounds, the rewrite and each tool", () => {
    const line = stagesLine({ stageMs: { load: 410, surface: 520, tools_r1: 3900, model: 7400, gate3: 9100 }, rounds: 2, rewriteRounds: 1, autoLookupMs: 1200, rewriteMs: 1700, tools: [{ tool: "woocommerce.list_products", outcome: "ok", ms: 3880, retried: true }, { tool: "search_knowledge", outcome: "empty", ms: 300 }] });
    expect(line).toBe("- stages: load=410 surface=520 tools_r1=3900 model=7400 gate3=9100 | rounds=2 rewriteRounds=1 autoLookupMs=1200 rewriteMs=1700 | tools: woocommerce.list_products:ok:3880ms:retried search_knowledge:empty:300ms");
    expect(stagesLine({})).toBe("- stages: - | rounds=? rewriteRounds=0 autoLookupMs=0 rewriteMs=0 | tools: -");
    // Argument names only, never their values.
    const withArgs = stagesLine({ tools: [{ tool: "search_products", outcome: "empty", ms: 636, args: { query: "a customer's words", in_stock_only: true } }] });
    expect(withArgs).toContain("search_products:empty:636ms:{query,in_stock_only}");
    expect(withArgs).not.toContain("customer");
  });
});

describe("each run its own report file", () => {
  it("★ the default carries the run's time; {run} in --out is replaced; a plain --out stays", () => {
    const now = new Date("2026-11-17T21:04:05.678Z");
    expect(reportPath(undefined, now)).toBe("/tmp/replay-v2-2026-11-17T21-04-05.md");
    expect(reportPath("/tmp/smoovee-{run}.md", now)).toBe("/tmp/smoovee-2026-11-17T21-04-05.md");
    expect(reportPath("/tmp/r.md", now)).toBe("/tmp/r.md");
  });
});

describe("the store searches in the report (rating ed780586)", () => {
  it("★ the query, her own words and the filters, cut to 60 characters", async () => {
    const { searchArgsLine } = await import("../scripts/replay-v2");
    const line = searchArgsLine([{ tool: "woocommerce.list_products", q: "מטפחת לקשירה נמוכה", cq: "היי מחפשת את הבובון לקשירה נמוכה", audience: "women", in_stock: true, price: [null, 200] }]);
    expect(line).toBe('list_products q="מטפחת לקשירה נמוכה" cq="היי מחפשת את הבובון לקשירה נמוכה" audience=women in_stock=true price=-..200');
    expect(searchArgsLine([{ tool: "x.list_products", q: "a".repeat(80), price: [null, null] }])).toBe(`list_products q="${"a".repeat(60)}"`);
  });
});

describe("the calls of a turn, around its first draft (log only)", () => {
  const knowledge = { callId: "call_1", tool: "search_knowledge", outcome: "ok", ms: 5 };
  const own = { callId: "auto_store_1", tool: "woocommerce.list_products", outcome: "ok", ms: 7, args: { query: "y" }, resultCount: 1 };
  const model = { callId: "call_2", tool: "woocommerce.list_products", outcome: "ok", ms: 9, args: { query: "x" }, resultCount: 2, content: 'PRODUCT_1: "A"' };
  const head = "- stages: - | rounds=? rewriteRounds=0 autoLookupMs=0 rewriteMs=0 | tools: ";

  it("★ the stages line prints the calls after the draft apart, and marks the engine's own", () => {
    expect(stagesLine({ tools: [knowledge, own], toolsAtFirstGate: 1 })).toBe(`${head}search_knowledge:ok:5ms | after the draft: engine:woocommerce.list_products:ok:7ms:{query}`);
    expect(stagesLine({ tools: [own], toolsAtFirstGate: 0 })).toBe(`${head}- | after the draft: engine:woocommerce.list_products:ok:7ms:{query}`);
    // A model's own call after the draft carries no mark.
    expect(stagesLine({ tools: [knowledge, model], toolsAtFirstGate: 1 })).toBe(`${head}search_knowledge:ok:5ms | after the draft: woocommerce.list_products:ok:9ms:{query}`);
    // Nothing after the draft: the line of before.
    expect(stagesLine({ tools: [knowledge, model], toolsAtFirstGate: 2 })).toBe(`${head}search_knowledge:ok:5ms woocommerce.list_products:ok:9ms:{query}`);
  });

  it("★ a trace that does not say where the draft was prints as one part", () => {
    for (const at of [undefined, null, -1, 1.5, "1", NaN]) {
      expect(stagesLine({ tools: [knowledge, model], toolsAtFirstGate: at }), String(at)).toBe(`${head}search_knowledge:ok:5ms woocommerce.list_products:ok:9ms:{query}`);
    }
    // The engine's own call is marked by its id alone.
    expect(stagesLine({ tools: [own] })).toBe(`${head}engine:woocommerce.list_products:ok:7ms:{query}`);
    expect(stagesLine({ tools: [{ ...own, callId: "call_auto_1" }] })).toBe(`${head}woocommerce.list_products:ok:7ms:{query}`);
  });

  it("★ the search line: a search after the draft is not the model's args for it", () => {
    expect(searchLine({ tools: [model, knowledge, own], toolsAtFirstGate: 2 })).toBe('model args: list_products {"query":"x"} -> ok (2) ["A"] | after the draft: engine: list_products {"query":"y"} -> ok (1)');
    expect(searchLine({ tools: [knowledge, own], toolsAtFirstGate: 1 })).toBe('after the draft: engine: list_products {"query":"y"} -> ok (1)');
    expect(searchLine({ tools: [knowledge, model], toolsAtFirstGate: 1 })).toBe('after the draft: list_products {"query":"x"} -> ok (2) ["A"]');
    // No mark of the draft: one part, as before, the engine's own still marked.
    expect(searchLine({ tools: [model, own] })).toBe('model args: list_products {"query":"x"} -> ok (2) ["A"]; engine: list_products {"query":"y"} -> ok (1)');
    expect(searchLine({ tools: [knowledge], toolsAtFirstGate: 0 })).toBe("none");
  });
});

describe("★ --turns: the 51 team-pass turns, replayed exactly, with a before/after verdict (2026-11-23)", () => {
  const HAND = "מעבירים אותך עכשיו לטיפול של נציג אנושי שימשיך מכאן.";
  it("args: --turns alone is enough; ids from a file", async () => {
    expect(parseArgs(["--turns", "m1,m2"])).toMatchObject({ turns: ["m1", "m2"], tenants: [] });
    expect(() => parseArgs(["--dry"])).toThrow(/--turns/);
    expect(parseArgs(["--tenants", "t1"]).turns).toBeNull();
  });
  it("the tenants and conversations come from the messages, and only the pinned messages are replayed", async () => {
    const calls: any = { conv: [], msg: [] };
    const thread = [
      { id: "m1", direction: "INBOUND", body: "מה העובי?", createdAt: at(1) },
      { id: "m2", direction: "OUTBOUND", body: "העברתי את השאלה לצוות, והתשובה תגיע כאן בצ'אט.", createdAt: at(2), senderName: "AI Bot" },
      { id: "m3", direction: "INBOUND", body: "ומה עם הקצוות?", createdAt: at(3) },
    ];
    const d: any = {
      aIAgent: { findFirst: async () => ({ id: "noa" }) },
      conversation: { findMany: async (a: any) => { calls.conv.push(a); return [{ id: "c9", assignedAiAgentId: "maya" }]; } },
      message: {
        findMany: async (a: any) => { calls.msg.push(a); return a.where.id ? [{ id: "m1", tenantId: "tA", conversationId: "c9" }] : thread; },
        findFirst: async () => null,
      },
      conversationHandover: { findMany: async () => [] },
    };
    const plan = await planReplay(parseArgs(["--turns", "m1,missing"]), d);
    expect([...plan.keys()]).toEqual(["tA"]);
    expect(calls.conv[0].where).toMatchObject({ tenantId: "tA", id: { in: ["c9"] } });
    expect(calls.conv[0].take).toBeUndefined();
    const turns = plan.get("tA")!;
    expect(turns.map((t) => t.messageId)).toEqual(["m1"]);
    expect(turns[0].sentAfter).toEqual(["AI Bot: העברתי את השאלה לצוות, והתשובה תגיע כאן בצ'אט."]);
  });
  it("the verdict: live's team pass against v2's answer or real hand-over; pass lines and unbacked transfer claims counted", async () => {
    const { teamPassVerdict } = await import("../scripts/replay-v2");
    const pass = ["AI Bot: העובי 2.2-2.5 מ\"מ. לגבי הקצוות, עדיין ממתינים לתשובת הצוות."];
    expect(teamPassVerdict(pass, "העובי הוא 2.2-2.5 מ\"מ.", null)).toEqual({ before: "team_pass", after: "answered", passLines: 0, transferClaim: false });
    expect(teamPassVerdict(pass, `העובי הוא 2.2-2.5 מ"מ. ${HAND}`, { reason: "ai_handoff:x" })).toEqual({ before: "team_pass", after: "handoff", passLines: 0, transferClaim: false });
    // A v2 reply that still passes it on, with or without a hand-over behind it.
    expect(teamPassVerdict(pass, "העברתי את זה לצוות, והתשובה תגיע כאן בצ'אט.", null)).toEqual({ before: "team_pass", after: "answered", passLines: 1, transferClaim: true });
    expect(teamPassVerdict(pass, "נציג מהצוות ימשיך איתך כאן.", null).transferClaim).toBe(true);
    expect(teamPassVerdict([], null, null)).toEqual({ before: "nothing", after: "silent", passLines: 0, transferClaim: false });
    expect(teamPassVerdict(["AI Bot: מעבירים אותך לנציג אנושי שימשיך לטפל בבקשה."], HAND, { reason: "x" }).before).toBe("handoff");
  });
});

describe("★ pinned turns (2026-11-29: 8 pinned audit turns planned 0, all in conversations closed since)", () => {
  const pinDb = (convs: any[], msgs: any[]) => {
    const calls: any = { conv: [] };
    return {
      calls,
      aIAgent: { findFirst: async () => ({ id: "noa" }) },
      conversation: { findMany: async (a: any) => { calls.conv.push(a); const ids = a.where?.id?.in; return convs.filter((c) => !ids || ids.includes(c.id)); } },
      message: {
        findMany: async (a: any) => (a.where?.id?.in ? msgs.filter((m) => a.where.id.in.includes(m.id)) : msgs.filter((m) => m.conversationId === a.where.conversationId)),
        findFirst: async () => null,
      },
      conversationHandover: { findMany: async () => [] },
    };
  };
  it("★ a pin takes its conversation whatever its status, also one that began in imported history; test and sandbox stay out", async () => {
    const d = pinDb([{ id: "c1", assignedAiAgentId: "a", status: "CLOSED" }], [{ id: "m1", tenantId: "t1", conversationId: "c1", direction: "INBOUND", body: "ומתי נפתח?", createdAt: at(1) }]);
    const plan = await planReplay(parseArgs(["--turns", "m1"]), d);
    expect(d.calls.conv[0].where).toMatchObject({ isTest: false, origin: { in: ["LIVE", "HISTORICAL_IMPORT"] }, NOT: { customerExternalId: { startsWith: "sandbox:" } } });
    expect(d.calls.conv[0].where.status).toBeUndefined();
    expect([...plan.values()].flat().map((t) => t.messageId)).toEqual(["m1"]);
  });
  it("a sampled run stays on live conversations only", async () => {
    const d = pinDb([], []);
    await planReplay(parseArgs(["--tenants", "t1"]), d);
    expect(d.calls.conv[0].where.origin).toBe("LIVE");
  });
  it("★ every pin that does not run is named with its own reason, never its text", async () => {
    const d = {
      message: { findMany: async () => [
        { id: "m1", conversationId: "c1", direction: "OUTBOUND", body: "x", origin: "LIVE" },
        { id: "m2", conversationId: "c2", direction: "INBOUND", body: " ", origin: "LIVE" },
        { id: "m3", conversationId: "c3", direction: "INBOUND", body: "שלום", origin: "LIVE" },
        { id: "m4", conversationId: "c4", direction: "INBOUND", body: "שלום", origin: "HISTORICAL_IMPORT" },
        { id: "m5", conversationId: "c5", direction: "INBOUND", body: "שלום", origin: "LIVE" },
      ] },
      conversation: { findMany: async () => [{ id: "c3", isTest: true, origin: "LIVE", status: "CLOSED" }, { id: "c5", isTest: false, origin: "LIVE", status: "OPEN", customerExternalId: "sandbox:x" }] },
    };
    const why = await pinnedDropReasons(d, ["m1", "m2", "m3", "m4", "m5", "m6"]);
    expect(Object.fromEntries(why)).toEqual({ m1: "not_inbound", m2: "no_text", m3: "conversation_test, closed", m4: "message_historical_import", m5: "conversation_sandbox, open", m6: "not_a_message" });
    expect(JSON.stringify(Object.fromEntries(why))).not.toContain("שלום");
  });
});

describe("★ the report shows fix A's look before a hand-over", () => {
  it("wider, what it read, what was new, the words", () => {
    expect(lookLine({ wider: true, knowledge: true, products: false, found: 1, read: 2, titles: ["שעות פעילות"], query: "מה הכתובת ומתי נפתח?" }))
      .toBe("- v3 look before hand-over: wider; knowledge; found 1 new [שעות פעילות]; query: מה הכתובת ומתי נפתח?");
    expect(lookLine({ wider: true, knowledge: true, products: true, found: 0, read: 3, titles: [], query: "q" }))
      .toBe("- v3 look before hand-over: wider; knowledge + store; nothing new (3 read, all already given): the hand-over stands; query: q");
    expect(lookLine({ knowledge: true, found: 0, read: 0, query: "q" })).toContain("first; knowledge; nothing new: the hand-over stands");
  });
});

describe("the report shows whether a shipping ask read the store's rates", () => {
  it("read, or not readable", () => {
    expect(shippingLine({ rates: true })).toBe("- v3 shipping ask: store rates read");
    expect(shippingLine({ rates: false })).toBe("- v3 shipping ask: store rates not readable: free threshold and checkout fact only");
  });
});

describe("★ a pin on a system row replays the customer's message before it (2026-11-29: all eight audit pins skipped as no_text)", () => {
  it("steps back to the last inbound with text within two minutes; a text pin and a far one stay", async () => {
    const t = new Date("2026-11-26T08:38:08Z").getTime();
    const msgs = [
      { id: "sys1", direction: "INBOUND", body: "", messageType: "system", createdAt: new Date(t + 10_000) },
      { id: "txt1", direction: "INBOUND", body: "x", messageType: "text", createdAt: new Date(t) },
      { id: "txt2", direction: "INBOUND", body: "y", messageType: "text", createdAt: new Date(t) },
      { id: "sys2", direction: "INBOUND", body: "", messageType: "system", createdAt: new Date(t + 10_000) },
    ];
    const db = {
      message: {
        findMany: async ({ where }: any) => msgs.filter((m) => where.id.in.includes(m.id)),
        findFirst: async ({ where }: any) => (where.conversationId === "c1" && where.id.not === "sys1" ? { id: "txt1" } : null),
      },
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const out = await stepBackFromSystemPins(db, [{ id: "sys1", tenantId: "T", conversationId: "c1" }, { id: "txt2", tenantId: "T", conversationId: "c2" }, { id: "sys2", tenantId: "T", conversationId: "c9" }]);
    expect(out.map((r) => r.id)).toEqual(["txt1", "txt2", "sys2"]);
    expect(String(warn.mock.calls[0]?.[0])).toContain("pin sys1 is a system row with no text: replaying txt1");
    warn.mockRestore();
  });
});

describe("★ the per-turn courier line (2026-11-30: Teva's misses could not be explained from the report)", () => {
  it("prints the courier and gate fields, and says none when absent", async () => {
    const { courierLine } = await import("../scripts/replay-v2");
    expect(courierLine({ courierPrefetch: { ok: true, ms: 412 }, courierStuck: "went_wrong", respondWithTools: 1, saysHandlingNeeded: true, inboundCount: 3 }))
      .toBe("- v3 courier: prefetch ok 412ms; stuck went_wrong; respond beside tools 1; says handling needed yes; inbound rows 3");
    expect(courierLine({})).toBe("- v3 courier: prefetch none; stuck none; respond beside tools 0; says handling needed no; inbound rows ?");
  });
});
