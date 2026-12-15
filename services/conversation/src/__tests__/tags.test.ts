/**
 * ★ Tags (2026-12-06, Omer's roadmap 2), through the real routes: the workspace's coloured labels, applied one at a
 * time to conversations and customers, archived never deleted, a customer tag mirrored into the legacy string list,
 * every change told to the tenant room.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

const H = vi.hoisted(() => ({
  role: "AGENT", tags: [] as any[], convTags: [] as any[], contactTags: [] as any[], conversations: [] as any[], contacts: [] as any[],
  events: [] as any[], audits: [] as any[], seq: 0,
}));

vi.mock("../lib/socket", () => ({ getIO: () => ({ to: (room: string) => ({ emit: (e: string, p: any) => H.events.push([room, e, p]) }) }) }));
vi.mock("../lib/require-visible-conversation", () => ({ requireVisibleConversation: (_q: any, _s: any, n: any) => n() }));
vi.mock("@chatcenter/shared", async (importOriginal) => {
  const actual: any = await importOriginal();
  const pass = (_q: any, _s: any, n: any) => n();
  const pick = (row: any, select: any) => (select ? Object.fromEntries(Object.keys(select).map((k) => [k, row[k]])) : row);
  const tagMatch = (t: any, w: any) => t.tenantId === w.tenantId && (w.id === undefined || t.id === w.id) && (w.nameKey === undefined || t.nameKey === w.nameKey)
    && (!w.NOT || t.id !== w.NOT.id) && (!("archivedAt" in w) || !t.archivedAt) && (!w.kind || (w.kind.in ? w.kind.in.includes(t.kind) : t.kind !== w.kind.not)) && (w.name === undefined || t.name === w.name);
  const withTag = (row: any) => ({ ...row, tag: H.tags.find((t) => t.id === row.tagId) });
  return {
    ...actual,
    authenticate: (req: any, _r: any, n: any) => { req.user = { userId: "u1", role: H.role }; n(); },
    resolveTenant: (req: any, _r: any, n: any) => { req.tenantId = "T"; n(); },
    requireActiveTenant: () => pass,
    requirePermissionOrRole: () => pass,
    requireRole: (...roles: string[]) => (req: any, res: any, n: any) => (roles.includes(req.user.role) ? n() : res.status(403).json({ error: "Forbidden", code: "FORBIDDEN" })),
    writeAudit: async (e: any) => { H.audits.push(e); },
    prisma: {
      tag: {
        findMany: async (a: any) => H.tags.filter((t) => tagMatch(t, a.where)).sort((x, y) => x.nameKey.localeCompare(y.nameKey)).map((t) => pick(t, a.select)),
        findFirst: async (a: any) => { const t = H.tags.find((x) => tagMatch(x, a.where)); return t ? pick(t, a.select) : null; },
        count: async (a: any) => H.tags.filter((t) => t.tenantId === a.where.tenantId).length,
        create: async (a: any) => { const t = { id: `tag${++H.seq}`, archivedAt: null, ...a.data }; H.tags.push(t); return pick(t, a.select); },
        update: async (a: any) => { const t = H.tags.find((x) => x.id === a.where.id); Object.assign(t, a.data); return pick(t, a.select); },
      },
      conversationTag: {
        findUnique: async (a: any) => H.convTags.find((r) => r.conversationId === a.where.conversationId_tagId.conversationId && r.tagId === a.where.conversationId_tagId.tagId) ?? null,
        findMany: async (a: any) => H.convTags.filter((r) => r.tenantId === a.where.tenantId && a.where.conversationId.in.includes(r.conversationId)).map(withTag),
        count: async (a: any) => H.convTags.filter((r) => r.conversationId === a.where.conversationId).length,
        create: async (a: any) => { H.convTags.push({ ...a.data }); return a.data; },
        deleteMany: async (a: any) => { H.convTags = H.convTags.filter((r) => !(r.conversationId === a.where.conversationId && r.tagId === a.where.tagId)); return { count: 1 }; },
      },
      contactTag: {
        findUnique: async (a: any) => H.contactTags.find((r) => r.contactId === a.where.contactId_tagId.contactId && r.tagId === a.where.contactId_tagId.tagId) ?? null,
        findMany: async (a: any) => H.contactTags.filter((r) => r.tenantId === a.where.tenantId && a.where.contactId.in.includes(r.contactId)).map(withTag),
        count: async (a: any) => H.contactTags.filter((r) => r.contactId === a.where.contactId).length,
        create: async (a: any) => { H.contactTags.push({ ...a.data }); return a.data; },
        deleteMany: async (a: any) => { H.contactTags = H.contactTags.filter((r) => !(r.contactId === a.where.contactId && r.tagId === a.where.tagId)); return { count: 1 }; },
      },
      conversation: { findFirst: async (a: any) => H.conversations.find((c) => c.id === a.where.id && c.tenantId === a.where.tenantId) ?? null },
      contact: {
        findFirst: async (a: any) => H.contacts.find((c) => c.id === a.where.id && c.tenantId === a.where.tenantId) ?? null,
        update: async (a: any) => { const c = H.contacts.find((x) => x.id === a.where.id); Object.assign(c, a.data); return c; },
      },
    },
  };
});

import tagsRouter from "../routes/tags";
import conversationsRouter from "../routes/conversations";
import contactsRouter from "../routes/contacts";
import { defaultColor, legacyTags, parseTagIds, tagWhere, TAG_PALETTE, addAiConversationTag, conversationTagNames } from "../services/tag.service";
import { internalAiTagsRouter } from "../routes/internal-ai-tags";
const app = express();
app.use(express.json());
app.use("/api/tags", tagsRouter);
app.use("/api/conversations", conversationsRouter);
app.use("/api/contacts", contactsRouter);

const tag = (id: string, name: string, extra: any = {}) => ({ id, tenantId: "T", name, nameKey: name.toLowerCase(), color: "#2563EB", kind: "BOTH", archivedAt: null, ...extra });

beforeEach(() => {
  H.role = "AGENT"; H.seq = 0; H.events = []; H.audits = []; H.convTags = []; H.contactTags = [];
  H.tags = [tag("t_vip", "VIP"), tag("t_lead", "Lead", { kind: "CONVERSATION" }), tag("t_cust", "Wholesale", { kind: "CUSTOMER" }), tag("t_old", "Old", { archivedAt: new Date() })];
  H.conversations = [{ id: "c1", tenantId: "T" }];
  H.contacts = [{ id: "k1", tenantId: "T", tags: ["returning"] }];
});

describe("pure parts", () => {
  it("the default colour is one of the 12, the same for any spelling of the name", () => {
    expect(TAG_PALETTE).toContain(defaultColor("VIP"));
    expect(defaultColor(" vip ")).toBe(defaultColor("VIP"));
  });
  it("the list filter: any is one clause, all is one per tag; junk ids are dropped", () => {
    expect(tagWhere(["a", "b"], "any")).toEqual([{ tags: { some: { tagId: { in: ["a", "b"] } } } }]);
    expect(tagWhere(["a", "b", "a"], "all")).toEqual([{ tags: { some: { tagId: "a" } } }, { tags: { some: { tagId: "b" } } }]);
    expect(tagWhere([], "any")).toEqual([]);
    expect(parseTagIds("a, b,,")).toEqual(["a", "b"]);
    expect(parseTagIds(undefined)).toBeUndefined();
  });
  it("the legacy string list gains or loses the name, case-insensitively", () => {
    expect(legacyTags(["returning", "vip"], "VIP", true)).toEqual(["returning", "VIP"]);
    expect(legacyTags(["returning", "vip"], "VIP", false)).toEqual(["returning"]);
    expect(legacyTags(null, "VIP", true)).toEqual(["VIP"]);
  });
});

describe("★ the workspace's tags", () => {
  it("listed by name, archived only when asked, by kind (conversation includes both)", async () => {
    expect((await request(app).get("/api/tags")).body.data.map((t: any) => t.id)).toEqual(["t_lead", "t_vip", "t_cust"]);
    expect((await request(app).get("/api/tags?kind=conversation")).body.data.map((t: any) => t.id)).toEqual(["t_lead", "t_vip"]);
    const all = (await request(app).get("/api/tags?includeArchived=true")).body.data;
    expect(all.find((t: any) => t.id === "t_old")).toMatchObject({ archived: true, kind: "both" });
  });
  it("an agent creates one; no colour gets the palette's; told to the tenant room", async () => {
    const r = await request(app).post("/api/tags").send({ name: "  Hot   lead ", kind: "conversation" });
    expect(r.status).toBe(201);
    expect(r.body.data).toMatchObject({ name: "Hot lead", color: defaultColor("hot lead"), kind: "conversation", archived: false });
    expect(H.events).toEqual([["tenant:T", "tag:updated", { tenantId: "T", tag: r.body.data }]]);
  });
  it("an existing name, any case: 409 TAG_EXISTS with that tag, nothing created", async () => {
    const r = await request(app).post("/api/tags").send({ name: "vip" });
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: "TAG_EXISTS", data: { id: "t_vip" } });
    expect(H.tags).toHaveLength(4);
  });
  it("bad input", async () => {
    expect((await request(app).post("/api/tags").send({ name: " " })).body.code).toBe("NAME_REQUIRED");
    expect((await request(app).post("/api/tags").send({ name: "x".repeat(41) })).body.code).toBe("NAME_TOO_LONG");
    expect((await request(app).post("/api/tags").send({ name: "A", color: "red" })).body.code).toBe("COLOR_INVALID");
    expect((await request(app).post("/api/tags").send({ name: "A", kind: "deal" })).body.code).toBe("KIND_INVALID");
  });
  it("only an admin renames, recolours or archives", async () => {
    expect((await request(app).patch("/api/tags/t_vip").send({ color: "#000000" })).status).toBe(403);
    H.role = "ADMIN";
    const r = await request(app).patch("/api/tags/t_vip").send({ name: "VIP+", color: "#00aa00", archived: true });
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ name: "VIP+", color: "#00AA00", archived: true });
    expect((await request(app).patch("/api/tags/t_lead").send({ name: "vip+" })).body.code).toBe("TAG_EXISTS");
  });
});

describe("★ applying", () => {
  it("on a conversation: added once, removed, each change told to the room; repeating changes nothing", async () => {
    const a = await request(app).post("/api/conversations/c1/tags/t_vip");
    expect(a.body.data.tags).toEqual([{ id: "t_vip", name: "VIP", color: "#2563EB", archived: false }]);
    await request(app).post("/api/conversations/c1/tags/t_vip");
    expect(H.convTags).toHaveLength(1);
    expect(H.events.filter((e) => e[1] === "conversation:tags")).toHaveLength(1);
    // Every frame carries its tenantId (the fe2 socket transport drops one without it).
    expect(H.events[0]).toEqual(["tenant:T", "conversation:tags", { tenantId: "T", conversationId: "c1", tags: a.body.data.tags }]);
    const d = await request(app).delete("/api/conversations/c1/tags/t_vip");
    expect(d.body.data.tags).toEqual([]);
    expect(H.events.map((e) => e[1])).toEqual(["conversation:tags", "conversation:tags"]);
    expect(H.audits.map((x) => x.action)).toEqual(["conversation.tag_added", "conversation.tag_removed"]);
  });
  it("refused: archived, the wrong kind, unknown tag or conversation", async () => {
    expect((await request(app).post("/api/conversations/c1/tags/t_old")).body.code).toBe("TAG_ARCHIVED");
    expect((await request(app).post("/api/conversations/c1/tags/t_cust")).body.code).toBe("TAG_KIND_MISMATCH");
    expect((await request(app).post("/api/conversations/c1/tags/nope")).status).toBe(404);
    expect((await request(app).post("/api/conversations/nope/tags/t_vip")).body.code).toBe("CONVERSATION_NOT_FOUND");
    expect(H.convTags).toEqual([]);
  });
  it("an archived tag can still be removed", async () => {
    H.convTags.push({ conversationId: "c1", tagId: "t_old", tenantId: "T" });
    const r = await request(app).delete("/api/conversations/c1/tags/t_old");
    expect([r.status, r.body.data.tags]).toEqual([200, []]);
  });
  it("on a customer: the tag, and its name in the legacy string list segments read", async () => {
    const r = await request(app).post("/api/contacts/k1/tags/t_cust");
    expect(r.body.data.tags.map((t: any) => t.id)).toEqual(["t_cust"]);
    expect(H.contacts[0].tags).toEqual(["returning", "Wholesale"]);
    expect(H.events).toEqual([["tenant:T", "contact:tags", { tenantId: "T", contactId: "k1", tags: r.body.data.tags }]]);
    expect((await request(app).post("/api/contacts/k1/tags/t_lead")).body.code).toBe("TAG_KIND_MISMATCH");
    await request(app).delete("/api/contacts/k1/tags/t_cust");
    expect(H.contacts[0].tags).toEqual(["returning"]);
  });
  it("at most 20 per item", async () => {
    for (let i = 0; i < 20; i++) H.convTags.push({ conversationId: "c1", tagId: `x${i}`, tenantId: "T" });
    expect((await request(app).post("/api/conversations/c1/tags/t_vip")).body.code).toBe("TOO_MANY_TAGS");
  });
});

describe("★ the AI employee's tag (2026-12-15)", () => {
  it("the names it may use: not archived, not customer-only", async () => {
    expect(await conversationTagNames("T")).toEqual(["Lead", "VIP"]);
  });
  it("an exact existing name: added by ai_agent, emitted, audited with actor ai", async () => {
    const out = await addAiConversationTag("T", "c1", "Lead");
    expect(out.outcome).toBe("added");
    expect(H.convTags).toEqual([expect.objectContaining({ conversationId: "c1", tagId: "t_lead", addedBy: "ai_agent" })]);
    expect(H.audits).toEqual([expect.objectContaining({ actorType: "ai", actorId: "ai_agent", action: "conversation.tag_added", targetId: "c1" })]);
    expect(H.events.length).toBe(1);
    expect((await addAiConversationTag("T", "c1", "Lead")).outcome).toBe("already");
    expect(H.audits.length).toBe(1);
  });
  it("never creates a tag: an unknown or differently spelled name writes nothing", async () => {
    const before = H.tags.length;
    expect((await addAiConversationTag("T", "c1", "New idea")).outcome).toBe("unknown");
    expect((await addAiConversationTag("T", "c1", "lead")).outcome).toBe("unknown");
    expect(H.tags.length).toBe(before);
    expect(H.convTags).toEqual([]);
    expect(H.audits).toEqual([]);
  });
  it("an archived tag and a customer-only tag are no-ops", async () => {
    expect((await addAiConversationTag("T", "c1", "Old")).outcome).toBe("archived");
    expect((await addAiConversationTag("T", "c1", "Wholesale")).outcome).toBe("customer_only");
    expect(H.convTags).toEqual([]);
  });
  it("another tenant's conversation: no_conversation, nothing written", async () => {
    expect((await addAiConversationTag("T", "c_other", "Lead")).outcome).toBe("no_conversation");
    expect(H.convTags).toEqual([]);
  });
  it("the internal routes need the internal key and the tenant header", async () => {
    const prev = process.env.INTERNAL_SERVICE_KEY;
    process.env.INTERNAL_SERVICE_KEY = "k".repeat(40);
    try {
      const a = express(); a.use(express.json()); a.use(internalAiTagsRouter());
      expect((await request(a).get("/internal/conversation-tags").set("x-tenant-id", "T")).status).toBe(403);
      expect((await request(a).get("/internal/conversation-tags").set("x-internal-key", "k".repeat(40))).status).toBe(400);
      const names = await request(a).get("/internal/conversation-tags").set("x-internal-key", "k".repeat(40)).set("x-tenant-id", "T");
      expect(names.body.data).toEqual(["Lead", "VIP"]);
      const add = await request(a).post("/internal/conversations/c1/ai-tag").set("x-internal-key", "k".repeat(40)).set("x-tenant-id", "T").send({ name: "VIP" });
      expect(add.body.data.outcome).toBe("added");
    } finally { process.env.INTERNAL_SERVICE_KEY = prev; }
  });
});
