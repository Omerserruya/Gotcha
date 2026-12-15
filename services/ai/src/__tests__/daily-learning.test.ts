/**
 * Daily learning (item 2), mocks only:
 *   - extraction: the model's JSON to items, person-only (every cited line a
 *     person's), prices, stock and one-off order facts refused, personal data masked
 *   - dedupe: exact key, meaning (duplicate vs conflict, a conflict is never
 *     written and never overwrites), one item per question in the batch
 *   - caps: 15 a day
 *   - knowledge only (2026-12-09): a rule is never asked for and never written
 *   - the switches: off by default, the env kill switch
 *   - the run record, the runner set at load
 *   - the routes: shapes, auth and role, 404, undo of one item and of a run
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import express from "express";
import request from "supertest";

vi.mock("bullmq", () => ({ Queue: class { add = vi.fn(async () => undefined); }, Worker: class {}, Job: class {} }));
vi.mock("ioredis", () => ({ default: class { on = vi.fn(); quit = vi.fn(); async get() { return null; } async set() { return "OK"; } } }));

const H = vi.hoisted(() => ({
  user: { userId: "owner", role: "ADMIN", tenantId: "T1" } as any,
  settings: new Map<string, string>(),
  tenants: undefined as string[] | undefined,
  convs: [] as any[],
  messages: [] as any[],
  docs: [] as any[],
  kbs: [] as any[],
  agents: [] as any[],
  audits: [] as any[],
  embedded: [] as string[],
  vectorsDropped: [] as string[],
  locks: new Set<string>(),
  convWhere: null as any,
  modelCalls: [] as string[],
  systemPrompts: [] as string[],
  model: null as null | ((convId: string, transcript: string) => string),
  existing: null as null | ((q: string, a: string) => { documentId: string | null; title: string; score: number } | null),
  gate: null as null | Promise<void>,
  questions: [] as Array<{ id: string; tenantId: string; question: string; resolvedAt: Date | null; lastAskedAt: Date }>,
  n: 0,
}));

function matches(row: any, where: any): boolean {
  if (!where) return true;
  return Object.entries(where).every(([k, v]: [string, any]) => {
    if (k === "AND") return (v as any[]).every((w) => matches(row, w));
    if (k === "OR" || k === "NOT") return true;
    if (k === "metadata" && v?.path) return row.metadata?.[v.path[0]] === v.equals;
    if (v && typeof v === "object" && !(v instanceof Date)) {
      if ("not" in v && typeof v.not !== "object") return row[k] !== v.not;
      return true;
    }
    return (row[k] ?? null) === v;
  });
}

vi.mock("@chatcenter/shared", async () => {
  const actual = await vi.importActual<any>("@chatcenter/shared");
  const key = (t: string, k: string) => `${t}|${k}`;
  return {
    ...actual,
    authenticate: (req: any, res: any, n: any) => { if (!H.user) { res.status(401).json({ error: "Not authenticated" }); return; } req.user = { ...H.user }; n(); },
    resolveTenant: (req: any, _r: any, n: any) => { req.tenantId = req.user.tenantId; n(); },
    requireRole: (...roles: string[]) => (req: any, res: any, n: any) => (roles.includes(req.user.role) || req.user.role === "SYSTEM_ADMIN" ? n() : res.status(403).json({ error: "Insufficient permissions" })),
    readDurableSetting: async (t: string, k: string) => H.settings.get(key(t, k)) ?? null,
    writeDurableSetting: async (t: string, k: string, v: string | null) => { if (v === null) H.settings.delete(key(t, k)); else H.settings.set(key(t, k), v); },
    getRedis: () => ({
      set: async (k: string, _v: string, ..._a: any[]) => { if (H.locks.has(k)) return null; H.locks.add(k); return "OK"; },
      del: async (k: string) => { H.locks.delete(k); return 1; },
    }),
    createWorker: vi.fn(),
    writeAudit: async (e: any) => { H.audits.push(e); },
    prisma: {
      conversation: { findMany: async (a: any) => { H.convWhere = a.where; return H.convs.filter((c) => c.tenantId === a.where.tenantId); } },
      message: {
        findMany: async (a: any) => H.messages.filter((m) => m.conversationId === a.where.conversationId && m.tenantId === a.where.tenantId).sort((x, y) => y.createdAt - x.createdAt).slice(0, a.take ?? 999),
      },
      knowledgeBase: {
        findFirst: async (a: any) => H.kbs.find((k) => matches(k, a.where)) ?? null,
        findMany: async (a: any) => H.kbs.filter((k) => matches(k, a.where)),
        create: async (a: any) => { const k = { id: `kb_${++H.n}`, isActive: true, scope: "all", ...a.data }; H.kbs.push(k); return k; },
      },
      knowledgeDocument: {
        findFirst: async (a: any) => H.docs.find((d) => matches(d, a.where)) ?? null,
        findMany: async (a: any) => H.docs.filter((d) => matches(d, a.where)),
        count: async (a: any) => H.docs.filter((d) => matches(d, a.where)).length,
        create: async (a: any) => { const d = { id: `doc_${++H.n}`, createdAt: new Date(), ...a.data }; H.docs.push(d); return d; },
        update: async (a: any) => { const d = H.docs.find((x) => x.id === a.where.id); Object.assign(d, a.data); return d; },
        deleteMany: async (a: any) => { const before = H.docs.length; H.docs = H.docs.filter((d) => !matches(d, a.where)); return { count: before - H.docs.length }; },
      },
      aIAgent: {
        findFirst: async (a: any) => H.agents.find((x) => matches(x, a.where)) ?? null,
        findMany: async (a: any) => H.agents.filter((x) => matches(x, a.where)),
        updateMany: async (a: any) => { const x = H.agents.find((y) => matches(y, a.where)); if (x) Object.assign(x, a.data); return { count: x ? 1 : 0 }; },
      },
      unansweredQuestion: {
        findMany: async (a: any) => H.questions.filter((q) => q.tenantId === a.where.tenantId && (a.where.resolvedAt === null ? q.resolvedAt === null : true)).slice(0, a.take ?? 999),
        updateMany: async (a: any) => {
          const w = a.where;
          const hit = H.questions.filter((q) => q.id === w.id && q.tenantId === w.tenantId && (w.resolvedAt === null ? q.resolvedAt === null : w.resolvedAt instanceof Date ? q.resolvedAt?.getTime() === w.resolvedAt.getTime() : true));
          for (const q of hit) q.resolvedAt = a.data.resolvedAt;
          return { count: hit.length };
        },
      },
      tenant: {
        findMany: async () => (H.tenants ?? ["T1"]).map((id: string) => ({ id })),
      },
      tenantSetting: {
        findMany: async (a: any) => [...H.settings.entries()].filter(([k]) => k.endsWith(`|${a.where.key}`)).map(([k, v]) => ({ tenantId: k.split("|")[0], value: JSON.parse(v) })),
      },
    },
  };
});
vi.mock("../services/ai.service", () => ({
  getDefaultModel: () => "platform-model",
  generateResponse: async (p: any) => {
    const convId = p.metadata.conversationId;
    H.modelCalls.push(convId);
    H.systemPrompts.push(p.messages[0].content);
    if (H.gate) await H.gate;
    return { content: H.model ? H.model(convId, p.messages[1].content) : '{"items": []}' };
  },
}));
vi.mock("../services/embedding.service", () => ({
  processDocument: async (id: string) => { H.embedded.push(id); const d = H.docs.find((x) => x.id === id); if (d) d.status = "ready"; },
}));
vi.mock("../services/qdrant.service", () => ({ deleteByDocumentId: async (id: string) => { H.vectorsDropped.push(id); } }));
vi.mock("../services/historical-intelligence/candidate-index", () => ({
  findExistingKnowledge: async (a: any) => (H.existing ? H.existing(a.question, a.answer) : null),
}));

import * as svc from "../services/learning/daily-learning.service";
import { learningRunner } from "../services/learning/learning-port";
import learningRouter from "../routes/learning";

const app = express();
app.use(express.json());
app.use("/api/learning", learningRouter);

// ─── Fixtures ───────────────────────────────────────────────

const NOW = Date.now();
let mid = 0;
function conv(id: string, opts: { tenantId?: string; agent?: string | null; customerName?: string | null; lines?: Array<[string, string]> } = {}) {
  const tenantId = opts.tenantId ?? "T1";
  H.convs.push({ id, tenantId, customerName: opts.customerName ?? "Dana Levi", assignedAiAgentId: opts.agent === undefined ? "agent1" : opts.agent });
  const lines = opts.lines ?? [["C", "Do you ship to Eilat?"], ["P", "Yes, we ship to Eilat within 3 business days."]];
  lines.forEach(([who, body], i) => {
    H.messages.push({
      id: `${id}_m${++mid}`,
      tenantId,
      conversationId: id,
      direction: who === "C" ? "INBOUND" : "OUTBOUND",
      body,
      senderName: who === "P" ? "dana@shop.co" : who === "A" ? "AI Bot" : null,
      origin: "LIVE",
      metadata: null,
      messageType: "text",
      createdAt: new Date(NOW - 3600_000 + i * 1000),
    });
  });
}

/** The numbers of the transcript's Team lines. */
const teamRefs = (t: string) => t.split("\n").filter((l) => / Team: /.test(l)).map((l) => l.split(".")[0]);
const aiRefs = (t: string) => t.split("\n").filter((l) => / AI: /.test(l)).map((l) => l.split(".")[0]);
const items = (...xs: any[]) => JSON.stringify({ items: xs });
const knowledge = (question: string, answer: string, refs: string[]) => ({ kind: "knowledge", question, answer, evidenceMessageIds: refs });
const rule = (r: string, refs: string[]) => ({ kind: "rule", question: "when it applies", rule: r, evidenceMessageIds: refs });

