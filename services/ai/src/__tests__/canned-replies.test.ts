/**
 * Canned replies (2026-12-09), mocks only: the four calls, their codes, the reader/manager split,
 * tenant scope, and the knowledge document kept in step (written, re-embedded, removed).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

const H = vi.hoisted(() => ({
  user: null as any,
  perms: new Set<string>(),
  replies: [] as any[],
  docs: [] as any[],
  kbs: [] as any[],
  embedded: [] as string[],
  vectorsDropped: [] as string[],
  audits: [] as any[],
  embedFails: false,
  n: 0,
}));

vi.mock("../services/embedding.service", () => ({
  processDocument: async (id: string) => {
    if (H.embedFails) throw new Error("embed down");
    H.embedded.push(id);
    const d = H.docs.find((x) => x.id === id);
    if (d) d.status = "ready";
  },
}));
vi.mock("../services/qdrant.service", () => ({ deleteByDocumentId: async (id: string) => { H.vectorsDropped.push(id); } }));

vi.mock("@chatcenter/shared", () => {
  const match = (row: any, where: any): boolean => Object.entries(where ?? {}).every(([k, v]: [string, any]) => {
    if (k === "OR") return (v as any[]).some((w) => match(row, w));
    if (k === "metadata") return row.metadata?.[v.path[0]] === v.equals;
    if (v && typeof v === "object" && "not" in v) return row[k] !== v.not;
    return row[k] === v;
  });
  const pick = (r: any, select?: any) => (select ? Object.fromEntries(Object.keys(select).map((k) => [k, r[k]])) : r);
  const unique = (data: any, selfId?: string) => {
    if (H.replies.some((r) => r.tenantId === data.tenantId && r.titleKey === data.titleKey && r.id !== selfId)) throw Object.assign(new Error("unique"), { code: "P2002" });
  };
  return {
    authenticate: (req: any, res: any, next: any) => { if (!H.user) return res.status(401).json({ error: "no" }); req.user = H.user; next(); },
    resolveTenant: (req: any, _r: any, next: any) => { req.tenantId = H.user.tenantId; next(); },
    requireActiveTenant: () => (_q: any, _s: any, n: any) => n(),
    hasPermission: async (_p: any, key: string) => H.perms.has(key),
    requirePermissionOrRole: (perm: string, ...roles: string[]) => (req: any, res: any, next: any) =>
      H.perms.has(perm) || roles.includes(req.user.role) || req.user.role === "SYSTEM_ADMIN" ? next() : res.status(403).json({ error: "Permission denied", code: "PERMISSION_DENIED" }),
    writeAudit: async (e: any) => { H.audits.push(e); },
    prisma: {
      cannedReply: {
        findMany: async (a: any) => H.replies.filter((r) => match(r, a.where)).sort((x, y) => x.titleKey.localeCompare(y.titleKey)).slice(0, a.take).map((r) => pick(r, a.select)),
        findFirst: async (a: any) => { const r = H.replies.find((x) => match(x, a.where)); return r ? pick(r, a.select) : null; },
        create: async (a: any) => { unique(a.data); const r = { id: `cr${++H.n}`, knowledgeDocumentId: null, updatedAt: new Date(), ...a.data }; H.replies.push(r); return pick(r, a.select); },
        updateMany: async (a: any) => {
          const rows = H.replies.filter((r) => match(r, a.where));
          for (const r of rows) { if (a.data.titleKey) unique({ tenantId: r.tenantId, titleKey: a.data.titleKey }, r.id); Object.assign(r, a.data, { updatedAt: new Date() }); }
          return { count: rows.length };
        },
        deleteMany: async (a: any) => { const before = H.replies.length; H.replies = H.replies.filter((r) => !match(r, a.where)); return { count: before - H.replies.length }; },
      },
      knowledgeBase: {
        findFirst: async (a: any) => H.kbs.find((k) => match(k, a.where)) ?? null,
        create: async (a: any) => { const k = { id: `kb${++H.n}`, isActive: true, scope: "all", ...a.data }; H.kbs.push(k); return { id: k.id }; },
      },
      knowledgeDocument: {
        findFirst: async (a: any) => H.docs.find((d) => match(d, a.where)) ?? null,
        findMany: async (a: any) => H.docs.filter((d) => match(d, a.where)).map((d) => ({ id: d.id })),
        create: async (a: any) => { const d = { id: `doc${++H.n}`, ...a.data }; H.docs.push(d); return { id: d.id }; },
        update: async (a: any) => { const d = H.docs.find((x) => x.id === a.where.id); Object.assign(d, a.data); return d; },
        deleteMany: async (a: any) => { H.docs = H.docs.filter((d) => !match(d, a.where)); return { count: 1 }; },
      },
    },
  };
});

import router from "../routes/canned-replies";
import * as svc from "../services/canned-replies.service";

const app = express();
app.use(express.json());
app.use("/api/canned-replies", router);

const ADMIN = { userId: "owner", role: "ADMIN", tenantId: "T1" };
const AGENT = { userId: "agent", role: "AGENT", tenantId: "T1" };
const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  H.user = ADMIN; H.perms = new Set(); H.replies = []; H.docs = []; H.embedded = []; H.vectorsDropped = []; H.audits = []; H.embedFails = false; H.n = 0;
  H.kbs = [{ id: "kb_off", tenantId: "T1", isActive: false, scope: "all" }, { id: "kb_on", tenantId: "T1", isActive: true, scope: "all" }];
});

describe("canned replies", () => {
  it("create, list by title, edit, delete; the knowledge document follows each step", async () => {
    const a = await request(app).post("/api/canned-replies").send({ title: "  Shipping   times ", body: " We ship in 3 days. " });
    expect(a.status).toBe(201);
    expect(a.body.data.item).toEqual({ id: "cr1", title: "Shipping times", body: "We ship in 3 days.", updatedAt: expect.any(String) });
    await request(app).post("/api/canned-replies").send({ title: "Address", body: "Herzl 1" });
    await flush();
    expect(H.docs).toHaveLength(2);
    const doc = H.docs.find((d) => d.metadata.cannedReplyId === "cr1");
    expect(doc).toMatchObject({ knowledgeBaseId: "kb_on", tenantId: "T1", sourceType: "canned_reply", title: "Shipping times", content: "**Shipping times**\n\nWe ship in 3 days.", status: "ready" });
    expect(H.replies[0].knowledgeDocumentId).toBe(doc.id);

    const list = await request(app).get("/api/canned-replies");
    expect(list.body.data).toEqual({ items: [expect.objectContaining({ title: "Address" }), expect.objectContaining({ title: "Shipping times" })], canManage: true });

    const e = await request(app).patch("/api/canned-replies/cr1").send({ body: "We ship in 2 days." });
    expect(e.status).toBe(200);
    expect(e.body.data.item.body).toBe("We ship in 2 days.");
    await flush();
    expect(H.docs.find((d) => d.id === doc.id)!.content).toBe("**Shipping times**\n\nWe ship in 2 days.");
    expect(H.vectorsDropped).toContain(doc.id);
    expect(H.embedded.filter((x) => x === doc.id)).toHaveLength(2);
    expect(H.docs).toHaveLength(2);

    const d = await request(app).delete("/api/canned-replies/cr1");
    expect(d.body).toEqual({ data: { success: true } });
    expect(H.replies.map((r) => r.title)).toEqual(["Address"]);
    expect(H.docs.some((x) => x.id === doc.id)).toBe(false);
    expect(H.audits.map((x) => x.action)).toEqual(["canned_reply.created", "canned_reply.created", "canned_reply.updated", "canned_reply.deleted"]);
  });

  it("422s, 409 on a title in another case, 404s", async () => {
    for (const [body, code] of [
      [{ title: "", body: "x" }, "TITLE_REQUIRED"],
      [{ title: "x".repeat(61), body: "x" }, "TITLE_TOO_LONG"],
      [{ title: "t", body: "  " }, "BODY_REQUIRED"],
      [{ title: "t", body: "x".repeat(2001) }, "BODY_TOO_LONG"],
    ] as const) {
      const r = await request(app).post("/api/canned-replies").send(body);
      expect([r.status, r.body.code]).toEqual([422, code]);
    }
    expect((await request(app).post("/api/canned-replies").send({ title: "x".repeat(60), body: "x".repeat(2000) })).status).toBe(201);
    await request(app).post("/api/canned-replies").send({ title: "Hello", body: "a" });
    const dup = await request(app).post("/api/canned-replies").send({ title: "HELLO", body: "b" });
    expect([dup.status, dup.body.code]).toEqual([409, "DUPLICATE_TITLE"]);
    const ren = await request(app).patch("/api/canned-replies/cr1").send({ title: "hello" });
    expect([ren.status, ren.body.code]).toEqual([409, "DUPLICATE_TITLE"]);
    expect((await request(app).patch("/api/canned-replies/cr2").send({})).body.code).toBe("NOTHING_TO_CHANGE");
    expect((await request(app).patch("/api/canned-replies/nope").send({ body: "x" })).status).toBe(404);
    expect((await request(app).delete("/api/canned-replies/nope")).status).toBe(404);
  });

  it("an agent reads (canManage false) and cannot write; the knowledge-write permission can", async () => {
    await request(app).post("/api/canned-replies").send({ title: "Hi", body: "Hello" });
    H.user = AGENT;
    H.perms = new Set(["conversation:messages:reply"]);
    expect((await request(app).get("/api/canned-replies")).body.data.canManage).toBe(false);
    for (const r of [
      await request(app).post("/api/canned-replies").send({ title: "X", body: "Y" }),
      await request(app).patch("/api/canned-replies/cr1").send({ body: "Y" }),
      await request(app).delete("/api/canned-replies/cr1"),
    ]) expect([r.status, r.body.code]).toEqual([403, "PERMISSION_DENIED"]);
    H.perms.add("ai:knowledge:write");
    expect((await request(app).get("/api/canned-replies")).body.data.canManage).toBe(true);
    expect((await request(app).patch("/api/canned-replies/cr1").send({ body: "Y" })).status).toBe(200);
    H.perms = new Set();
    expect((await request(app).get("/api/canned-replies")).status).toBe(403);
    H.user = null;
    expect((await request(app).get("/api/canned-replies")).status).toBe(401);
  });

  it("another workspace's reply is not found, not listed, not touched", async () => {
    H.replies.push({ id: "theirs", tenantId: "T2", title: "Secret", titleKey: "secret", body: "x", knowledgeDocumentId: null, updatedAt: new Date() });
    expect((await request(app).get("/api/canned-replies")).body.data.items).toEqual([]);
    expect((await request(app).patch("/api/canned-replies/theirs").send({ body: "y" })).status).toBe(404);
    expect((await request(app).delete("/api/canned-replies/theirs")).status).toBe(404);
    expect(H.replies[0].body).toBe("x");
    // The same title is free in this workspace.
    expect((await request(app).post("/api/canned-replies").send({ title: "secret", body: "mine" })).status).toBe(201);
  });

  it("indexing never fails the write; the next edit tries again; a missing base is created", async () => {
    H.kbs = [];
    H.embedFails = true;
    const r = await request(app).post("/api/canned-replies").send({ title: "Hours", body: "9-17" });
    expect(r.status).toBe(201);
    await flush();
    expect(H.kbs).toHaveLength(1);
    expect(H.docs).toHaveLength(1);
    H.embedFails = false;
    const { indexed } = await svc.updateCannedReply("T1", "owner", "cr1", { body: "9-18" });
    await indexed;
    expect(H.docs).toHaveLength(1);
    expect(H.embedded).toEqual([H.docs[0].id]);
  });

  it("a delete also removes a document that names the reply but was never linked", async () => {
    await request(app).post("/api/canned-replies").send({ title: "A", body: "B" });
    await flush();
    H.replies[0].knowledgeDocumentId = null;
    H.docs.push({ id: "stray", tenantId: "T1", sourceType: "canned_reply", metadata: { cannedReplyId: "cr1" } });
    await request(app).delete("/api/canned-replies/cr1");
    expect(H.docs).toEqual([]);
  });
});
