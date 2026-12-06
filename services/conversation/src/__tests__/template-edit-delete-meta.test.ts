/**
 * ★ Templates edited and deleted at Meta too (2026-12-01, Omer I5/I6). A template already at Meta is edited there
 * first (POST /{template-id}); a refusal answers 422 with Meta's own words and changes nothing here. A delete asks
 * Meta first; a refusal keeps the template and its broadcasts; Meta's 404 (already gone) still deletes ours.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import express from "express";
import request from "supertest";

const H = vi.hoisted(() => ({ templates: [] as any[], broadcastsUnlinked: 0, deleted: [] as string[], fetches: [] as Array<{ url: string; init: any }>, meta: { ok: true, status: 200, body: { success: true } as any } }));

vi.mock("@chatcenter/shared", async (importOriginal) => {
  const actual: any = await importOriginal();
  const pass = (_q: any, _s: any, n: any) => n();
  return {
    ...actual,
    authenticate: (req: any, _r: any, n: any) => { req.user = { userId: "u1", role: "ADMIN" }; n(); },
    resolveTenant: (req: any, _r: any, n: any) => { req.tenantId = "T"; n(); },
    requireActiveTenant: () => pass,
    requireOnboardingOrActiveTenant: () => pass,
    requireRole: () => pass,
    decryptCredentials: () => ({ accessToken: "tok", wabaId: "waba1" }),
    prisma: {
      channelAccount: { findFirst: async () => ({ id: "wa1", credentials: "x", channel: "WHATSAPP" }) },
      broadcast: { count: async () => 1, updateMany: async () => { H.broadcastsUnlinked++; return { count: 1 }; } },
      messageTemplate: {
        findFirst: async (a: any) => H.templates.find((t) => t.id === a.where.id && t.tenantId === a.where.tenantId) ?? null,
        update: async (a: any) => { const t = H.templates.find((x) => x.id === a.where.id); Object.assign(t, a.data); return t; },
        delete: async (a: any) => { H.deleted.push(a.where.id); return {}; },
      },
    },
  };
});

import templatesRouter from "../routes/templates";
const app = express();
app.use(express.json());
app.use("/api/templates", templatesRouter);

beforeEach(() => {
  H.templates = [{ id: "t1", tenantId: "T", name: "order_ready", language: "he", category: "UTILITY", channel: "WHATSAPP", channelAccountId: "wa1", status: "APPROVED", metaTemplateId: "hsm_1", body: "Your order is ready", headerType: null, headerContent: null, footer: null, buttons: [], variables: [] }];
  H.broadcastsUnlinked = 0; H.deleted = []; H.fetches = [];
  H.meta = { ok: true, status: 200, body: { success: true } };
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: any) => { H.fetches.push({ url, init }); return { ok: H.meta.ok, status: H.meta.status, json: async () => H.meta.body }; }));
});
afterEach(() => vi.unstubAllGlobals());

const refusal = { error: { message: "Invalid parameter", error_user_msg: "You can edit an approved template once a day.", code: 100, error_subcode: 2388295 } };

describe("★ edit at Meta", () => {
  it("an approved template's new text goes to POST /{template-id} first, then here, back in review", async () => {
    const r = await request(app).patch("/api/templates/t1").send({ body: "Your order is ready to collect" });
    expect(r.status).toBe(200);
    expect(H.fetches[0].url).toMatch(/\/hsm_1$/);
    expect(H.fetches[0].init.method).toBe("POST");
    expect(JSON.parse(H.fetches[0].init.body).components.find((c: any) => c.type === "BODY").text).toBe("Your order is ready to collect");
    expect(H.templates[0]).toMatchObject({ body: "Your order is ready to collect", status: "PENDING_APPROVAL" });
  });
  it("Meta refuses: 422 with Meta's own words; nothing changes here", async () => {
    H.meta = { ok: false, status: 400, body: refusal };
    const r = await request(app).patch("/api/templates/t1").send({ body: "New" });
    expect(r.status).toBe(422);
    expect(r.body).toEqual({ error: "meta_error", message: "You can edit an approved template once a day.", metaCode: 100, metaSubcode: 2388295 });
    expect(H.templates[0]).toMatchObject({ body: "Your order is ready", status: "APPROVED" });
  });
  it("in review at Meta: a content edit is refused (409), nothing changes and Meta is not called", async () => {
    H.templates[0].status = "PENDING_APPROVAL";
    const r = await request(app).patch("/api/templates/t1").send({ body: "New" });
    expect([r.status, r.body.error]).toEqual([409, "template_in_review"]);
    expect(H.templates[0].body).toBe("Your order is ready");
    expect(H.fetches).toHaveLength(0);
  });
  it("its name or language cannot change at Meta; a draft is edited here only", async () => {
    expect((await request(app).patch("/api/templates/t1").send({ body: "x", name: "other" })).body.error).toBe("template_locked_field");
    H.templates[0].status = "DRAFT"; H.templates[0].metaTemplateId = null;
    expect((await request(app).patch("/api/templates/t1").send({ body: "Draft text" })).status).toBe(200);
    expect(H.fetches).toHaveLength(0);
  });
});

describe("★ delete at Meta", () => {
  it("Meta refuses: 422 with Meta's words; the template and its broadcasts stay", async () => {
    H.meta = { ok: false, status: 400, body: refusal };
    const r = await request(app).delete("/api/templates/t1?force=true");
    expect(r.status).toBe(422);
    expect(r.body.message).toBe("You can edit an approved template once a day.");
    expect(H.deleted).toEqual([]);
    expect(H.broadcastsUnlinked).toBe(0);
  });
  it("Meta deletes it, or it was already gone there (404): deleted here too", async () => {
    expect((await request(app).delete("/api/templates/t1?force=true")).status).toBe(200);
    H.meta = { ok: false, status: 404, body: { error: { message: "not found" } } };
    expect((await request(app).delete("/api/templates/t1?force=true")).status).toBe(200);
    expect(H.deleted).toEqual(["t1", "t1"]);
    expect(H.fetches[0].init.method).toBe("DELETE");
  });
});