async function run(trigger: "daily" | "command_center" = "command_center", extra: any = {}) {
  const { runId, done } = await svc.startLearningRun({ tenantId: "T1", trigger, dateFrom: new Date(NOW - 24 * 3600_000), dateTo: new Date(NOW), ...extra });
  return { runId, outcome: await done };
}
const runs = (t = "T1") => JSON.parse(H.settings.get(`${t}|learning:runs`) ?? "[]");
const learnedDocs = () => H.docs.filter((d) => d.metadata?.origin === "daily_learning");

beforeEach(() => {
  H.user = { userId: "owner", role: "ADMIN", tenantId: "T1" };
  H.settings = new Map([["T1|learning:enabled", "true"]]);
  H.tenants = undefined;
  H.convs = []; H.messages = []; H.docs = []; H.audits = []; H.embedded = []; H.vectorsDropped = []; H.locks = new Set();
  H.kbs = [{ id: "kb_off", tenantId: "T1", isActive: false, scope: "all", createdAt: 1 }, { id: "kb_on", tenantId: "T1", isActive: true, scope: "all", createdAt: 2 }];
  H.agents = [{ id: "agent1", tenantId: "T1", name: "Noa", customGuardrails: ["Be kind"] }, { id: "agent_other", tenantId: "T2", name: "Other", customGuardrails: [] }];
  H.convWhere = null; H.modelCalls = []; H.systemPrompts = []; H.model = null; H.existing = null; H.gate = null; H.n = 0; mid = 0; H.questions = [];
  delete process.env.DAILY_LEARNING_DISABLED;
});
afterEach(() => { delete process.env.DAILY_LEARNING_DISABLED; });

