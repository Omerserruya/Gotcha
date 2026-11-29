/**
 * ★ Command Center live actions (item 6), through the real routes:
 *   - a proposal tool's block streams as "action", is saved with its input, and GET returns it without the input
 *   - POST .../actions/:actionId: owner only (404), the kind's permission (403), decline 200, confirm 200 done or failed
 *   - two confirms at once execute ONCE (compare-and-set on the blocks JSON); a repeat answers the current block
 *   - decline after confirm and confirm after decline: 409 action_decided; past 24 h: 410 action_expired (saved expired)
 *   - reply_to_customer: the edited text is what is sent, as the user's own token; window_closed / conversation_closed / send_failed as 422
 *   - a destructive kind needs its confirm word (422 confirm_mismatch)
 *   - a connect block has nothing to decide (400)
 *   - learn_from_replies: no runner fails "learning_unavailable"; a runner answers 202 and the end is an "action" event on its run
 *   - every executed action writes its audit row
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import express from "express";
import request from "supertest";

const H = vi.hoisted(() => ({
  threads: [] as any[], messages: [] as any[], kv: new Map<string, any>(),
  script: [] as Array<(p: any) => AsyncGenerator<any>>,
  user: "u1", role: "ADMIN", perms: new Set<string>(),
  agents: [] as any[], convs: [] as any[], channelAccounts: [] as any[], tenantInts: [] as any[], connectFails: false, audits: [] as any[], docs: [] as any[], processed: [] as string[],
  fetches: [] as Array<{ url: string; init: any }>,
  fetchReply: null as null | ((url: string, init: any) => { status: number; body: any }),
  n: 0,
}));

const clone = (x: any) => (x === undefined ? x : JSON.parse(JSON.stringify(x)));

vi.mock("@chatcenter/shared", async (importOriginal) => {
  const actual: any = await importOriginal();
  const kv = H.kv;
  const redis = {
    rpush: async (k: string, v: string) => { const l = kv.get(k) ?? []; l.push(v); kv.set(k, l); return l.length; },
    lrange: async (k: string, a: number, b: number) => { const l = kv.get(k) ?? []; return l.slice(a, b === -1 ? undefined : b + 1); },
    llen: async (k: string) => (kv.get(k) ?? []).length,
    set: async (k: string, v: string, ...args: any[]) => { if (args.includes("NX") && kv.has(k)) return null; kv.set(k, v); return "OK"; },
    get: async (k: string) => kv.get(k) ?? null,
    del: async (k: string) => { kv.delete(k); return 1; },
    hset: async (k: string, a: any, b?: any) => { const h = kv.get(k) ?? {}; if (typeof a === "string") h[a] = b; else Object.assign(h, a); kv.set(k, h); return 1; },
    hgetall: async (k: string) => kv.get(k) ?? {},
    expire: async () => 1,
    incr: async (k: string) => { const n = (kv.get(k) ?? 0) + 1; kv.set(k, n); return n; },
  };
  const tick = () => new Promise((r) => setTimeout(r, 1));
  const t = { findFirst: async () => null, findMany: async () => [], findUnique: async () => null, count: async () => 0 };
  return {
    ...actual,
    getRedis: () => redis,
    getInternalServiceKey: () => "internal-key",
    assertAiAllowed: async () => ({ allowed: true }),
    authenticate: (req: any, _r: any, next: any) => { req.user = { userId: H.user, role: H.role, tenantId: "T" }; req.tenantId = "T"; next(); },
    resolveTenant: (_q: any, _r: any, next: any) => next(),
    requireActiveTenant: () => (_q: any, _r: any, next: any) => next(),
    requirePermissionOrRole: () => (_q: any, _r: any, next: any) => next(),
    viewerOf: () => ({ userId: H.user, role: "ADMIN" }),
    hasPermission: async (_p: any, key: string) => H.perms.has(key),
    prisma: {
      inboundExclusion: { findMany: async () => [] },
      assistantThread: {
        create: async (a: any) => { const r = { id: `thr_${++H.n}`, title: null, titleSource: null, createdAt: new Date(), updatedAt: new Date(), lastMessageAt: null, archivedAt: null, ...a.data }; H.threads.push(r); return r; },
        findFirst: async (a: any) => H.threads.find((r) => r.id === a.where.id && r.tenantId === a.where.tenantId && r.userId === a.where.userId) ?? null,
        update: async (a: any) => { const r = H.threads.find((x) => x.id === a.where.id); Object.assign(r, a.data); return r; },
        updateMany: async () => ({ count: 0 }),
      },
      assistantMessage: {
        create: async (a: any) => { const r = { id: `msg_${++H.n}`, steps: [], suggestions: [], blocks: [], createdAt: new Date(), ...a.data }; H.messages.push(r); return r; },
        update: async (a: any) => { const r = H.messages.find((x) => x.id === a.where.id); Object.assign(r, a.data); return r; },
        findFirst: async (a: any) => { await tick(); const r = H.messages.find((m) => m.id === a.where.id && (!a.where.threadId || m.threadId === a.where.threadId) && (!a.where.role || m.role === a.where.role)); return r ? clone(r) : null; },
        findUnique: async (a: any) => { await tick(); const r = H.messages.find((m) => m.id === a.where.id); return r ? clone(r) : null; },
        findMany: async (a: any) => H.messages.filter((m) => m.threadId === a.where.threadId).map(clone),
        // The compare-and-set: written only while the blocks are exactly what was read.
        updateMany: async (a: any) => {
          await tick();
          const r = H.messages.find((m) => m.id === a.where.id);
          if (!r || JSON.stringify(r.blocks) !== JSON.stringify(a.where.blocks.equals)) return { count: 0 };
          r.blocks = clone(a.data.blocks);
          return { count: 1 };
        },
      },
      systemAgentMessage: { deleteMany: async () => ({ count: 0 }) },
      user: { findUnique: async () => ({ name: "Omer", email: "o@x", role: "ADMIN", locale: null }) },
      tenant: { findUnique: async () => ({ name: "Lumiere", defaultLocale: "en" }) },
      aIAgent: {
        findMany: async () => H.agents.map(clone),
        findFirst: async (a: any) => clone(H.agents.find((x) => x.id === a.where.id && a.where.tenantId === "T")) ?? null,
        updateMany: async (a: any) => { const r = H.agents.find((x) => x.id === a.where.id); if (r) r.customGuardrails = a.data.customGuardrails; return { count: r ? 1 : 0 }; },
      },
      knowledgeBase: { findMany: async () => [{ id: "kb1", name: "Main" }], findFirst: async (a: any) => (a.where.id === "kb1" ? { id: "kb1" } : null) },
      knowledgeDocument: { create: async (a: any) => { const d = { id: `doc_${++H.n}`, ...a.data }; H.docs.push(d); return { id: d.id }; } },
      conversation: { ...t, findFirst: async (a: any) => clone(H.convs.find((c) => c.id === a.where.id && c.tenantId === a.where.tenantId)) ?? null },
      auditLog: { create: async (a: any) => { H.audits.push(a.data); return {}; } },
      integrationCatalog: { findFirst: async (a: any) => (a.where.slug === "hubspot" ? { id: "ic1", slug: "hubspot", name: "HubSpot" } : null) },
      tenantIntegration: {
        ...t,
        findMany: async (a: any) => { if (H.connectFails) throw new Error("db down"); return H.tenantInts.filter((x) => x.tenantId === a.where.tenantId && x.status === a.where.status && a.where.integration.slug.in.includes(x.integration.slug)).map((x) => ({ id: x.id, integration: { slug: x.integration.slug } })); },
      },
      channelAccount: {
        findMany: async (a: any) => { if (H.connectFails) throw new Error("db down"); return H.channelAccounts.filter((x) => x.tenantId === a.where.tenantId && x.isActive === a.where.isActive && x.connectionStatus === a.where.connectionStatus && a.where.channel.in.includes(x.channel)).map((x) => ({ id: x.id, channel: x.channel })); },
      },
      message: t, contact: t, tenantTool: t, approvalRequest: t, conversationIntelligence: t, unansweredQuestion: t,
    },
  };
});
vi.mock("../services/agent-memory.service", () => ({
  appendToMemory: async () => undefined, getSessionMemory: async () => [], memoryToChatMessages: () => [], sanitizeHistoryForLLM: (x: any) => x,
}));
vi.mock("../services/embedding.service", () => ({ processDocument: async (id: string) => { H.processed.push(id); } }));
vi.mock("../services/ai.service", async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    streamResponse: () => { const next = H.script.shift(); return next ? next({}) : (async function* () { yield { done: true, content: "", toolCalls: [], usage: {} }; })(); },
    generateResponse: async () => ({ content: "Title", usage: {} }),
  };
});

import router from "../routes/assistant-threads";
import { registerActionKind, unregisterActionKind, standardBlock } from "../services/command-center/action-registry";
import { setLearningRunner } from "../services/learning/learning-port";

const app = () => { const a = express(); a.use(express.json()); a.use("/api/assistant", router); return a; };
const sse = (r: request.Test) => r.buffer(true).parse((res, cb) => { let d = ""; res.on("data", (c: Buffer) => { d += c.toString(); }); res.on("end", () => cb(null, d)); });
function events(body: string) {
  return body.split("\n\n").filter((b) => b.startsWith("id:")).map((b) => ({ event: /^event: (.*)$/m.exec(b)![1]!, data: JSON.parse(/^data: (.*)$/m.exec(b)![1]!) }));
}
const tool = (name: string, args: any = {}) => async function* () { yield { done: true, content: "", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 }, toolCalls: [{ id: `tc_${name}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] }; };
const say = (text: string) => async function* () { yield { contentDelta: text }; yield { done: true, content: text, toolCalls: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }; };

/** A thread of `owner` with one finished answer holding these blocks. */
function seed(blocks: any[], opts: { owner?: string; createdAt?: Date } = {}) {
  const th = { id: `thr_${++H.n}`, tenantId: "T", userId: opts.owner ?? "u1", title: "x", titleSource: "auto", scope: { range: "last_7", channels: "all" }, createdAt: new Date(), updatedAt: new Date(), lastMessageAt: null, archivedAt: null };
  H.threads.push(th);
  const m = { id: `msg_${++H.n}`, threadId: th.id, tenantId: "T", role: "assistant", text: "", status: "done", steps: [], suggestions: [], sources: [], blocks: clone(blocks), createdAt: opts.createdAt ?? new Date(), runId: null };
  H.messages.push(m);
  return { th, m };
}
const proposed = (kind: string, presentation: string, input: any, extra: any = {}) => ({ type: "action", actionId: `act_${kind}`, kind, presentation, summary: `do ${kind}`, details: extra.details ?? {}, state: "proposed", input, ...extra });
const decide = (th: any, m: any, actionId: string, body: any) => request(app()).post(`/api/assistant/threads/${th.id}/messages/${m.id}/actions/${actionId}`).set("Authorization", "Bearer user-token").send(body);
const blockOf = (m: any, actionId: string) => H.messages.find((x) => x.id === m.id).blocks.find((b: any) => b.actionId === actionId);

