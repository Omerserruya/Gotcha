/**
 * The channel account's handler (2026-11-29): GET /api/channels carries `handler` (the team, or one member with
 * their display name); PATCH /api/channels/accounts/:id/handler sets it (the channel settings permission), 404 for
 * another workspace's account, 422 for a member who is not active here or an unreadable body, and audits the change.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

vi.hoisted(() => {
  process.env.NODE_ENV = "test";
  process.env.META_APP_ID = "meta-app";
  process.env.META_APP_SECRET = "meta-secret";
  process.env.OAUTH_REDIRECT_URI = "https://dev.example.test/api/channels/oauth/callback";
  process.env.APP_PUBLIC_URL = "https://dev.example.test";
  process.env.FRONTEND_URL = "https://dev.example.test";
  process.env.OAUTH_STATE_SECRET = "test-oauth-state-secret-0123456789abcdef";
  process.env.CHANNEL_ENCRYPTION_KEY = "248b2b86ff1b58bb208e102890ba28f2dd0c5c7dbc45fb81ae3d28531044ef37";
});

// ─── Doubles ─────────────────────────────────────────────────

vi.mock("ioredis", () => ({
  default: class {
    on = vi.fn(); quit = vi.fn(); publish = vi.fn(); subscribe = vi.fn();
    async set() { return "OK"; }
    async get() { return null; }
    async del() { return 0; }
  },
}));

vi.mock("axios", () => {
  const get = async (url: string) => {
    if (url.endsWith("/oauth/access_token")) return { data: { access_token: "PLANTED_wa_business_token" } };
    if (url.endsWith("/pn_1")) return { data: { id: "pn_1", display_phone_number: "+972 50-000-0001", verified_name: "Acme WA" } };
    if (url.endsWith("/debug_token")) return { data: { data: { is_valid: true } } };
    throw new Error(`unexpected GET ${url}`);
  };
  const post = async (url: string) => {
    if (url.endsWith("/subscribed_apps") || url.endsWith("/register")) return { data: { success: true } };
    throw new Error(`unexpected POST ${url}`);
  };
  const axiosMock = { get, post, delete: async () => ({ data: {} }) };
  return { default: axiosMock, ...axiosMock };
});

const DB = vi.hoisted(() => ({ rows: [] as any[], users: [] as any[], audits: [] as any[], seq: 0, denied: false }));

const isPlain = (v: unknown) => !!v && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date);
const cond = (actual: unknown, v: any): boolean => {
  if (isPlain(v) && "not" in v) return actual !== v.not;
  if (isPlain(v) && "in" in v) return (v.in as unknown[]).includes(actual);
  return (actual ?? null) === v;
};
const matches = (row: any, where: any = {}) => Object.entries(where).every(([k, v]: [string, any]) => cond(row[k], v));
const project = (row: any, select?: any) => {
  if (!select) return { ...row };
  const out: any = {};
  for (const [k, v] of Object.entries(select)) {
    if (k === "_count") out._count = { conversations: 0 };
    else if (v) out[k] = row[k] ?? null;
  }
  return out;
};

const G = vi.hoisted(() => ({ user: { userId: "u_admin", tenantId: "tenant_a", role: "ADMIN" } as any }));

vi.mock("@chatcenter/shared", async () => {
  const actual = await vi.importActual<any>("@chatcenter/shared");
  return {
    ...actual,
    prisma: {
      channelAccount: {
        findFirst: async ({ where, select }: any) => { const r = DB.rows.find((x) => matches(x, where)); return r ? project(r, select) : null; },
        findMany: async ({ where, select }: any = {}) => DB.rows.filter((r) => matches(r, where)).map((r) => project(r, select)),
        update: async ({ where, data, select }: any) => {
          const row = DB.rows.find((r) => matches(r, where));
          if (!row) throw new Error("Record to update not found");
          Object.assign(row, data);
          return project(row, select);
        },
      },
      user: {
        findFirst: async ({ where, select }: any) => { const u = DB.users.find((x) => matches(x, where)); return u ? project(u, select) : null; },
        findMany: async ({ where, select }: any) => DB.users.filter((x) => matches(x, where)).map((u) => project(u, select)),
      },
      conversation: { groupBy: async () => [] },
    },
    getRedis: () => ({ get: async () => null, set: async () => "OK", del: async () => 0 }),
    authenticate: (req: any, _res: any, next: any) => { req.user = { ...G.user }; next(); },
    resolveTenant: (req: any, _res: any, next: any) => { req.tenantId = G.user.tenantId; next(); },
    // The real gate's 403 shape, for the permission the route names.
    requirePermission: (...permissions: string[]) => (_q: any, res: any, n: any) =>
      DB.denied && permissions.includes("channels:manage:update") ? res.status(403).json({ error: "Permission denied", code: "PERMISSION_DENIED", permissions }) : n(),
    requirePermissionOrRole: () => (_q: any, _s: any, n: any) => n(),
    requireCapacity: () => (_q: any, _s: any, n: any) => n(),
    assertWithinLimit: async () => {},
    hasPermission: async () => true,
    writeAudit: async (e: any) => { DB.audits.push(e); },
  };
});

import router from "../routes/channels";

const app = express();
app.use(express.json());
app.use("/api/channels", router);

const row = (o: any) => { const r = { id: `ca_${++DB.seq}`, tenantId: "tenant_a", channel: "WHATSAPP", externalId: `pn${DB.seq}`, displayName: "x", isActive: true, connectionStatus: "CONNECTED", lastError: null, platformMeta: null, tokenExpiresAt: null, createdAt: new Date(), relevanceFilterEnabled: true, handlerUserId: null, credentials: { accessToken: "PLANTED" }, ...o }; DB.rows.push(r); return r; };
const member = (id: string, o: any = {}) => ({ id, tenantId: "tenant_a", name: `Name ${id}`, email: `${id}@x.test`, kind: "member", isActive: true, ...o });
const patch = (id: string, body: unknown) => request(app).patch(`/api/channels/accounts/${id}/handler`).send(body as any);

beforeEach(() => {
  DB.rows = []; DB.audits = []; DB.seq = 0; DB.denied = false;
  DB.users = [member("u_dana"), member("u_gone", { isActive: false }), member("u_support", { kind: "support" }), member("u_elsewhere", { tenantId: "tenant_b" })];
  G.user = { userId: "u_admin", tenantId: "tenant_a", role: "ADMIN" };
});

describe("★ GET /api/channels: each account's handler", () => {
  it("★ { kind: team } with none; { kind: user, userId, name } with one; the raw column is not served", async () => {
    row({});
    row({ handlerUserId: "u_dana" });
    const r = await request(app).get("/api/channels");
    expect(r.status).toBe(200);
    expect(r.body.data.map((a: any) => a.handler)).toEqual([{ kind: "team" }, { kind: "user", userId: "u_dana", name: "Name u_dana" }]);
    expect(r.body.data[1]).not.toHaveProperty("handlerUserId");
    expect(JSON.stringify(r.body)).not.toContain("PLANTED");
  });
  it("a handler whose member row is gone: kind user, name null", async () => {
    row({ handlerUserId: "u_deleted" });
    expect((await request(app).get("/api/channels")).body.data[0].handler).toEqual({ kind: "user", userId: "u_deleted", name: null });
  });
});

describe("★ PATCH /api/channels/accounts/:id/handler", () => {
  it("★ 200: a member, then the team; the GET shape back; stored", async () => {
    const wa = row({});
    const r = await patch(wa.id, { handler: { kind: "user", userId: "u_dana" } });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ data: { id: wa.id, handler: { kind: "user", userId: "u_dana", name: "Name u_dana" } } });
    expect(DB.rows[0].handlerUserId).toBe("u_dana");
    const t = await patch(wa.id, { handler: { kind: "team" } });
    expect(t.status).toBe(200);
    expect(t.body).toEqual({ data: { id: wa.id, handler: { kind: "team" } } });
    expect(DB.rows[0].handlerUserId).toBeNull();
  });
  it("★ audited: who, which account, from and to", async () => {
    const wa = row({ handlerUserId: "u_old" });
    await patch(wa.id, { handler: { kind: "user", userId: "u_dana" } });
    expect(DB.audits).toEqual([{
      tenantId: "tenant_a", actorType: "user", actorId: "u_admin", action: "channel.handler_updated", targetType: "channel_account", targetId: wa.id,
      metadata: { channel: "WHATSAPP", from: "u_old", to: "u_dana" },
    }]);
  });
  it("★ 403 without the channel settings permission (the gate's own shape); nothing stored, nothing audited", async () => {
    const wa = row({});
    DB.denied = true;
    const r = await patch(wa.id, { handler: { kind: "user", userId: "u_dana" } });
    expect(r.status).toBe(403);
    expect(r.body).toEqual({ error: "Permission denied", code: "PERMISSION_DENIED", permissions: ["channels:manage:update"] });
    expect(DB.rows[0].handlerUserId).toBeNull();
    expect(DB.audits).toEqual([]);
  });
  it("★ 404 for another workspace's account or none", async () => {
    const other = row({ tenantId: "tenant_b" });
    expect((await patch(other.id, { handler: { kind: "team" } })).status).toBe(404);
    expect((await patch("ca_nope", { handler: { kind: "team" } })).body).toEqual({ error: "Channel not found", code: "CHANNEL_NOT_FOUND" });
    expect(DB.audits).toEqual([]);
  });
  it("★ 422 inactive_user: inactive, gone, a support actor, or another workspace's member", async () => {
    const wa = row({});
    for (const userId of ["u_gone", "u_missing", "u_support", "u_elsewhere"]) {
      const r = await patch(wa.id, { handler: { kind: "user", userId } });
      expect(r.status).toBe(422);
      expect(r.body).toMatchObject({ field: "handler", code: "handler_invalid", reason: "inactive_user" });
      expect(typeof r.body.error).toBe("string");
    }
    expect(DB.rows[0].handlerUserId).toBeNull();
    expect(DB.audits).toEqual([]);
  });
  it("★ 422 unreadable: any other body", async () => {
    const wa = row({});
    for (const body of [{}, { handler: null }, { handler: "team" }, { handler: { kind: "user" } }, { handler: { kind: "user", userId: "" } }, { handler: { kind: "department", departmentId: "d1" } }, { handler: [] }]) {
      const r = await patch(wa.id, body);
      expect(r.status).toBe(422);
      expect(r.body).toMatchObject({ field: "handler", code: "handler_invalid", reason: "unreadable" });
    }
    expect(DB.audits).toEqual([]);
  });
});
