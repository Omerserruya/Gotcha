/**
 * ★ The Command Center action registry (item 6): every phase 1 kind's
 * validate (what it refuses), toBlock (the exact block) and execute (through
 * its mocked write path), and the tools the model may call to propose them.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const H = vi.hoisted(() => ({
  agents: [] as any[], kbs: [] as any[], docs: [] as any[], processed: [] as string[], convs: [] as any[],
  updates: [] as any[], fetches: [] as Array<{ url: string; init: any }>,
  hours: { enabled: true, timezone: "Asia/Jerusalem", schedule: { sunday: { enabled: true, open: "09:00", close: "18:00" }, monday: { enabled: true, open: "09:00", close: "18:00" }, tuesday: { enabled: true, open: "09:00", close: "18:00" }, wednesday: { enabled: true, open: "09:00", close: "18:00" }, thursday: { enabled: true, open: "09:00", close: "18:00" }, friday: { enabled: false }, saturday: { enabled: false } } } as any,
  putStatus: 200, getStatus: 200, catalog: [] as any[], connected: [] as any[], perms: new Set<string>(),
}));

vi.mock("@chatcenter/shared", async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    getInternalServiceKey: () => "internal-key",
    hasPermission: async (_p: any, k: string) => H.perms.has(k),
    prisma: {
      aIAgent: {
        findMany: async () => H.agents,
        findFirst: async (a: any) => H.agents.find((x) => x.id === a.where.id && a.where.tenantId === "T") ?? null,
        updateMany: async (a: any) => { H.updates.push(a); return { count: 1 }; },
      },
      knowledgeBase: { findMany: async () => H.kbs, findFirst: async (a: any) => H.kbs.find((k) => k.id === a.where.id && a.where.tenantId === "T") ?? null },
      knowledgeDocument: { create: async (a: any) => { H.docs.push(a.data); return { id: "doc1" }; } },
      conversation: { findFirst: async (a: any) => H.convs.find((c) => c.id === a.where.id && c.tenantId === a.where.tenantId && (!a.where.OR || a.where.OR.some((w: any) => w.assignedAgentId === c.assignedAgentId))) ?? null },
      integrationCatalog: { findFirst: async (a: any) => H.catalog.find((c) => c.slug === a.where.slug) ?? null },
      tenantIntegration: { findFirst: async (a: any) => H.connected.find((c) => c.integrationId === a.where.integrationId) ?? null },
    },
  };
});
vi.mock("../services/embedding.service", () => ({ processDocument: async (id: string) => { H.processed.push(id); } }));

import { actionKind, actionKinds, actionKindByTool, allowedActionKinds, publicBlock, publicBlocks, type ExecCtx } from "../services/command-center/action-registry";
import "../services/command-center/action-kinds";
import { parseDay } from "../services/command-center/action-kinds";
import { setLearningRunner } from "../services/learning/learning-port";
import { buildSystemAgentTools, dispatchSystemToolCall } from "../services/system-tools.service";
import { proposalInstruction, ACTION_BUTTON } from "../services/command-center/action-registry";

const ctx = { tenantId: "T", userId: "u1", locale: "en" as const, viewer: { userId: "u1", role: "ADMIN" } as any, authToken: "tok" };
const exec = (kind: string, input: any, block: any = {}, edit: any = {}): ExecCtx => ({ ...ctx, input, block: { type: "action", actionId: "a1", kind, presentation: "write", summary: "", details: block.details ?? {}, state: "running", ...block }, edit, threadId: "th", messageId: "m" });
const must = async (kind: string, args: any, c: any = ctx) => { const p = await actionKind(kind)!.validate(args, c); if ("error" in p) throw new Error(p.error); return p; };
const refuses = async (kind: string, args: any, c: any = ctx) => { const p = await actionKind(kind)!.validate(args, c); return "error" in p ? p.error : null; };

beforeEach(() => {
  H.agents = [{ id: "ag1", name: "Dana", customGuardrails: ["Be kind"] }];
  H.kbs = [{ id: "kb1", name: "Main" }];
  H.docs = []; H.processed = []; H.updates = []; H.fetches = []; H.putStatus = 200; H.getStatus = 200;
  H.convs = [{ id: "c1", tenantId: "T", channel: "WHATSAPP", status: "OPEN", customerName: "Noa", customerExternalId: "972", assignedAgentId: null }];
  H.catalog = [{ id: "ic1", slug: "hubspot", name: "HubSpot", category: "CRM" }, { id: "ic2", slug: "shopify", name: "Shopify", category: "ECOMMERCE" }]; H.connected = []; H.perms = new Set();
  setLearningRunner(null);
  vi.stubGlobal("fetch", async (url: string, init: any) => {
    H.fetches.push({ url, init });
    if (String(url).includes("business-hours")) {
      if (init?.method === "PUT") return { ok: H.putStatus === 200, status: H.putStatus, json: async () => ({}) } as any;
      return { ok: H.getStatus === 200, status: H.getStatus, json: async () => (H.getStatus === 200 ? JSON.parse(JSON.stringify(H.hours)) : {}) } as any;
    }
    return { ok: true, status: 201, json: async () => ({ data: { id: "msg1" } }) } as any;
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("the registry", () => {
  it("holds the phase 1 kinds, each with its presentation, permission and propose tool", () => {
    const k = Object.fromEntries(actionKinds().map((d) => [d.kind, d]));
    expect(Object.keys(k).sort()).toEqual(["add_knowledge", "add_rule", "connect_channel", "connect_integration", "learn_from_replies", "reply_to_customer", "set_business_hours"]);
    expect(k.add_rule!.permission).toEqual({ permission: "ai:employees:update", roles: ["ADMIN"] });
    expect(k.set_business_hours!.permission).toEqual({ permission: "settings:workspace:update", roles: ["ADMIN"] });
    expect(k.add_knowledge!.permission).toEqual({ permission: "ai:knowledge:write", roles: ["ADMIN"] });
    expect(k.reply_to_customer!.permission).toEqual({ permission: "conversation:messages:reply", roles: ["ADMIN"] });
    expect(k.learn_from_replies!.permission).toEqual({ permission: null, roles: ["ADMIN"] });
    expect(k.connect_channel!.permission).toBeNull();
    expect(k.connect_channel!.execute).toBeUndefined();
    expect(k.reply_to_customer!.presentation).toBe("reply");
    expect(k.connect_integration!.presentation).toBe("connect");
    expect(actionKindByTool("propose_add_rule")!.kind).toBe("add_rule");
    for (const d of actionKinds()) expect(d.tool!.description.length).toBeGreaterThan(80);
  });

  it("the kinds offered follow the caller's permissions; the tool surface carries only those", async () => {
    expect((await allowedActionKinds({ userId: "u", tenantId: "T", role: "AGENT" } as any)).sort()).toEqual(["connect_channel", "connect_integration"]);
    H.perms.add("conversation:messages:reply");
    expect(await allowedActionKinds({ userId: "u", tenantId: "T", role: "AGENT" } as any)).toContain("reply_to_customer");
    expect((await allowedActionKinds({ userId: "u", tenantId: "T", role: "ADMIN" } as any))).toHaveLength(7);
    const names = (await buildSystemAgentTools({ tenantId: "T", actionKinds: ["add_rule"] })).map((t: any) => t.function.name);
    expect(names).toContain("propose_add_rule");
    expect(names).toContain("system_top_questions");
    expect(names).not.toContain("propose_reply_to_customer");
    expect((await buildSystemAgentTools({ tenantId: "T" })).map((t: any) => t.function.name).filter((n: string) => n.startsWith("propose_") && n !== "propose_plan")).toEqual([]);
  });

  it("a block leaves the server without its input; an old proposal reads expired (a connect link never expires)", () => {
    const b: any = { type: "action", actionId: "a", kind: "add_rule", presentation: "write", summary: "s", details: {}, state: "proposed", input: { secret: 1 } };
    expect(publicBlock(b)).not.toHaveProperty("input");
    const c: any = { ...b, actionId: "c", presentation: "connect" };
    const old = publicBlocks([b, c, { type: "chart" }], new Date(Date.now() - 25 * 3600_000)) as any[];
    expect(old.map((x) => x.state)).toEqual(["expired", "proposed", undefined]);
    expect((publicBlocks([b], new Date()) as any[])[0].state).toBe("proposed");
  });
});

describe("add_rule", () => {
  it("validate and toBlock: the exact write block", async () => {
    const p = await must("add_rule", { rule: "  Never promise dates " });
    const b = actionKind("add_rule")!.toBlock(p, "act_1");
    expect(b).toEqual({
      type: "action", actionId: "act_1", kind: "add_rule", presentation: "write", summary: "Add a rule for Dana", state: "proposed",
      details: { target: { type: "rule", id: "ag1", label: "Dana" }, before: null, after: [{ key: "rule", label: "Rule", value: "Never promise dates" }] },
      input: { aiAgentId: "ag1", rule: "Never promise dates" },
    });
  });
  it("refuses: empty, over 280, a repeat, a full list, an unknown employee among several", async () => {
    expect(await refuses("add_rule", { rule: "" })).toMatch(/required/);
    expect(await refuses("add_rule", { rule: "x".repeat(281) })).toMatch(/280/);
    expect(await refuses("add_rule", { rule: "Be kind" })).toMatch(/already/);
    H.agents[0].customGuardrails = Array.from({ length: 20 }, (_, i) => `r${i}`);
    expect(await refuses("add_rule", { rule: "new" })).toMatch(/20 rules/);
    H.agents = [{ id: "a", name: "Dana" }, { id: "b", name: "Ron" }];
    expect(await refuses("add_rule", { rule: "new" })).toMatch(/say which employee.*Dana \(a\).*Ron \(b\)/);
    expect((await must("add_rule", { rule: "new", employee: "ron" })).input).toEqual({ aiAgentId: "b", rule: "new" });
  });
  it("execute: appends through the guardrails rules, tenant scoped", async () => {
    const r = await actionKind("add_rule")!.execute!(exec("add_rule", { aiAgentId: "ag1", rule: "Never promise dates" }));
    expect(r).toEqual({ state: "done", result: { targetType: "rule", targetId: "ag1", label: "Dana", linkPath: "/studio/employees/ag1" } });
    expect(H.updates[0]).toEqual({ where: { id: "ag1", tenantId: "T" }, data: { customGuardrails: ["Be kind", "Never promise dates"] } });
  });
  it("execute: the employee gone is target_missing; over the cap is too_many, nothing written", async () => {
    expect(await actionKind("add_rule")!.execute!(exec("add_rule", { aiAgentId: "zz", rule: "x" }))).toMatchObject({ state: "failed", reason: "target_missing" });
    H.agents[0].customGuardrails = Array.from({ length: 20 }, (_, i) => `r${i}`);
    expect(await actionKind("add_rule")!.execute!(exec("add_rule", { aiAgentId: "ag1", rule: "x" }))).toMatchObject({ state: "failed", reason: "too_many" });
    expect(H.updates).toHaveLength(0);
  });
});

describe("add_knowledge", () => {
  it("validate and toBlock; execute creates the document and processes it", async () => {
    const p = await must("add_knowledge", { title: "Returns", content: "30 days" });
    const b = actionKind("add_knowledge")!.toBlock(p, "act_2");
    expect(b.details).toEqual({ target: { type: "knowledge_document", id: null, label: "Main" }, before: null, after: [{ key: "title", label: "Title", value: "Returns" }, { key: "content", label: "Content", value: "30 days" }] });
    expect(b.summary).toBe("Add knowledge to Main: Returns");
    const r: any = await actionKind("add_knowledge")!.execute!(exec("add_knowledge", b.input, b));
    expect(H.docs[0]).toEqual({ knowledgeBaseId: "kb1", tenantId: "T", title: "Returns", content: "30 days", sourceType: "text", sourceUrl: null, status: "pending" });
    expect(r).toMatchObject({ state: "done", result: { targetType: "knowledge_document", targetId: "doc1", label: "Returns", linkPath: "/studio/knowledge?doc=doc1" } });
    expect(r.details.target.id).toBe("doc1");
    await new Promise((x) => setTimeout(x, 1));
    expect(H.processed).toEqual(["doc1"]);
  });
  it("refuses: no title or content, too long, several bases without a choice", async () => {
    expect(await refuses("add_knowledge", { title: "", content: "x" })).toMatch(/required/);
    expect(await refuses("add_knowledge", { title: "t", content: "x".repeat(20_001) })).toMatch(/20000/);
    H.kbs = [{ id: "kb1", name: "Main" }, { id: "kb2", name: "Shipping" }];
    expect(await refuses("add_knowledge", { title: "t", content: "c" })).toMatch(/say which knowledge base/);
    expect((await must("add_knowledge", { title: "t", content: "c", knowledgeBase: "ship" })).input).toMatchObject({ knowledgeBaseId: "kb2" });
  });
});

describe("set_business_hours", () => {
  it("day values: a span or closed", () => {
    expect(parseDay("09:00-18:00")).toEqual({ enabled: true, open: "09:00", close: "18:00" });
    expect(parseDay("סגור")).toEqual({ enabled: false });
    expect(parseDay("closed")).toEqual({ enabled: false });
    expect(parseDay("18:00-09:00")).toBeNull();
    expect(parseDay("9-5")).toBeNull();
  });
  it("validate reads the current hours over internal HTTP; before and after, one field per day plus the timezone", async () => {
    const p = await must("set_business_hours", { days: { friday: "09:00-13:00", sunday: "closed" } }, { ...ctx, locale: "he" });
    const d: any = p.details;
    expect(d.target).toEqual({ type: "business_hours", id: null, label: "שעות פעילות" });
    expect(d.before.map((f: any) => f.value)).toEqual(["09:00-18:00", "09:00-18:00", "09:00-18:00", "09:00-18:00", "09:00-18:00", "סגור", "סגור", "Asia/Jerusalem"]);
    expect(d.after.map((f: any) => f.value)).toEqual(["סגור", "09:00-18:00", "09:00-18:00", "09:00-18:00", "09:00-18:00", "09:00-13:00", "סגור", "Asia/Jerusalem"]);
    expect(d.after[0]).toEqual({ key: "sunday", label: "ראשון", value: "סגור" });
    expect(d.after[7]).toEqual({ key: "timezone", label: "אזור זמן", value: "Asia/Jerusalem" });
    expect(H.fetches[0]!.url).toBe("http://auth:4001/api/agents/settings/business-hours");
    // As the user (their own token), never the internal key.
    expect(H.fetches[0]!.init.headers).toEqual({ Authorization: "Bearer tok", "Content-Type": "application/json" });
  });
  it("refuses: a bad day, an unknown zone, nothing to change, no change at all", async () => {
    expect(await refuses("set_business_hours", { days: { funday: "09:00-10:00" } })).toMatch(/unknown day/);
    expect(await refuses("set_business_hours", { days: { monday: "late" } })).toMatch(/HH:MM/);
    expect(await refuses("set_business_hours", { timezone: "Mars/Base" })).toMatch(/unknown timezone/);
    expect(await refuses("set_business_hours", {})).toMatch(/say which/);
    expect(await refuses("set_business_hours", { days: { monday: "09:00-18:00" } })).toMatch(/already/);
  });
  it("execute: PUT through the auth service, applied to what is stored now", async () => {
    const r = await actionKind("set_business_hours")!.execute!(exec("set_business_hours", { days: { friday: { enabled: true, open: "09:00", close: "13:00" } }, timezone: null }));
    expect(r).toEqual({ state: "done", result: { targetType: "business_hours", targetId: "T", label: "Business hours", linkPath: "/settings/workspace?panel=hours" } });
    const put = H.fetches.find((f) => f.init?.method === "PUT")!;
    expect(put.init.headers).toEqual({ Authorization: "Bearer tok", "Content-Type": "application/json" });
    const body = JSON.parse(put.init.body);
    expect(body).toMatchObject({ enabled: true, timezone: "Asia/Jerusalem" });
    expect(body.schedule.friday).toEqual({ enabled: true, open: "09:00", close: "13:00" });
    expect(body.schedule.monday).toEqual({ enabled: true, open: "09:00", close: "18:00" });
    H.putStatus = 500;
    expect(await actionKind("set_business_hours")!.execute!(exec("set_business_hours", { days: {}, timezone: "UTC" }))).toMatchObject({ state: "failed", reason: "hours_not_saved" });
  });
});

describe("set_business_hours as the user (the auth service decides)", () => {
  const run = () => actionKind("set_business_hours")!.execute!(exec("set_business_hours", { days: {}, timezone: "UTC" }));
  const denied = { state: "failed", reason: "not_permitted", http: { status: 403, code: "PERMISSION_DENIED", permissions: ["settings:workspace:update"] } };
  it("auth refuses the write (403 or 401): failed not_permitted, answered as a 403", async () => {
    H.putStatus = 403;
    expect(await run()).toEqual(denied);
    H.putStatus = 401;
    expect(await run()).toEqual(denied);
  });
  it("auth refuses the read: the confirm fails not_permitted, nothing is written; the proposal is refused", async () => {
    H.getStatus = 403;
    expect(await run()).toEqual(denied);
    expect(H.fetches.some((f) => f.init?.method === "PUT")).toBe(false);
    expect(await refuses("set_business_hours", { days: { friday: "09:00-13:00" } })).toMatch(/not_permitted/);
  });
  it("no user token: nothing is called", async () => {
    expect(await refuses("set_business_hours", { days: { friday: "09:00-13:00" } }, { ...ctx, authToken: undefined })).toMatch(/cannot be read/);
    expect(await actionKind("set_business_hours")!.execute!({ ...exec("set_business_hours", { days: {}, timezone: "UTC" }), authToken: undefined })).toMatchObject({ state: "failed", reason: "hours_unreadable" });
    expect(H.fetches).toHaveLength(0);
  });
  it("offered only to a user holding settings:workspace:update (or ADMIN)", async () => {
    const agent = { userId: "u", tenantId: "T", role: "AGENT" } as any;
    H.perms = new Set(["ai:employees:update"]);
    let kinds = await allowedActionKinds(agent);
    expect(kinds).toContain("add_rule");
    expect(kinds).not.toContain("set_business_hours");
    expect((await buildSystemAgentTools({ tenantId: "T", actionKinds: kinds })).map((t: any) => t.function.name)).not.toContain("propose_set_business_hours");
    H.perms = new Set(["settings:workspace:update"]);
    kinds = await allowedActionKinds(agent);
    expect(kinds).toContain("set_business_hours");
    expect((await buildSystemAgentTools({ tenantId: "T", actionKinds: kinds })).map((t: any) => t.function.name)).toContain("propose_set_business_hours");
  });
});

describe("learn_from_replies", () => {
  it("validate: the thread's period by default; refuses a reversed or future or too long range", async () => {
    const p = await must("learn_from_replies", {}, { ...ctx, defaultPeriod: { from: "2026-11-01", to: "2026-11-07" } });
    expect(p.input).toEqual({ from: "2026-11-01", to: "2026-11-07" });
    expect((p.details as any).target.type).toBe("learning_run");
    expect(await refuses("learn_from_replies", { from: "2026-11-07", to: "2026-11-01" })).toMatch(/from <= to/);
    expect(await refuses("learn_from_replies", { from: "2026-01-01", to: "2099-01-01" })).toMatch(/future/);
    expect(await refuses("learn_from_replies", { from: "2026-01-01", to: "2026-11-01" })).toMatch(/at most/);
  });
  it("execute: no runner is learning_unavailable; a runner runs async and its end is a result", async () => {
    expect(await actionKind("learn_from_replies")!.execute!(exec("learn_from_replies", { from: "2026-11-01", to: "2026-11-02" }))).toMatchObject({ state: "failed", reason: "learning_unavailable" });
    setLearningRunner(async () => ({ runId: "r9", done: Promise.resolve({ runId: "r9", status: "done" as const, items: 3, conflicts: 0, duplicates: 0 }) }));
    const r: any = await actionKind("learn_from_replies")!.execute!(exec("learn_from_replies", { from: "2026-11-01", to: "2026-11-02" }));
    expect(r.state).toBe("running");
    expect(r.runId).toBe("r9");
    expect(await r.done).toEqual({ state: "done", result: { targetType: "learning_run", targetId: "r9", label: "Learning run: 3 items", linkPath: "/studio/learning" } });
    setLearningRunner(async () => ({ runId: "r10", done: Promise.reject(new Error("boom")) }));
    const f: any = await actionKind("learn_from_replies")!.execute!(exec("learn_from_replies", { from: "2026-11-01", to: "2026-11-02" }));
    expect(await f.done).toEqual({ state: "failed", result: { reason: "learning_failed" } });
  });
});

describe("reply_to_customer", () => {
  it("validate and toBlock: the reply block", async () => {
    const p = await must("reply_to_customer", { conversationId: "c1", text: "Hi Noa" });
    const b = actionKind("reply_to_customer")!.toBlock(p, "act_r");
    expect(b).toMatchObject({ presentation: "reply", summary: "Reply to Noa on WhatsApp", details: { conversationId: "c1", customerName: "Noa", channel: "WHATSAPP", text: "Hi Noa", conversationPath: "/inbox?c=c1" }, input: { conversationId: "c1", text: "Hi Noa" } });
  });
  it("refuses: another tenant's or an unseen conversation, a closed one, text over 4000", async () => {
    expect(await refuses("reply_to_customer", { conversationId: "nope", text: "x" })).toMatch(/no such conversation/);
    H.convs[0].assignedAgentId = "someone_else";
    expect(await refuses("reply_to_customer", { conversationId: "c1", text: "x" }, { ...ctx, viewer: { userId: "u1", role: "AGENT", departmentId: "d1" } })).toMatch(/no such conversation/);
    H.convs[0].assignedAgentId = null;
    H.convs[0].status = "CLOSED";
    expect(await refuses("reply_to_customer", { conversationId: "c1", text: "x" })).toMatch(/closed/);
    expect(await refuses("reply_to_customer", { conversationId: "c1", text: "x".repeat(4001) })).toMatch(/4000/);
  });
  it("execute: sends the edited text with the user's token", async () => {
    const r = await actionKind("reply_to_customer")!.execute!(exec("reply_to_customer", { conversationId: "c1", text: "a" }, { details: { customerName: "Noa", text: "a", conversationPath: "/inbox?c=c1" } }, { text: "b" }));
    expect(r).toMatchObject({ state: "done", result: { targetType: "message", targetId: "msg1", label: "Noa", linkPath: "/inbox?c=c1" }, details: { text: "b" } });
    expect(H.fetches[0]!.init.headers.Authorization).toBe("Bearer tok");
    expect(JSON.parse(H.fetches[0]!.init.body)).toEqual({ body: "b" });
  });
});

describe("connect_channel / connect_integration", () => {
  it("a link to the existing connect screen, nothing to run", async () => {
    const w = actionKind("connect_channel")!.toBlock(await must("connect_channel", { channel: "whatsapp" }), "a");
    expect(w).toMatchObject({ presentation: "connect", state: "proposed", details: { target: { type: "channel", slug: "whatsapp", label: "WhatsApp" }, connectPath: "/settings/channels?panel=whatsapp&view=connect" } });
    expect((await must("connect_channel", { channel: "shopify-live-chat" })).details).toMatchObject({ connectPath: "/settings/channels" });
    expect((await must("connect_channel", { channel: "webchat" })).details).toMatchObject({ connectPath: "/settings/channels/website" });
    expect(await refuses("connect_channel", { channel: "fax" })).toMatch(/unknown channel/);
    const i = await must("connect_integration", { slug: "hubspot" });
    expect(i.details).toEqual({ target: { type: "integration", slug: "hubspot", label: "HubSpot" }, connectPath: "/settings/systems" });
    expect((await must("connect_integration", { slug: "shopify" })).details).toMatchObject({ connectPath: "/settings/systems?part=ecommerce" });
    expect(await refuses("connect_integration", { slug: "nope" })).toMatch(/no such integration/);
    H.connected = [{ integrationId: "ic1" }];
    expect(await refuses("connect_integration", { slug: "hubspot" })).toMatch(/already connected/);
  });
});

describe("★ the answer after a card is offered points at its button, never refuses (2026-11-29)", () => {
  const call = (name: string, args: any, locale: "he" | "en") =>
    dispatchSystemToolCall({ id: "tc1", function: { name, arguments: JSON.stringify(args) } }, { tenantId: "T", userId: "u", locale, actionKinds: ["connect_channel", "connect_integration"] });
  it("a connect card: the result names the card's own button and says nothing has opened", async () => {
    const r = JSON.parse((await call("propose_connect_channel", { channel: "whatsapp" }, "he")).content);
    expect(r.button).toBe("לחבר עכשיו");
    expect(r.instruction).toContain('pressing "לחבר עכשיו" opens the screen');
    expect(r.instruction).toMatch(/no screen has opened/);
    expect(r.instruction).toMatch(/Never say you cannot do it/);
    expect(r.instruction).not.toMatch(/you cannot connect it yourself/i);
    const en = JSON.parse((await call("propose_connect_integration", { slug: "hubspot" }, "en")).content);
    expect(en.button).toBe("Connect now");
  });
  it("every other card: its confirm button, the same no-refusal rule", () => {
    for (const p of ["write", "reply", "destructive"] as const) {
      expect(proposalInstruction(p, "he")).toContain(`pressing "${ACTION_BUTTON.he.confirm}" carries it out`);
      expect(proposalInstruction(p, "en")).toMatch(/Never say you cannot do it/);
    }
  });
  it("no propose tool tells the model it cannot do the thing", () => {
    for (const d of actionKinds()) expect(d.tool!.description).not.toMatch(/you cannot|you can't/i);
  });
});