let executed = 0;
beforeEach(() => {
  H.threads = []; H.messages = []; H.kv.clear(); H.script = []; H.user = "u1"; H.role = "ADMIN"; H.perms = new Set();
  H.agents = [{ id: "ag1", name: "Dana", customGuardrails: ["Be kind"] }];
  H.convs = [{ id: "c1", tenantId: "T", channel: "WHATSAPP", status: "OPEN", customerName: "Noa", customerExternalId: "972" }];
  H.audits = []; H.docs = []; H.channelAccounts = []; H.tenantInts = []; H.connectFails = false; H.processed = []; H.fetches = []; H.fetchReply = null; H.n = 0;
  executed = 0;
  setLearningRunner(null);
  vi.stubGlobal("fetch", async (url: string, init: any) => {
    H.fetches.push({ url, init });
    const r = H.fetchReply ? H.fetchReply(url, init) : { status: 201, body: { data: { id: "m_sent" } } };
    return { ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.body } as any;
  });
  registerActionKind({
    kind: "test_count", presentation: "write", permission: { permission: null, roles: ["ADMIN"] }, tool: null,
    validate: async () => ({ input: {}, details: {}, summary: "count" }), toBlock: standardBlock("test_count", "write"),
    execute: async () => { executed++; await new Promise((r) => setTimeout(r, 5)); return { state: "done", result: { targetType: "test", targetId: "t1", label: "T", linkPath: "/t1" } }; },
  });
  registerActionKind({
    kind: "test_destroy", presentation: "destructive", permission: { permission: null, roles: ["ADMIN"] }, tool: null,
    validate: async () => ({ input: {}, details: {}, summary: "destroy", confirmWord: "DELETE" }), toBlock: standardBlock("test_destroy", "destructive"),
    execute: async () => { executed++; return { state: "done", result: { targetType: "test", targetId: "t2", label: "Gone", linkPath: "/t2" } }; },
  });
});
afterEach(() => { unregisterActionKind("test_count"); unregisterActionKind("test_destroy"); vi.unstubAllGlobals(); });