// ─── Extraction ─────────────────────────────────────────────

describe("extraction: the model's output to items", () => {
  const msgs = [
    { id: "c1", direction: "INBOUND", body: "Do you ship to Eilat?", senderName: null },
    { id: "a1", direction: "OUTBOUND", body: "Let me check", senderName: "AI Bot" },
    { id: "p1", direction: "OUTBOUND", body: "Yes, within 3 business days", senderName: "dana@shop.co" },
    { id: "o1", direction: "OUTBOUND", body: "Sure", senderName: null, metadata: { source: "whatsapp_business_app" } },
  ];
  const { byRef, text } = svc.numberedTranscript(msgs as any);

  it("labels each side and keeps a person-cited item with its real message ids", () => {
    expect(text).toContain("1. Customer: Do you ship to Eilat?");
    expect(text).toContain("2. AI: Let me check");
    expect(text).toContain("3. Team: Yes");
    expect(text).toContain("4. Team: Sure");
    const out = svc.parseExtraction(items(knowledge("Do you ship to Eilat?", "Yes, within 3 business days", ["3", "4"])), byRef);
    expect(out).toEqual([{ kind: "knowledge", question: "Do you ship to Eilat?", text: "Yes, within 3 business days", evidenceMessageIds: ["p1", "o1"] }]);
  });

  it("person-only: an item citing the AI, the customer, an unknown line or nothing is dropped", () => {
    for (const refs of [["2"], ["1"], ["3", "2"], ["99"], []]) {
      expect(svc.parseExtraction(items(knowledge("Q?", "An answer", refs)), byRef)).toEqual([]);
    }
  });

  it("refuses prices, stock and one-off order facts", () => {
    const bad = [
      knowledge("How much is shipping?", "Shipping costs 30 NIS", ["3"]),
      knowledge("Price of the scarf?", "It is 120 ₪", ["3"]),
      knowledge("Is the blue one available?", "It is back in stock", ["3"]),
      knowledge("Where is my order?", "Your order #12345 left today", ["3"]),
      knowledge("Tracking?", "The tracking number is RR123456789IL", ["3"]),
      knowledge("מה המחיר?", "המחיר הוא 50", ["3"]),
    ];
    for (const b of bad) expect(svc.parseExtraction(items(b), byRef)).toEqual([]);
    expect(svc.refusalOf("It costs 30 NIS")).toBe("price");
    expect(svc.refusalOf("Out of stock")).toBe("stock");
    expect(svc.refusalOf("Order number 4411")).toBe("order");
    expect(svc.refusalOf("We ship to Eilat")).toBeNull();
  });

  it("a phone in an answer is masked, not mistaken for an order", () => {
    const out = svc.parseExtraction(items(knowledge("How do I reach you?", "Call 052-1234567", ["3"])), byRef);
    expect(out).toHaveLength(1);
  });

  it("unusable output is no items; a rule is dropped, always", () => {
    expect(svc.parseExtraction("not json", byRef)).toEqual([]);
    expect(svc.parseExtraction('{"items": "x"}', byRef)).toEqual([]);
    expect(svc.parseExtraction(items({ kind: "fact", question: "q", answer: "a", evidenceMessageIds: ["3"] }), byRef)).toEqual([]);
    expect(svc.parseExtraction(items(rule("x".repeat(281), ["3"])), byRef)).toEqual([]);
    expect(svc.parseExtraction(items(rule("Always offer gift wrapping", ["3"])), byRef)).toEqual([]);
    expect(svc.parseExtraction(items({ kind: "rule", question: "q", answer: "a", rule: "r", evidenceMessageIds: ["3"] }), byRef)).toEqual([]);
    // The prompt names no kind: an item without one is knowledge.
    expect(svc.parseExtraction(items({ question: "Do you ship to Eilat?", answer: "Yes", evidenceMessageIds: ["3"] }), byRef)).toEqual([
      { kind: "knowledge", question: "Do you ship to Eilat?", text: "Yes", evidenceMessageIds: ["p1"] },
    ]);
  });

  it("★ Support 2026-12-15: a name part that is an ordinary word stays where it is not used as a name", () => {
    expect(svc.maskStored("כל הקמחים שלנו ללא גלוטן ומגיעים באריזה סגורה", ["גלוטן"])).toBe("כל הקמחים שלנו ללא גלוטן ומגיעים באריזה סגורה");
    expect(svc.maskStored("We have a gluten free range", ["Free Spirit"])).toBe("We have a gluten free range");
    expect(svc.maskStored("היי דנה, אנחנו שולחים לכל הארץ", ["דנה כהן"])).toBe("היי the customer, אנחנו שולחים לכל הארץ");
    expect(svc.maskStored("דנה, אנחנו שולחים לכל הארץ", ["דנה"])).toBe("the customer, אנחנו שולחים לכל הארץ");
    expect(svc.maskStored("Shipping is free, Dana Levi", ["Dana Levi"])).toBe("Shipping is free, the customer");
  });

  it("★ Support 2026-12-15: a one-day answer is never a standing fact", () => {
    for (const t of ["אנחנו פתוחים היום עד 19:00", "שולח היום", "מחר אין משלוחים", "כרגע אין שליחויות לאילת", "We are open today until 7pm", "It ships tomorrow"]) expect([t, svc.refusalOf(t)]).toEqual([t, "one_day"]);
    for (const t of ["עד איזה שעה אתם פתוחים היום?\nהיום עד 19:00", "ההזמנה שלך יוצאת היום", "Your order ships today"]) expect([t, svc.refusalOf(t)]).toEqual([t, "one_day"]);
    // A rule that holds every day stays (Supervisor 2026-12-15).
    for (const t of ["אנחנו פתוחים א-ה עד 19:00", "משלוח לכל הארץ תוך 3 ימי עסקים", "We ship every weekday", "הזמנה עד 14:00 יוצאת היום", "משלוח מגיע מחר אם הוזמן עד 12", "Orders placed before 2pm ship today", "כל יום אנחנו שולחים עד 16:00, מה שהוזמן היום עד 12 יוצא היום"]) expect([t, svc.refusalOf(t)]).toEqual([t, null]);
  });

  it("masks phones, emails and the customer's name in what is stored", () => {
    const out = svc.maskStored("Dana Levi, call 052-1234567 or mail dana@x.com. Thanks Dana", ["Dana Levi"]);
    expect(out).not.toMatch(/Dana|Levi|1234567|dana@x\.com/);
    expect(out).toContain("[email]");
  });
});

