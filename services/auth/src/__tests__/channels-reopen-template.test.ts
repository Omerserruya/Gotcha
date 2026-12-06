/**
 * ★ A WhatsApp number's reopen template (2026-12-01, Omer I4): PATCH /api/channels/:id/reopen-template keeps only
 * this number's APPROVED utility or marketing template in platformMeta (the rest of platformMeta untouched); null
 * puts back GOTCHA's own.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

vi.hoisted(() => {
  process.env.NODE_ENV = "test";
  process.env.META_APP_ID = "app_1";
  process.env.META_APP_SECRET = "secret_1";
  process.env.OAUTH_STATE_SECRET = "test-oauth-state-secret-0123456789abcdef";
  process.env.CHANNEL_ENCRYPTION_KEY = "248b2b86ff1b58bb208e102890ba28f2dd0c5c7dbc45fb81ae3d28531044ef37";
});
vi.mock("ioredis", () => ({ default: class { on = vi.fn(); quit = vi.fn(); publish = vi.fn(); subscribe = vi.fn(); async get() { return null; } async set() { return "OK"; } async del() { return 0; } } }));

const H = vi.hoisted(() => ({ accounts: [] as any[], templates: [] as any[], updates: [] as any[] }));
vi.mock("axios", () => ({ default: { get: async () => ({ data: {} }), post: async () => ({ data: {} }) } }));
vi.mock("@chatcenter/shared", async () => {
  const actual = await vi.importActual<any>("@chatcenter/shared");
  return {
    ...actual,
    prisma: {
      channelAccount: {
        findFirst: async (a: any) => H.accounts.find((r) => r.id === a.where.id && r.tenantId === a.where.tenantId) ?? null,
        update: async (a: any) => { H.updates.push(a); const r = H.accounts.find((x) => x.id === a.where.id); Object.assign(r, a.data); return r; },
      },
      messageTemplate: { findFirst: async (a: any) => H.templates.find((t) => t.id === a.where.id && t.tenantId === a.where.tenantId) ?? null },
    },
    getRedis: () => ({ get: async () => null, set: async () => "OK", del: async () => 0 }),
    authenticate: (req: any, _r: any, n: any) => { req.user = { userId: "u1", role: "ADMIN" }; n(); },
    resolveTenant: (req: any, _r: any, n: any) => { req.tenantId = "T"; n(); },
    requirePermission: () => (_q: any, _s: any, n: any) => n(),
    requirePermissionOrRole: () => (_q: any, _s: any, n: any) => n(),
    requireCapacity: () => (_q: any, _s: any, n: any) => n(),
  };
});

import channelsRouter from "../routes/channels";
const app = express();
app.use(express.json());
app.use("/api/channels", channelsRouter);
const tpl = (id: string, o: any = {}) => ({ id, tenantId: "T", status: "APPROVED", category: "UTILITY", channel: "WHATSAPP", channelAccountId: "wa1", isActive: true, ...o });
const put = (id: string, templateId: unknown) => request(app).patch(`/api/channels/${id}/reopen-template`).send({ templateId });

beforeEach(() => {
  H.updates = [];
  H.accounts = [{ id: "wa1", tenantId: "T", channel: "WHATSAPP", platformMeta: { wabaId: "w1", displayPhoneNumber: "+972" } }, { id: "ig1", tenantId: "T", channel: "INSTAGRAM", platformMeta: {} }];
  H.templates = [tpl("ok"), tpl("mkt", { category: "MARKETING" }), tpl("unbound", { channelAccountId: null }), tpl("auth", { category: "AUTHENTICATION" }), tpl("pending", { status: "PENDING_APPROVAL" }), tpl("theirs", { channelAccountId: "wa2" }), tpl("other_tenant", { tenantId: "X" })];
});

describe("★ the reopen template", () => {
  it("saves this number's approved utility or marketing template, keeping the rest of platformMeta; null clears it", async () => {
    for (const id of ["ok", "mkt", "unbound"]) expect((await put("wa1", id)).body).toEqual({ data: { id: "wa1", reopenTemplateId: id } });
    expect(H.accounts[0].platformMeta).toEqual({ wabaId: "w1", displayPhoneNumber: "+972", reopenTemplateId: "unbound" });
    await put("wa1", null);
    expect(H.accounts[0].platformMeta).toEqual({ wabaId: "w1", displayPhoneNumber: "+972" });
  });
  it("refuses another number's, an unapproved, an authentication or another workspace's template, and anything not a WhatsApp number", async () => {
    const reasons: Record<string, string> = { theirs: "other_number", pending: "not_approved", auth: "wrong_category", other_tenant: "not_found", nope: "not_found" };
    for (const [id, reason] of Object.entries(reasons)) {
      const r = await put("wa1", id);
      expect([r.status, r.body.reason], id).toEqual([422, reason]);
    }
    expect((await put("wa1", 42)).body.reason).toBe("unreadable");
    expect((await put("ig1", "ok")).status).toBe(400);
    expect((await put("nope", "ok")).status).toBe(404);
    expect(H.updates).toHaveLength(0);
  });
});