describe("★ a proposal in the answer", () => {
  it("streams as an action event, is saved with its input, and GET returns it without the input", async () => {
    const th = (await request(app()).post("/api/assistant/threads").send({})).body.data;
    H.script = [tool("propose_add_rule", { rule: "Never promise delivery dates" }), say("I prepared it.")];
    const r = await sse(request(app()).post(`/api/assistant/threads/${th.id}/messages`).send({ text: "teach Dana to never promise delivery dates" }));
    const ev = events(r.body).find((e) => e.event === "action")!;
    expect(ev.data.block).toMatchObject({
      type: "action", kind: "add_rule", presentation: "write", state: "proposed", summary: "Add a rule for Dana",
      details: { target: { type: "rule", id: "ag1", label: "Dana" }, before: null, after: [{ key: "rule", label: "Rule", value: "Never promise delivery dates" }] },
    });
    expect(ev.data.block.input).toBeUndefined();
    const saved = H.messages.find((m) => m.role === "assistant");
    expect(saved.blocks[0].input).toEqual({ aiAgentId: "ag1", rule: "Never promise delivery dates" });
    expect(H.agents[0].customGuardrails).toEqual(["Be kind"]); // nothing written by a proposal
    const v = (await request(app()).get(`/api/assistant/threads/${th.id}`)).body.data;
    const b = v.messages[1].blocks[0];
    expect(b.state).toBe("proposed");
    expect(b.input).toBeUndefined();
  });

  it("a tool for a kind the caller may not confirm is not offered (and refused if named)", async () => {
    H.role = "AGENT";
    const th = (await request(app()).post("/api/assistant/threads").send({})).body.data;
    H.script = [tool("propose_add_rule", { rule: "x" }), say("ok")];
    const r = await sse(request(app()).post(`/api/assistant/threads/${th.id}/messages`).send({ text: "add a rule" }));
    expect(events(r.body).some((e) => e.event === "action")).toBe(false);
    expect(H.messages.find((m) => m.role === "assistant").blocks).toEqual([]);
  });
});

