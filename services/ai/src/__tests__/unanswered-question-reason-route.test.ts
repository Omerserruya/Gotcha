/**
 * ★ GET /api/knowledge/unanswered-questions carries WHY the AI did not know:
 *   - each open row: `gapReason` (one of the four codes) and `gapReasonDetail`
 *   - the retrieval miss stays `reason`; the filter takes `reason` or `missReason`
 *   - an answered row: reason and detail null (it has been learned)
 *   - the evidence unavailable: the list still serves, reasons null
 *   - another tenant's candidates and messages are never read
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

vi.mock("bullmq", () => ({ Queue: class { add = vi.fn(); }, Worker: class {}, Job: class {} }));
vi.mock("ioredis", () => ({ default: class { on = vi.fn(); quit = vi.fn(); async get() { return null; } async set() { return "OK"; } } }));

const H = vi.hoisted(() => ({
  questions: [] as any[],
  candidates: [] as any[],
  messages: [] as any[],
  crawl: null as unknown,
  docs: [] as any[],
  failEvidence: false,
  reads: [] as Array<{ model: string; where: any }>,
}));

vi.mock("@chatcenter/shared", async () => {
  const actual = await vi.importActual<any>("@chatcenter/shared");
  const guard = () => { if (H.failEvidence) throw new Error("evidence down"); };
  return {
    ...actual,
    authenticate: (req: any, _r: any, n: any) => { req.user = { userId: "owner", role: "ADMIN", tenantId: "T1" }; n(); },
    resolveTenant: (req: any, _r: any, n: any) => { req.tenantId = "T1"; n(); },
    requireOnboardingOrActiveTenant: () => (_q: any, _s: any, n: any) => n(),
    requirePermissionOrRole: () => (_q: any, _s: any, n: any) => n(),
    prisma: {
      unansweredQuestion: {
        findMany: async (a: any) => H.questions.filter((q) =>
          q.tenantId === a.where.tenantId
          && (a.where.reason === undefined || q.reason === a.where.reason)
          && (a.where.resolvedAt === undefined || (a.where.resolvedAt === null ? q.resolvedAt === null : q.resolvedAt !== null))),
      },
      knowledgeCandidate: {
        findMany: async (a: any) => { guard(); H.reads.push({ model: "candidate", where: a.where }); return H.candidates.filter((c) => c.tenantId === a.where.tenantId && c.status === a.where.status); },
      },
      message: {
        findMany: async (a: any) => { guard(); H.reads.push({ model: "message", where: a.where }); return H.messages.filter((m) => m.tenantId === a.where.tenantId); },
      },
      businessDiscovery: { findUnique: async () => { guard(); return H.crawl ? { crawl: H.crawl } : null; } },
      knowledgeDocument: { findMany: async () => { guard(); return H.docs; } },
    },
  };
});

import router from "../routes/unanswered-questions";
import { __clearGapReasonCache } from "../services/knowledge-gap-reason.service";

const app = express();
app.use(express.json());
app.use("/api", router);

const Q = (id: string, question: string, extra: Record<string, unknown> = {}) => ({
  id, tenantId: "T1", question, clusterKey: id, reason: "no_knowledge", askCount: 3, askedBy: 2,
  firstAskedAt: new Date("2026-11-01"), lastAskedAt: new Date("2026-11-07"), resolvedAt: null, ...extra,
});
const recent = (min: number) => new Date(Date.now() - 86_400_000 + min * 60_000);
const M = (tenantId: string, conversationId: string, direction: string, body: string, min: number, senderName: string | null = null) => ({
  tenantId, conversationId, direction, body, createdAt: recent(min), origin: "LIVE", senderName, metadata: null, broadcastId: null, messageType: "text",
});

beforeEach(() => {
  __clearGapReasonCache();
  H.failEvidence = false;
  H.reads = [];
  H.questions = [
    Q("q_import", "Do you ship to Eilat?"),
    Q("q_person", "Can I pick up the order from the warehouse?", { reason: "low_confidence" }),
    Q("q_site", "What is your warranty?"),
    Q("q_none", "Do you sell gift cards?"),
    Q("q_done", "Do you ship to Haifa?", { resolvedAt: new Date("2026-11-08") }),
  ];
  H.candidates = [
    { id: "cand_1", tenantId: "T1", status: "PENDING", question: "Do you ship to Eilat and how much?", topic: "Shipping" },
    // Another tenant's candidate for the gift-card question must not leak in.
    { id: "cand_x", tenantId: "T2", status: "PENDING", question: "Do you sell gift cards?", topic: "Gifts" },
  ];
  H.messages = [
    M("T1", "c1", "INBOUND", "hi, can I pick up my order from your warehouse?", 0),
    M("T1", "c1", "OUTBOUND", "yes, Sunday to Thursday", 10, "dana@shop.example.com"),
    M("T1", "c2", "INBOUND", "pick up from the warehouse possible?", 0),
    M("T1", "c2", "OUTBOUND", "sure", 12, "dana@shop.example.com"),
    M("T2", "c9", "INBOUND", "do you sell gift cards", 0),
    M("T2", "c9", "OUTBOUND", "yes", 10, "other@else.example.com"),
  ];
  H.crawl = { requested: 2, pagesRead: 2, distinctTextPages: 2, coverage: ["https://shop.example.com/", "https://shop.example.com/pages/warranty"] };
  H.docs = [];
});

describe("★ the list carries why the AI did not know", () => {
  it("each open row has gapReason and gapReasonDetail; the miss stays reason", async () => {
    const r = await request(app).get("/api/knowledge/unanswered-questions");
    expect(r.status).toBe(200);
    const by = Object.fromEntries(r.body.data.map((x: any) => [x.id, x]));

    expect(by.q_import).toMatchObject({ gapReason: "in_import_not_approved", gapReasonDetail: { candidateId: "cand_1", topic: "Shipping" }, reason: "no_knowledge" });
    expect(by.q_person).toMatchObject({ gapReason: "answered_by_person_not_learned", gapReasonDetail: { count: 2 }, reason: "low_confidence" });
    expect(by.q_site).toMatchObject({ gapReason: "on_site_not_scanned", gapReasonDetail: { url: "https://shop.example.com/pages/warranty" } });
    expect(by.q_none).toMatchObject({ gapReason: "nowhere", gapReasonDetail: null });
    // Answered: learned, so no reason is claimed.
    expect(by.q_done).toMatchObject({ gapReason: null, gapReasonDetail: null, reason: "no_knowledge" });

    // The rest of the shape is unchanged.
    expect(Object.keys(by.q_import).sort()).toEqual(
      ["distinctAskers", "firstAskedAt", "gapReason", "gapReasonDetail", "id", "lastAskedAt", "question", "reason", "resolvedAt", "timesAsked"],
    );
    expect(r.body).toHaveProperty("nextCursor", null);
    expect(r.body).toHaveProperty("window");
  });

  it("only this tenant's candidates and messages are read", async () => {
    await request(app).get("/api/knowledge/unanswered-questions");
    expect(H.reads.length).toBeGreaterThan(0);
    expect(H.reads.every((x) => x.where.tenantId === "T1")).toBe(true);
  });

  it("the old reason filter and the new missReason filter both filter the miss", async () => {
    const a = await request(app).get("/api/knowledge/unanswered-questions?reason=low_confidence");
    expect(a.body.data.map((x: any) => x.id)).toEqual(["q_person"]);
    const b = await request(app).get("/api/knowledge/unanswered-questions?missReason=low_confidence");
    expect(b.body.data.map((x: any) => x.id)).toEqual(["q_person"]);
    const bad = await request(app).get("/api/knowledge/unanswered-questions?missReason=nowhere");
    expect(bad.status).toBe(422);
    expect(bad.body.details[0].field).toBe("missReason");
  });

  it("the evidence unavailable: the list still serves, every reason null", async () => {
    H.failEvidence = true;
    const r = await request(app).get("/api/knowledge/unanswered-questions?status=open");
    expect(r.status).toBe(200);
    expect(r.body.data).toHaveLength(4);
    // "nowhere" claims every source was looked at; on a failed read nothing is claimed.
    for (const row of r.body.data) expect(row).toMatchObject({ gapReason: null, gapReasonDetail: null });
  });
});