// ─── The pass ───────────────────────────────────────────────

describe("the pass: writes, trail, audit", () => {
  it("a person's answer becomes a document in the tenant-wide active base, embedded, with its trail and an audit row", async () => {
    conv("cv1");
    H.model = (_c, t) => items(knowledge("Do you ship to Eilat?", "Yes, within 3 business days. Ask Dana Levi at dana@shop.co", teamRefs(t)));
    const { runId, outcome } = await run();
    expect(outcome).toMatchObject({ runId, status: "done", items: 1, conflicts: 0, duplicates: 0 });
    const [d] = learnedDocs();
    expect(d.knowledgeBaseId).toBe("kb_on");
    expect(d.metadata).toMatchObject({ origin: "daily_learning", runId, conversationIds: ["cv1"], dedupeKey: svc.dedupeKeyOf(d.title, "Yes, within 3 business days. Ask the customer at [email]") });
    expect(d.metadata.learnedOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(d.content).not.toMatch(/Dana|dana@/);
    expect(H.embedded).toEqual([d.id]);
    expect(H.audits).toEqual([expect.objectContaining({ tenantId: "T1", actorType: "ai", action: "learning.item_learned", targetType: "knowledge_document", targetId: d.id })]);
  });

  it("only real, visible conversations are read, and one where no person answered costs no model call", async () => {
    conv("cv_ai", { lines: [["C", "Hi"], ["A", "Hello, how can I help?"]] });
    const { outcome } = await run();
    expect(H.modelCalls).toEqual([]);
    expect(outcome.items).toBe(0);
    expect(H.convWhere).toMatchObject({ tenantId: "T1", isTest: false, NOT: { customerExternalId: { startsWith: "sandbox:" } }, channel: { not: "VOICE" } });
    expect(JSON.stringify(H.convWhere.AND[0])).toContain("relevanceCategory");
  });

  it("a model citing the AI's line learns nothing", async () => {
    conv("cv1", { lines: [["C", "Do you ship?"], ["A", "We ship everywhere"], ["P", "ok"]] });
    H.model = (_c, t) => items(knowledge("Do you ship?", "We ship everywhere", aiRefs(t)));
    const { outcome } = await run();
    expect(outcome.items).toBe(0);
    expect(learnedDocs()).toEqual([]);
  });
});

describe("dedupe: exact, meaning, batch", () => {
  it("(i) exact: the same normalised question and answer already learnt is a duplicate", async () => {
    conv("cv1");
    H.docs.push({ id: "old", tenantId: "T1", title: "x", content: "x", metadata: { dedupeKey: svc.dedupeKeyOf("do you ship to eilat", "yes within 3 business days") } });
    H.model = (_c, t) => items(knowledge("Do you ship to Eilat?", "Yes, within 3 business days!", teamRefs(t)));
    const { outcome } = await run();
    expect(outcome).toMatchObject({ items: 0, duplicates: 1 });
    expect(H.docs.map((d) => d.id)).toEqual(["old"]);
  });

  it("(ii) meaning: the same meaning as an existing document is skipped as a duplicate", async () => {
    conv("cv1");
    H.existing = (_q, a) => (a ? { documentId: "kbdoc", title: "Shipping to Eilat", score: 0.93 } : { documentId: "kbdoc", title: "Shipping to Eilat", score: 0.85 });
    H.model = (_c, t) => items(knowledge("Do you ship to Eilat?", "Yes, within 3 business days", teamRefs(t)));
    const { outcome } = await run();
    expect(outcome).toMatchObject({ items: 0, duplicates: 1, conflicts: 0 });
    expect(learnedDocs()).toEqual([]);
  });

  it("(ii) conflict: the same question answered differently is recorded, never written, never overwritten", async () => {
    conv("cv1");
    H.docs.push({ id: "kbdoc", tenantId: "T1", title: "Shipping to Eilat", content: "**Do you ship to Eilat?**\n\nNo.", metadata: {} });
    H.existing = (_q, a) => (a ? null : { documentId: "kbdoc", title: "Shipping to Eilat", score: 0.9 });
    H.model = (_c, t) => items(knowledge("Do you ship to Eilat?", "Yes, within 3 business days", teamRefs(t)));
    const { runId, outcome } = await run();
    expect(outcome).toMatchObject({ items: 0, conflicts: 1 });
    expect(H.docs).toEqual([{ id: "kbdoc", tenantId: "T1", title: "Shipping to Eilat", content: "**Do you ship to Eilat?**\n\nNo.", metadata: {} }]);
    expect(runs().find((r: any) => r.runId === runId).conflictList).toEqual([
      { question: "Do you ship to Eilat?", newAnswer: "Yes, within 3 business days", existingDocumentId: "kbdoc", existingTitle: "Shipping to Eilat", conversationIds: ["cv1"] },
    ]);
  });

  it("(iii) batch: the same question from two conversations is learnt once, with both conversations", async () => {
    conv("cv1"); conv("cv2");
    H.model = (c, t) => items(knowledge("Do you ship to Eilat?", c === "cv1" ? "Yes, within 3 days" : "Yes we do", teamRefs(t)));
    const { outcome } = await run();
    expect(outcome).toMatchObject({ items: 1, duplicates: 1 });
    expect(learnedDocs()).toHaveLength(1);
    expect(learnedDocs()[0].metadata.conversationIds).toEqual(["cv1", "cv2"]);
  });
});

describe("caps", () => {
  it("at most 15 items a workspace a day, counting what was already learnt today", async () => {
    for (let i = 0; i < 20; i++) conv(`cv${i}`);
    H.model = (c, t) => items(knowledge(`Question ${c} about delivery`, `Answer for ${c}`, teamRefs(t)));
    expect((await run()).outcome.items).toBe(15);
    expect(learnedDocs()).toHaveLength(15);
    // The same day again: nothing more.
    H.model = (c, t) => items(knowledge(`Another ${c} about returns`, `Answer two for ${c}`, teamRefs(t)));
    expect((await run()).outcome.items).toBe(0);
  });

  it("knowledge only: rules are never written, from the daily job or a Command Center run", async () => {
    for (const trigger of ["daily", "command_center"] as const) {
      H.docs = []; H.audits = []; H.agents[0].customGuardrails = ["Be kind"]; H.settings.delete("T1|learning:runs");
      conv(`cv_${trigger}`);
      H.model = (_c, t) => items(rule("Always offer gift wrapping", teamRefs(t)), knowledge("Do you ship to Eilat?", "Yes, within 3 business days", teamRefs(t)), rule("Ask for the event date first", teamRefs(t)));
      const { outcome } = await run(trigger);
      expect(outcome).toMatchObject({ status: "done", items: 1 });
      expect(learnedDocs()).toHaveLength(1);
      expect(H.agents[0].customGuardrails).toEqual(["Be kind"]);
      expect([...H.settings.keys()].some((k) => k.includes("learnedRules"))).toBe(false);
      expect(H.audits.filter((a) => a.targetType === "ai_agent_rule")).toEqual([]);
    }
  });

  it("the prompt asks for knowledge only", async () => {
    conv("cv1");
    await run();
    expect(H.systemPrompts).toHaveLength(1);
    expect(H.systemPrompts[0]).not.toMatch(/\brule\b|instruction/i);
    expect(H.systemPrompts[0]).toContain('"answer"');
  });
});

describe("switches and the run record", () => {
  it("on by default (2026-12-07): the daily job runs for an active workspace that never touched the switch", async () => {
    H.settings = new Map();
    conv("cv1");
    H.model = (_c, t) => items(knowledge("Do you ship to Eilat?", "Yes", teamRefs(t)));
    expect(await svc.learningEnabled("T1")).toBe(true);
    await svc.runDailyLearning();
    expect(H.modelCalls).toEqual(["cv1"]);
    expect((await request(app).get("/api/learning/settings")).body).toEqual({ enabled: true });
  });

  it("only active workspaces: none active, no run", async () => {
    H.settings = new Map();
    H.tenants = [];
    conv("cv1");
    expect(await svc.runDailyLearning()).toEqual({});
    expect(H.modelCalls).toEqual([]);
    H.tenants = undefined;
  });

  it("switched off: the daily job does not even start a run for the workspace", async () => {
    H.settings = new Map([["T1|learning:enabled", "false"]]);
    conv("cv1");
    expect(await svc.runDailyLearning()).toEqual({});
    expect(runs()).toEqual([]);
    expect(H.modelCalls).toEqual([]);
  });

  it("on: the daily job runs the workspace once a day", async () => {
    conv("cv1");
    H.model = (_c, t) => items(knowledge("Do you ship to Eilat?", "Yes", teamRefs(t)));
    expect(await svc.runDailyLearning()).toEqual({ done: 1 });
    expect(await svc.runDailyLearning()).toEqual({ already_ran: 1 });
    expect(H.modelCalls).toEqual(["cv1"]);
  });

  it("DAILY_LEARNING_DISABLED=1 stops the job and every run", async () => {
    process.env.DAILY_LEARNING_DISABLED = "1";
    conv("cv1");
    expect(await svc.runDailyLearning()).toEqual({});
    const { outcome } = await run("command_center");
    expect(outcome).toMatchObject({ status: "failed", reason: "disabled" });
    expect(H.modelCalls).toEqual([]);
  });

  it("the run is recorded running at once, then done with its counts; one run per workspace at a time", async () => {
    conv("cv1");
    let open!: () => void;
    H.gate = new Promise<void>((r) => { open = r; });
    H.model = (_c, t) => items(knowledge("Do you ship to Eilat?", "Yes", teamRefs(t)));
    const from = new Date(NOW - 24 * 3600_000), to = new Date(NOW);
    const { runId, done } = await svc.startLearningRun({ tenantId: "T1", trigger: "command_center", dateFrom: from, dateTo: to });
    expect(runs()[0]).toMatchObject({ runId, trigger: "command_center", status: "running", finishedAt: null, dateFrom: from.toISOString(), dateTo: to.toISOString() });
    const second = await svc.startLearningRun({ tenantId: "T1", trigger: "command_center", dateFrom: from, dateTo: to });
    expect(await second.done).toMatchObject({ status: "failed", reason: "already_running" });
    open();
    expect(await done).toEqual({ runId, status: "done", items: 1, conflicts: 0, duplicates: 0 });
    expect(runs().find((r: any) => r.runId === runId)).toMatchObject({ status: "done", conversations: 1, items: 1, conflicts: 0, duplicates: 0, finishedAt: expect.any(String) });
  });

  it("a failing pass is recorded failed with its reason", async () => {
    conv("cv1");
    H.model = () => { throw new Error("boom"); };
    // The model's own failure skips the conversation; a store failure fails the run.
    expect((await run()).outcome.status).toBe("done");
    H.model = (_c, t) => items(knowledge("Do you ship to Eilat?", "Yes", teamRefs(t)));
    H.kbs = [];
    const realCreate = (await import("@chatcenter/shared") as any).prisma.knowledgeBase.create;
    (await import("@chatcenter/shared") as any).prisma.knowledgeBase.create = async () => { throw new Error("db down"); };
    const { outcome } = await run();
    (await import("@chatcenter/shared") as any).prisma.knowledgeBase.create = realCreate;
    expect(outcome).toMatchObject({ status: "failed", reason: "db down" });
    expect(runs()[0]).toMatchObject({ status: "failed", reason: "db down" });
  });

  it("the runner is set when the module loads", () => {
    expect(learningRunner()).toBe(svc.startLearningRun);
  });

  it("keeps the last 60 runs", async () => {
    for (let i = 0; i < 62; i++) await run();
    expect(runs()).toHaveLength(60);
  });
});

// ─── Routes ─────────────────────────────────────────────────

describe("routes", () => {
  /** A document learnt by this run, and a rule learnt by it before 2026-12-09 (seeded: learning no longer writes rules). */
  async function learnOneOfEach() {
    conv("cv1");
    H.model = (_c, t) => items(knowledge("Do you ship to Eilat?", "Yes, within 3 business days", teamRefs(t)));
    const out = await run();
    H.agents[0].customGuardrails = ["Be kind", "Always offer gift wrapping"];
    H.settings.set("T1|agent:agent1:learnedRules", JSON.stringify([{ text: "Always offer gift wrapping", conversationIds: ["cv1"], at: new Date().toISOString(), runId: out.runId }]));
    return out;
  }

  it("GET /daily: the day's runs, items, conflicts and duplicates", async () => {
    const { runId } = await learnOneOfEach();
    const day = runs()[0].learnedOn;
    const res = await request(app).get(`/api/learning/daily?date=${day}`);
    expect(res.status).toBe(200);
    const doc = learnedDocs()[0];
    expect(res.body).toEqual({
      date: day,
      enabled: true,
      runs: [{ runId, status: "done", startedAt: expect.any(String), finishedAt: expect.any(String), conversations: 1 }],
      items: expect.arrayContaining([
        { id: `doc:${doc.id}`, kind: "knowledge", title: "Do you ship to Eilat?", text: "Yes, within 3 business days", question: "Do you ship to Eilat?", knowledgeBaseId: "kb_on", conversationIds: ["cv1"], learnedAt: expect.any(String), runId },
        { id: `rule:agent1:${svc.ruleHash("Always offer gift wrapping")}`, kind: "rule", title: "Always offer gift wrapping", text: "Always offer gift wrapping", employeeId: "agent1", employeeName: "Noa", conversationIds: ["cv1"], learnedAt: expect.any(String), runId },
      ]),
      conflicts: [],
      skipped: { duplicates: 0 },
    });
    expect(res.body.items).toHaveLength(2);
    expect((await request(app).get("/api/learning/daily?date=2020-01-01")).body).toMatchObject({ runs: [], items: [], conflicts: [] });
    expect((await request(app).get("/api/learning/daily?date=yesterday")).status).toBe(422);
  });

  it("GET /days: newest first, with counts", async () => {
    await learnOneOfEach();
    const day = runs()[0].learnedOn;
    const res = await request(app).get("/api/learning/days?limit=30");
    expect(res.status).toBe(200);
    expect(res.body).toEqual([{ date: day, items: 2, conflicts: 0 }]);
  });

  it("reads need a signed-in member; a member who is not ADMIN cannot undo or switch", async () => {
    await learnOneOfEach();
    H.user = null;
    expect((await request(app).get("/api/learning/daily")).status).toBe(401);
    expect((await request(app).get("/api/learning/settings")).status).toBe(401);
    H.user = { userId: "agent_user", role: "AGENT", tenantId: "T1" };
    expect((await request(app).get("/api/learning/daily")).status).toBe(200);
    expect((await request(app).get("/api/learning/days")).status).toBe(200);
    expect((await request(app).get("/api/learning/settings")).body).toEqual({ enabled: true });
    expect((await request(app).delete(`/api/learning/items/doc:${learnedDocs()[0].id}`)).status).toBe(403);
    expect((await request(app).delete(`/api/learning/runs/${runs()[0].runId}`)).status).toBe(403);
    expect((await request(app).put("/api/learning/settings").send({ enabled: false })).status).toBe(403);
    expect(learnedDocs()).toHaveLength(1);
  });

  it("DELETE /items/:id: a document leaves with its vectors; a rule leaves the employee AND its source; both audited", async () => {
    await learnOneOfEach();
    const doc = learnedDocs()[0];
    const r1 = await request(app).delete(`/api/learning/items/doc:${doc.id}`);
    expect(r1.status).toBe(200);
    expect(r1.body).toEqual({ removed: 1 });
    expect(learnedDocs()).toEqual([]);
    expect(H.vectorsDropped).toContain(doc.id);
    const r2 = await request(app).delete(`/api/learning/items/rule:agent1:${svc.ruleHash("Always offer gift wrapping")}`);
    expect(r2.body).toEqual({ removed: 1 });
    expect(H.agents[0].customGuardrails).toEqual(["Be kind"]);
    expect(H.settings.has("T1|agent:agent1:learnedRules")).toBe(false);
    expect(H.audits.filter((a) => a.action === "learning.item_undone").map((a) => [a.actorType, a.actorId, a.targetType])).toEqual([
      ["user", "owner", "knowledge_document"],
      ["user", "owner", "ai_agent_rule"],
    ]);
  });

  it("DELETE /items/:id is 404 for another workspace's item, an item not learnt, or nonsense", async () => {
    await learnOneOfEach();
    H.docs.push({ id: "hand", tenantId: "T1", title: "By hand", content: "x", metadata: { origin: "manual" } });
    H.docs.push({ id: "theirs", tenantId: "T2", title: "Theirs", content: "x", metadata: { origin: "daily_learning", runId: "r" } });
    for (const id of ["doc:hand", "doc:theirs", "doc:missing", `rule:agent_other:${svc.ruleHash("Always offer gift wrapping")}`, `rule:agent1:${svc.ruleHash("Be kind")}`, "nonsense"]) {
      expect((await request(app).delete(`/api/learning/items/${id}`)).status).toBe(404);
    }
    expect(H.docs.map((d) => d.id)).toEqual(expect.arrayContaining(["hand", "theirs"]));
    expect(H.agents[0].customGuardrails).toContain("Be kind");
  });

  it("DELETE /runs/:runId undoes every item of that run only; an unknown run is 404", async () => {
    const first = await learnOneOfEach();
    H.convs = []; H.messages = [];
    conv("cv9");
    H.model = (_c, t) => items(knowledge("Do you have a store in Haifa?", "Yes, on Herzl street", teamRefs(t)));
    const second = await run();
    expect(learnedDocs()).toHaveLength(2);
    const res = await request(app).delete(`/api/learning/runs/${first.runId}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ removed: 2 });
    expect(learnedDocs().map((d) => d.metadata.runId)).toEqual([second.runId]);
    expect(H.agents[0].customGuardrails).toEqual(["Be kind"]);
    expect((await request(app).delete("/api/learning/runs/lr_nope")).status).toBe(404);
  });

  it("GET/PUT /settings: on when absent; ADMIN switches it; a non-boolean is 422", async () => {
    H.settings = new Map();
    expect((await request(app).get("/api/learning/settings")).body).toEqual({ enabled: true });
    expect((await request(app).put("/api/learning/settings").send({ enabled: false })).body).toEqual({ enabled: false });
    expect((await request(app).get("/api/learning/settings")).body).toEqual({ enabled: false });
    const put = await request(app).put("/api/learning/settings").send({ enabled: true });
    expect(put.status).toBe(200);
    expect(put.body).toEqual({ enabled: true });
    expect((await request(app).get("/api/learning/settings")).body).toEqual({ enabled: true });
    for (const enabled of ["true", 1, null, undefined]) {
      expect((await request(app).put("/api/learning/settings").send({ enabled })).status).toBe(422);
    }
    expect((await request(app).put("/api/learning/settings").send({ enabled: false })).body).toEqual({ enabled: false });
    expect(await svc.learningEnabled("T1")).toBe(false);
  });
});

describe("★ learning closes the unanswered questions it answers (Omer 2026-12-09)", () => {
  const q = (id: string, question: string, tenantId = "T1") => ({ id, tenantId, question, resolvedAt: null as Date | null, lastAskedAt: new Date(NOW) });
  /** The meaning match: an open question asked alone finds the learned Eilat document; anything else finds nothing. */
  const eilatMeaning = () => {
    H.existing = (question, answer) => {
      if (answer) return null;
      const d = learnedDocs()[0];
      return d && /eilat|אילת/i.test(question) ? { documentId: d.id, title: d.title, score: 0.9 } : null;
    };
  };

  it("★ a learned item closes the open question it answers, by meaning, and records it on the item", async () => {
    H.questions = [q("uq1", "Is delivery to Eilat possible?"), q("uq2", "Do you sell gift cards?"), q("uqT2", "Eilat shipping?", "T2")];
    eilatMeaning();
    conv("cv1");
    H.model = (_c, t) => items(knowledge("Do you ship to Eilat?", "Yes, within 3 business days.", teamRefs(t)));
    const { outcome } = await run();
    expect(outcome).toMatchObject({ status: "done", items: 1 });
    const [d] = learnedDocs();
    expect(H.questions.find((x) => x.id === "uq1")!.resolvedAt).toBeInstanceOf(Date);
    expect(H.questions.find((x) => x.id === "uq2")!.resolvedAt).toBeNull();
    expect(H.questions.find((x) => x.id === "uqT2")!.resolvedAt).toBeNull();
    expect(d.metadata.closedQuestions).toEqual([{ id: "uq1", at: H.questions[0]!.resolvedAt!.toISOString() }]);
    expect(H.audits.some((a) => a.targetId === d.id && a.metadata?.closedQuestionIds?.[0] === "uq1")).toBe(true);
  });

  it("★ undoing the learned item reopens the question; one the owner answered since stays answered", async () => {
    H.questions = [q("uq1", "Is delivery to Eilat possible?"), q("uq3", "Eilat, how long?")];
    eilatMeaning();
    conv("cv1");
    H.model = (_c, t) => items(knowledge("Do you ship to Eilat?", "Yes, within 3 business days.", teamRefs(t)));
    await run();
    const [d] = learnedDocs();
    // The owner answered uq3 afterwards: its resolvedAt is no longer learning's.
    H.questions.find((x) => x.id === "uq3")!.resolvedAt = new Date(NOW + 5000);
    const r = await request(app).delete(`/api/learning/items/doc:${d.id}`);
    expect(r.body).toEqual({ removed: 1 });
    expect(H.questions.find((x) => x.id === "uq1")!.resolvedAt).toBeNull();
    expect(H.questions.find((x) => x.id === "uq3")!.resolvedAt).toEqual(new Date(NOW + 5000));
  });

  it("a duplicate (nothing written) closes nothing; a failing match never fails the run", async () => {
    H.questions = [q("uq1", "Is delivery to Eilat possible?")];
    conv("cv1");
    H.model = (_c, t) => items(knowledge("Do you ship to Eilat?", "Yes, within 3 business days.", teamRefs(t)));
    H.existing = (_q, a) => (a ? { documentId: "kbdoc", title: "Shipping to Eilat", score: 0.95 } : null);
    expect((await run()).outcome).toMatchObject({ status: "done", items: 0 });
    expect(H.questions[0]!.resolvedAt).toBeNull();
    H.docs = []; H.existing = (question, a) => { if (a || question === "Do you ship to Eilat?") return null; throw new Error("vector store down"); };
    expect((await run()).outcome).toMatchObject({ status: "done" });
    expect(H.questions[0]!.resolvedAt).toBeNull();
  });
});


describe("★ no en or em dash in a stored fact (2026-12-15)", () => {
  it("between digits a range: עד in Hebrew, to in English; any other one a hyphen", () => {
    expect(svc.plainDashes("הם נמשכים 3–5 ימי עסקים.")).toBe("הם נמשכים 3 עד 5 ימי עסקים.");
    expect(svc.plainDashes("משלוח 3 — 5 ימים")).toBe("משלוח 3 עד 5 ימים");
    expect(svc.plainDashes("Delivery takes 3–5 business days.")).toBe("Delivery takes 3 to 5 business days.");
    expect(svc.plainDashes("פתוח בימים א–ה")).toBe("פתוח בימים א-ה");
    expect(svc.plainDashes("Open Sunday — Thursday")).toBe("Open Sunday - Thursday");
    expect(svc.plainDashes("שעות 9-17 בלי שינוי")).toBe("שעות 9-17 בלי שינוי");
    expect(svc.plainDashes("x–y—z 1–2")).not.toMatch(/[–—]/);
  });
});