describe("★ the confirm route", () => {
  it("add_rule: confirm writes the rule through the guardrails path, 200 done, audited; GET shows done", async () => {
    const { th, m } = seed([proposed("add_rule", "write", { aiAgentId: "ag1", rule: "Never promise dates" })]);
    const r = await decide(th, m, "act_add_rule", { decision: "confirm" });
    expect(r.status).toBe(200);
    expect(r.body.block).toMatchObject({ state: "done", result: { targetType: "rule", targetId: "ag1", label: "Dana", linkPath: "/studio/employees/ag1" }, decidedBy: "u1" });
    expect(typeof r.body.block.decidedAt).toBe("string");
    expect(r.body.block.input).toBeUndefined();
    expect(H.agents[0].customGuardrails).toEqual(["Be kind", "Never promise dates"]);
    expect(H.audits).toHaveLength(1);
    expect(H.audits[0]).toMatchObject({ action: "assistant.action.add_rule", actorType: "user", actorId: "u1", targetType: "rule", targetId: "ag1" });
    const v = (await request(app()).get(`/api/assistant/threads/${th.id}`)).body.data;
    expect(v.messages[0].blocks[0].state).toBe("done");
  });

  it("add_rule at the cap fails (200 failed, reason too_many) and writes nothing", async () => {
    H.agents[0].customGuardrails = Array.from({ length: 20 }, (_, i) => `rule ${i}`);
    const { th, m } = seed([proposed("add_rule", "write", { aiAgentId: "ag1", rule: "one more" })]);
    const r = await decide(th, m, "act_add_rule", { decision: "confirm" });
    expect(r.status).toBe(200);
    expect(r.body.block).toMatchObject({ state: "failed", result: { reason: "too_many" } });
    expect(H.agents[0].customGuardrails).toHaveLength(20);
  });

  it("add_knowledge: creates the document and processes it", async () => {
    const { th, m } = seed([proposed("add_knowledge", "write", { knowledgeBaseId: "kb1", title: "Returns", content: "30 days" }, { details: { target: { type: "knowledge_document", id: null, label: "Main" }, before: null, after: [] } })]);
    H.perms.add("ai:knowledge:write");
    H.role = "AGENT";
    const r = await decide(th, m, "act_add_knowledge", { decision: "confirm" });
    expect(r.status).toBe(200);
    expect(H.docs[0]).toMatchObject({ knowledgeBaseId: "kb1", tenantId: "T", title: "Returns", content: "30 days", status: "pending" });
    expect(r.body.block).toMatchObject({ state: "done", result: { targetType: "knowledge_document", targetId: H.docs[0].id, label: "Returns" }, details: { target: { id: H.docs[0].id } } });
    await new Promise((x) => setTimeout(x, 5));
    expect(H.processed).toEqual([H.docs[0].id]);
  });

  it("decline: 200 declined, nothing executed; confirm after it is 409 action_decided; decline again is 200", async () => {
    const { th, m } = seed([proposed("test_count", "write", {})]);
    const d = await decide(th, m, "act_test_count", { decision: "decline" });
    expect(d.status).toBe(200);
    expect(d.body.block).toMatchObject({ state: "declined", decidedBy: "u1" });
    const c = await decide(th, m, "act_test_count", { decision: "confirm" });
    expect(c.status).toBe(409);
    expect(c.body).toMatchObject({ code: "action_decided", block: { state: "declined" } });
    expect((await decide(th, m, "act_test_count", { decision: "decline" })).status).toBe(200);
    expect(executed).toBe(0);
  });

  it("decline after confirm: 409 action_decided; confirm again: 200 with the current block", async () => {
    const { th, m } = seed([proposed("test_count", "write", {})]);
    expect((await decide(th, m, "act_test_count", { decision: "confirm" })).body.block.state).toBe("done");
    const d = await decide(th, m, "act_test_count", { decision: "decline" });
    expect(d.status).toBe(409);
    expect(d.body).toMatchObject({ code: "action_decided", block: { state: "done" } });
    const again = await decide(th, m, "act_test_count", { decision: "confirm" });
    expect(again.status).toBe(200);
    expect(again.body.block.state).toBe("done");
    expect(executed).toBe(1);
  });

  it("★ two confirms at once execute once: the second answers 200 with the current block", async () => {
    const { th, m } = seed([proposed("test_count", "write", {}), proposed("test_destroy", "destructive", {}, { confirmWord: "DELETE" })]);
    const [a, b] = await Promise.all([decide(th, m, "act_test_count", { decision: "confirm" }), decide(th, m, "act_test_count", { decision: "confirm" })]);
    expect(executed).toBe(1);
    expect([a.status, b.status]).toEqual([200, 200]);
    const states = [a.body.block.state, b.body.block.state].sort();
    expect(states[0]).toBe("done");
    expect(["done", "running"]).toContain(states[1]);
    expect(blockOf(m, "act_test_count").state).toBe("done");
    // The other block of the message was never touched.
    expect(blockOf(m, "act_test_destroy").state).toBe("proposed");
  });

  it("a proposal older than 24 h: 410 action_expired, saved expired; GET shows an old proposal as expired", async () => {
    const { th, m } = seed([proposed("test_count", "write", {}), proposed("test_destroy", "destructive", {}, { confirmWord: "DELETE" })], { createdAt: new Date(Date.now() - 25 * 3600_000) });
    const r = await decide(th, m, "act_test_count", { decision: "confirm" });
    expect(r.status).toBe(410);
    expect(r.body).toMatchObject({ code: "action_expired", block: { state: "expired" } });
    expect(blockOf(m, "act_test_count").state).toBe("expired");
    expect((await decide(th, m, "act_test_count", { decision: "decline" })).status).toBe(410);
    const v = (await request(app()).get(`/api/assistant/threads/${th.id}`)).body.data;
    expect(v.messages[0].blocks.map((b: any) => b.state)).toEqual(["expired", "expired"]);
    expect(executed).toBe(0);
  });

  it("owner only: another user's thread is 404; a missing action is 404", async () => {
    const { th, m } = seed([proposed("test_count", "write", {})], { owner: "u2" });
    const r = await decide(th, m, "act_test_count", { decision: "confirm" });
    expect(r.status).toBe(404);
    expect(r.body.code).toBe("THREAD_NOT_FOUND");
    const own = seed([proposed("test_count", "write", {})]);
    expect((await decide(own.th, own.m, "act_nope", { decision: "confirm" })).body.code).toBe("ACTION_NOT_FOUND");
    expect(executed).toBe(0);
  });

  it("the kind's own permission: 403 in the existing shape, nothing decided", async () => {
    H.role = "AGENT";
    const { th, m } = seed([
      proposed("add_rule", "write", { aiAgentId: "ag1", rule: "x" }),
      proposed("learn_from_replies", "write", { from: "2026-11-01", to: "2026-11-07" }),
      proposed("reply_to_customer", "reply", { conversationId: "c1", text: "hi" }),
    ]);
    const r = await decide(th, m, "act_add_rule", { decision: "confirm" });
    expect(r.status).toBe(403);
    expect(r.body).toEqual({ error: "Permission denied", code: "PERMISSION_DENIED", permissions: ["ai:employees:update"] });
    const l = await decide(th, m, "act_learn_from_replies", { decision: "decline" });
    expect(l.status).toBe(403);
    expect(l.body).toMatchObject({ code: "PERMISSION_DENIED", permissions: [], roles: ["ADMIN"] });
    expect((await decide(th, m, "act_reply_to_customer", { decision: "confirm" })).body.permissions).toEqual(["conversation:messages:reply"]);
    // The permission alone is enough, without the role.
    H.perms.add("ai:employees:update");
    expect((await decide(th, m, "act_add_rule", { decision: "confirm" })).status).toBe(200);
    expect(blockOf(m, "act_learn_from_replies").state).toBe("proposed");
  });

  it("a destructive kind: the confirm word must match (422 confirm_mismatch), then it runs", async () => {
    const { th, m } = seed([proposed("test_destroy", "destructive", {}, { confirmWord: "DELETE" })]);
    const bad = await decide(th, m, "act_test_destroy", { decision: "confirm", confirmText: "delete" });
    expect(bad.status).toBe(422);
    expect(bad.body.code).toBe("confirm_mismatch");
    expect((await decide(th, m, "act_test_destroy", { decision: "confirm" })).status).toBe(422);
    expect(blockOf(m, "act_test_destroy").state).toBe("proposed");
    const ok = await decide(th, m, "act_test_destroy", { decision: "confirm", confirmText: "DELETE" });
    expect(ok.status).toBe(200);
    expect(ok.body.block).toMatchObject({ state: "done", confirmWord: "DELETE" });
    expect(executed).toBe(1);
  });

  it("a connect block has nothing to decide: 400, it stays proposed", async () => {
    const { th, m } = seed([proposed("connect_channel", "connect", null)]);
    const r = await decide(th, m, "act_connect_channel", { decision: "confirm" });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe("action_not_decidable");
    expect(blockOf(m, "act_connect_channel").state).toBe("proposed");
  });

  it("an invalid decision is 400", async () => {
    const { th, m } = seed([proposed("test_count", "write", {})]);
    expect((await decide(th, m, "act_test_count", { decision: "maybe" })).status).toBe(400);
  });
});

describe("★ reply_to_customer", () => {
  const replyBlock = () => proposed("reply_to_customer", "reply", { conversationId: "c1", text: "Hi Noa" }, { details: { conversationId: "c1", customerName: "Noa", channel: "WHATSAPP", text: "Hi Noa", conversationPath: "/inbox?c=c1" } });

  it("the edited text is sent as the user's own reply, with their token; the block keeps the sent text", async () => {
    const { th, m } = seed([replyBlock()]);
    const r = await decide(th, m, "act_reply_to_customer", { decision: "confirm", text: "Hi Noa, it ships today" });
    expect(r.status).toBe(200);
    expect(r.body.block).toMatchObject({ state: "done", result: { targetType: "message", targetId: "m_sent", label: "Noa", linkPath: "/inbox?c=c1" }, details: { text: "Hi Noa, it ships today" } });
    expect(H.fetches).toHaveLength(1);
    expect(H.fetches[0]!.url).toMatch(/\/api\/conversations\/c1\/messages$/);
    expect(H.fetches[0]!.init.headers.Authorization).toBe("Bearer user-token");
    expect(JSON.parse(H.fetches[0]!.init.body)).toEqual({ body: "Hi Noa, it ships today" });
    expect(H.audits[0]).toMatchObject({ action: "assistant.action.reply_to_customer", targetType: "message", targetId: "m_sent" });
  });

  it("text over 4000 is 400; nothing sent", async () => {
    const { th, m } = seed([replyBlock()]);
    const r = await decide(th, m, "act_reply_to_customer", { decision: "confirm", text: "x".repeat(4001) });
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ code: "TEXT_TOO_LONG", max: 4000 });
    expect(H.fetches).toHaveLength(0);
  });

  it("the window closed (409 TEMPLATE_REQUIRED from the inbox): 422 reply_unsendable window_closed, block failed", async () => {
    H.fetchReply = () => ({ status: 409, body: { code: "TEMPLATE_REQUIRED" } });
    const { th, m } = seed([replyBlock()]);
    const r = await decide(th, m, "act_reply_to_customer", { decision: "confirm" });
    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({ code: "reply_unsendable", reason: "window_closed", block: { state: "failed", result: { reason: "window_closed" } } });
    expect(blockOf(m, "act_reply_to_customer").state).toBe("failed");
  });

  it("a closed conversation: 422 conversation_closed, nothing sent", async () => {
    H.convs[0].status = "CLOSED";
    const { th, m } = seed([replyBlock()]);
    const r = await decide(th, m, "act_reply_to_customer", { decision: "confirm" });
    expect(r.status).toBe(422);
    expect(r.body.reason).toBe("conversation_closed");
    expect(H.fetches).toHaveLength(0);
  });

  it("any other refusal: 422 send_failed", async () => {
    H.fetchReply = () => ({ status: 500, body: {} });
    const { th, m } = seed([replyBlock()]);
    const r = await decide(th, m, "act_reply_to_customer", { decision: "confirm" });
    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({ reason: "send_failed", block: { result: { reason: "send_failed" } } });
  });

  it("a conversation the user cannot see (or another tenant's): 404, the block stays proposed", async () => {
    H.convs[0].tenantId = "OTHER";
    const { th, m } = seed([replyBlock()]);
    const r = await decide(th, m, "act_reply_to_customer", { decision: "confirm" });
    expect(r.status).toBe(404);
    expect(r.body.code).toBe("CONVERSATION_NOT_FOUND");
    expect(blockOf(m, "act_reply_to_customer").state).toBe("proposed");
    expect(H.fetches).toHaveLength(0);
  });
});

describe("★ learn_from_replies (async)", () => {
  const learnBlock = () => proposed("learn_from_replies", "write", { from: "2026-11-01", to: "2026-11-07" });

  it("no runner: 200 failed with learning_unavailable", async () => {
    const { th, m } = seed([learnBlock()]);
    const r = await decide(th, m, "act_learn_from_replies", { decision: "confirm" });
    expect(r.status).toBe(200);
    expect(r.body.block).toMatchObject({ state: "failed", result: { reason: "learning_unavailable" } });
    expect(H.audits[0]).toMatchObject({ action: "assistant.action.learn_from_replies" });
  });

  it("a runner: 202 { block running, runId }; its end updates the block and is an action event on the run's stream", async () => {
    let finish!: (o: any) => void;
    const calls: any[] = [];
    setLearningRunner(async (args) => { calls.push(args); return { runId: "lr_1", done: new Promise((ok) => { finish = ok; }) }; });
    const { th, m } = seed([learnBlock()]);
    const r = await decide(th, m, "act_learn_from_replies", { decision: "confirm" });
    expect(r.status).toBe(202);
    expect(r.body).toMatchObject({ runId: "lr_1", block: { state: "running", runId: "lr_1" } });
    expect(calls[0]).toMatchObject({ tenantId: "T", trigger: "command_center", requestedByUserId: "u1", aiAgentId: null });
    expect(calls[0].dateFrom.toISOString()).toBe("2026-11-01T00:00:00.000Z");
    expect(calls[0].dateTo.toISOString()).toBe("2026-11-07T23:59:59.999Z");
    // A second confirm while it runs: the block as it is, the runner not called again.
    expect((await decide(th, m, "act_learn_from_replies", { decision: "confirm" })).body.block.state).toBe("running");
    expect(calls).toHaveLength(1);

    finish({ runId: "lr_1", status: "done", items: 7, conflicts: 0, duplicates: 1 });
    await new Promise((x) => setTimeout(x, 60));
    expect(blockOf(m, "act_learn_from_replies")).toMatchObject({ state: "done", result: { targetType: "learning_run", targetId: "lr_1", label: "Learning run: 7 items", linkPath: "/studio/learning" } });
    const s = await sse(request(app()).get(`/api/assistant/threads/${th.id}/runs/lr_1/events`));
    const evs = events(s.body);
    const action = evs.find((e) => e.event === "action")!;
    expect(action.data.block).toMatchObject({ actionId: "act_learn_from_replies", state: "done", result: { targetId: "lr_1" } });
    expect(action.data.block.input).toBeUndefined();
    expect(evs[evs.length - 1]!.event).toBe("message.done");
    expect(H.audits.some((a) => a.action === "assistant.action.learn_from_replies" && a.targetId === "lr_1")).toBe(true);
  });

  it("a run that fails: the block fails with its reason", async () => {
    setLearningRunner(async () => ({ runId: "lr_2", done: Promise.resolve({ runId: "lr_2", status: "failed" as const, items: 0, conflicts: 0, duplicates: 0, reason: "no_replies" }) }));
    const { th, m } = seed([learnBlock()]);
    expect((await decide(th, m, "act_learn_from_replies", { decision: "confirm" })).status).toBe(202);
    await new Promise((x) => setTimeout(x, 60));
    expect(blockOf(m, "act_learn_from_replies")).toMatchObject({ state: "failed", result: { reason: "no_replies" } });
  });
});

describe("★ connect blocks settle when the target is connected (read of the thread)", () => {
  const channelBlock = () => proposed("connect_channel", "connect", null, { actionId: "act_ch", details: { target: { type: "channel", slug: "whatsapp", label: "WhatsApp" }, connectPath: "/settings/channels?panel=whatsapp&view=connect" } });
  const intBlock = () => proposed("connect_integration", "connect", null, { actionId: "act_int", details: { target: { type: "integration", slug: "hubspot", label: "HubSpot" }, connectPath: "/settings/systems" } });
  const view = async (th: any) => (await request(app()).get(`/api/assistant/threads/${th.id}`)).body.data.messages[0].blocks;

  it("not connected: both stay proposed, nothing written", async () => {
    // Connected elsewhere only: another tenant's account, an inactive one, a disconnected integration.
    H.channelAccounts = [{ id: "ca_x", tenantId: "OTHER", channel: "WHATSAPP", isActive: true, connectionStatus: "CONNECTED" }, { id: "ca_y", tenantId: "T", channel: "WHATSAPP", isActive: false, connectionStatus: "CONNECTED" }];
    H.tenantInts = [{ id: "ti_x", tenantId: "T", status: "ERROR", integration: { slug: "hubspot" } }];
    const { th, m } = seed([channelBlock(), intBlock()]);
    expect((await view(th)).map((b: any) => b.state)).toEqual(["proposed", "proposed"]);
    expect(blockOf(m, "act_ch").state).toBe("proposed");
    expect(blockOf(m, "act_int").state).toBe("proposed");
  });

  it("connected: saved done with the target's result, decidedBy null and decidedAt now", async () => {
    H.channelAccounts = [{ id: "ca_1", tenantId: "T", channel: "WHATSAPP", isActive: true, connectionStatus: "CONNECTED" }];
    H.tenantInts = [{ id: "ti_1", tenantId: "T", status: "CONNECTED", integration: { slug: "hubspot" } }];
    const { th, m } = seed([channelBlock(), intBlock(), proposed("test_count", "write", {})]);
    const before = Date.now();
    const blocks = await view(th);
    expect(blocks[0]).toMatchObject({ state: "done", decidedBy: null, result: { targetType: "channel", targetId: "ca_1", label: "WhatsApp", linkPath: "/settings/channels?panel=whatsapp&view=connect" } });
    expect(blocks[1]).toMatchObject({ state: "done", decidedBy: null, result: { targetType: "integration", targetId: "ti_1", label: "HubSpot", linkPath: "/settings/systems" } });
    expect(Date.parse(blocks[0].decidedAt)).toBeGreaterThanOrEqual(before - 5);
    expect(blocks[0].input).toBeUndefined();
    expect(blocks[2].state).toBe("proposed");
    expect(blockOf(m, "act_ch").state).toBe("done");
    expect(blockOf(m, "act_int").state).toBe("done");
    expect(blockOf(m, "act_test_count").state).toBe("proposed");
  });

  it("a failed check leaves the blocks as they are, and the thread still reads", async () => {
    H.connectFails = true;
    const { th, m } = seed([channelBlock()]);
    const r = await request(app()).get(`/api/assistant/threads/${th.id}`);
    expect(r.status).toBe(200);
    expect(r.body.data.messages[0].blocks[0].state).toBe("proposed");
    expect(blockOf(m, "act_ch").state).toBe("proposed");
  });
});

describe("★ set_business_hours: the user's own permission, checked here and by the auth service", () => {
  const hours = { enabled: true, timezone: "Asia/Jerusalem", schedule: { sunday: { enabled: true, open: "09:00", close: "18:00" }, monday: { enabled: true, open: "09:00", close: "18:00" }, tuesday: { enabled: true, open: "09:00", close: "18:00" }, wednesday: { enabled: true, open: "09:00", close: "18:00" }, thursday: { enabled: true, open: "09:00", close: "18:00" }, friday: { enabled: false }, saturday: { enabled: false } } };
  const hoursBlock = () => proposed("set_business_hours", "write", { days: { friday: { enabled: true, open: "09:00", close: "13:00" } }, timezone: null }, { details: { target: { type: "business_hours", id: null, label: "Business hours" }, before: [], after: [] } });
  const authReplies = (put: number) => { H.fetchReply = (_u, init) => (init?.method === "PUT" ? { status: put, body: {} } : { status: 200, body: hours }); };

  it("without settings:workspace:update: 403 in the existing shape before any call (ai:employees:update is not enough)", async () => {
    H.role = "AGENT";
    H.perms = new Set(["ai:employees:update"]);
    const { th, m } = seed([hoursBlock()]);
    const r = await decide(th, m, "act_set_business_hours", { decision: "confirm" });
    expect(r.status).toBe(403);
    expect(r.body).toEqual({ error: "Permission denied", code: "PERMISSION_DENIED", permissions: ["settings:workspace:update"] });
    expect(H.fetches).toHaveLength(0);
    expect(blockOf(m, "act_set_business_hours").state).toBe("proposed");
  });

  it("with the permission: written as the user, with their own token (never the internal key), 200 done", async () => {
    H.role = "AGENT";
    H.perms = new Set(["settings:workspace:update"]);
    authReplies(200);
    const { th, m } = seed([hoursBlock()]);
    const r = await decide(th, m, "act_set_business_hours", { decision: "confirm" });
    expect(r.status).toBe(200);
    expect(r.body.block).toMatchObject({ state: "done", result: { targetType: "business_hours", targetId: "T", linkPath: "/settings/workspace?panel=hours" } });
    expect(H.fetches.map((f) => f.init?.method ?? "GET")).toEqual(["GET", "PUT"]);
    for (const f of H.fetches) {
      expect(f.url).toMatch(/\/api\/agents\/settings\/business-hours$/);
      expect(f.init.headers).toEqual({ Authorization: "Bearer user-token", "Content-Type": "application/json" });
    }
  });

  it("the auth service refuses the write (403 or 401): 403 PERMISSION_DENIED, the block failed with not_permitted, audited", async () => {
    for (const status of [403, 401]) {
      authReplies(status);
      const { th, m } = seed([hoursBlock()]);
      const r = await decide(th, m, "act_set_business_hours", { decision: "confirm" });
      expect(r.status).toBe(403);
      expect(r.body).toMatchObject({ error: "Permission denied", code: "PERMISSION_DENIED", permissions: ["settings:workspace:update"], reason: "not_permitted", block: { state: "failed", result: { reason: "not_permitted" } } });
      expect(blockOf(m, "act_set_business_hours")).toMatchObject({ state: "failed", result: { reason: "not_permitted" } });
    }
    expect(H.audits.filter((a) => a.action === "assistant.action.set_business_hours")).toHaveLength(2);
  });

  it("the proposal tool is not offered to a user without the permission", async () => {
    H.role = "AGENT";
    H.perms = new Set(["ai:employees:update"]);
    authReplies(200);
    const th = (await request(app()).post("/api/assistant/threads").send({})).body.data;
    H.script = [tool("propose_set_business_hours", { days: { friday: "09:00-13:00" } }), say("ok")];
    const r = await sse(request(app()).post(`/api/assistant/threads/${th.id}/messages`).send({ text: "open on friday" }));
    expect(events(r.body).some((e) => e.event === "action")).toBe(false);
    expect(H.fetches).toHaveLength(0);
  });
});
