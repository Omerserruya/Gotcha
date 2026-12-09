/**
 * Per channel account, what a hand-over does (2026-11-30): GET /api/channels carries `handover` { mode, message,
 * whatsappAvailable }; PATCH /api/channels/accounts/:id/handover saves it (the channel settings permission), with the
 * 422 reasons of the contract; a webchat account's widget allowHumanHandoff is the fallback and is mirrored.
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

const DB = vi.hoisted(() => ({ rows: [] as any[], users: [] as any[], audits: [] as any[], seq: 0, denied: false, handovers: {} as Record<string, any>, primary: null as string | null }));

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
    readChannelHandovers: async () => ({ ...DB.handovers }),
    writeChannelHandover: async (_t: string, id: string, saved: any) => { DB.handovers[id] = saved; },
    primaryWhatsAppState: async () => ({ channelAccountId: DB.primary, source: "default" }),
  };
});


import router from "../routes/channels";
import { parseHandoverInput, handoverView, liveHandoverModes } from "@chatcenter/shared";

const app = express();
app.use(express.json());
app.use("/api/channels", router);

const row = (o: any) => { const r = { id: `ca_${++DB.seq}`, tenantId: "tenant_a", channel: "INSTAGRAM", externalId: `x${DB.seq}`, displayName: "x", isActive: true, connectionStatus: "CONNECTED", lastError: null, platformMeta: null, tokenExpiresAt: null, createdAt: new Date(), relevanceFilterEnabled: true, handlerUserId: null, credentials: { accessToken: "PLANTED" }, ...o }; DB.rows.push(r); return r; };
const patch = (id: string, body: unknown) => request(app).patch(`/api/channels/accounts/${id}/handover`).send(body as any);

beforeEach(() => {
  DB.rows = []; DB.audits = []; DB.seq = 0; DB.denied = false; DB.handovers = {}; DB.primary = null;
  G.user = { userId: "u_admin", tenantId: "tenant_a", role: "ADMIN" };
});

describe("★ the rules", () => {
  it("parse: modes, the message kept across modes, the 422 reasons", () => {
    const ctx = { saved: null, isWhatsAppAccount: false, whatsappAvailable: true };
    expect(parseHandoverInput({ mode: "inbox" }, ctx)).toEqual({ ok: true, saved: { mode: "inbox", message: null } });
    expect(parseHandoverInput({ mode: "message", message: "  נחזור אלייך תוך שעה  " }, ctx)).toEqual({ ok: true, saved: { mode: "message", message: "נחזור אלייך תוך שעה" } });
    expect(parseHandoverInput({ mode: "none" }, { ...ctx, saved: { mode: "message", message: "שלום" } })).toEqual({ ok: true, saved: { mode: "none", message: "שלום" } });
    expect(parseHandoverInput({ mode: "x" }, ctx)).toEqual({ ok: false, reason: "mode_invalid" });
    expect(parseHandoverInput({ mode: "message" }, ctx)).toEqual({ ok: false, reason: "message_empty" });
    expect(parseHandoverInput({ mode: "message", message: "a".repeat(501) }, ctx)).toEqual({ ok: false, reason: "message_too_long" });
    expect(parseHandoverInput({ mode: "whatsapp" }, { ...ctx, whatsappAvailable: false })).toEqual({ ok: false, reason: "whatsapp_unavailable" });
    expect(parseHandoverInput({ mode: "whatsapp" }, { ...ctx, isWhatsAppAccount: true })).toEqual({ ok: false, reason: "whatsapp_unavailable" });
  });
  it("view: saved wins; else the widget's allowHumanHandoff off is none; else inbox", () => {
    const all = ["inbox", "message", "none", "whatsapp"] as any;
    expect(handoverView({ mode: "message", message: "m" }, { widgetAllowsHandoff: false }, true, all)).toEqual({ mode: "message", message: "m", whatsappAvailable: true, availableModes: all });
    expect(handoverView(null, { widgetAllowsHandoff: false }, false, all)).toEqual({ mode: "none", message: null, whatsappAvailable: false, availableModes: ["inbox", "message", "none"] });
    expect(handoverView(null, { widgetAllowsHandoff: null }, false, ["inbox", "message"])).toEqual({ mode: "inbox", message: null, whatsappAvailable: false, availableModes: ["inbox", "message"] });
  });
  it("live modes: inbox and message by default; the env adds the rest; inbox always", () => {
    // "none" is live by default since 2026-12-09 (Omer).
    expect(liveHandoverModes({} as any)).toEqual(["inbox", "message", "none"]);
    expect(liveHandoverModes({ HANDOVER_LIVE_MODES: "message,none,whatsapp" } as any)).toEqual(["inbox", "message", "none", "whatsapp"]);
    expect(liveHandoverModes({ HANDOVER_LIVE_MODES: "bogus" } as any)).toEqual(["inbox"]);
    expect(parseHandoverInput({ mode: "none" }, { saved: null, isWhatsAppAccount: false, whatsappAvailable: true, liveModes: ["inbox", "message"] })).toEqual({ ok: false, reason: "mode_unavailable" });
  });
});

describe("★ GET /api/channels: each account's handover", () => {
  it("inbox by default; whatsappAvailable only on a non-WhatsApp account with a connected primary number; no secret served", async () => {
    const wa = row({ channel: "WHATSAPP" });
    row({});
    DB.primary = wa.id;
    const r = await request(app).get("/api/channels");
    expect(r.status).toBe(200);
    expect(r.body.data.map((a: any) => a.handover)).toEqual([{ mode: "inbox", message: null, whatsappAvailable: false, availableModes: ["inbox", "message", "none"] }, { mode: "inbox", message: null, whatsappAvailable: true, availableModes: ["inbox", "message", "none"] }]);
    expect(JSON.stringify(r.body)).not.toContain("PLANTED");
  });
  it("a webchat account with no saved mode reads the widget: allowHumanHandoff off is none", async () => {
    row({ channel: "WEBCHAT", credentials: { v: 2, behaviour: { allowHumanHandoff: false } } });
    expect((await request(app).get("/api/channels")).body.data[0].handover.mode).toBe("none");
  });
  it("★ the webchat row carries the widget's WhatsApp switch, read-only; other rows do not; with a saved hand-over too", async () => {
    const web = row({ channel: "WEBCHAT", credentials: { v: 2, ux: { whatsapp: { enabled: true, channelAccountId: "wa_1" } } } });
    row({});
    DB.handovers[web.id] = { mode: "inbox", message: null };
    const data = (await request(app).get("/api/channels")).body.data;
    expect(data[0].webchatWhatsapp).toEqual({ enabled: true, channelAccountId: "wa_1" });
    expect(data[1]).not.toHaveProperty("webchatWhatsapp");
    expect(JSON.stringify(data)).not.toContain("PLANTED");
  });
  it("a widget with no WhatsApp setting: off, no number", async () => {
    row({ channel: "WEBCHAT", credentials: { v: 2 } });
    expect((await request(app).get("/api/channels")).body.data[0].webchatWhatsapp).toEqual({ enabled: false, channelAccountId: null });
  });
});

describe("★ PATCH /api/channels/accounts/:id/handover", () => {
  it("★ \"none\" is accepted with no env (live by default, 2026-12-09)", async () => {
    delete process.env.HANDOVER_LIVE_MODES;
    const ig = row({});
    const r = await patch(ig.id, { mode: "none" });
    expect(r.status).toBe(200);
    expect(r.body.data.mode).toBe("none");
  });
  it("200 saves and returns the view; 422 with the contract's reasons; 404 elsewhere; 403 without the permission; audited", async () => {
    const ig = row({});
    const r = await patch(ig.id, { mode: "message", message: "נציג יחזור אלייך" });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ data: { mode: "message", message: "נציג יחזור אלייך", whatsappAvailable: false, availableModes: ["inbox", "message", "none"] } });
    expect(DB.handovers[ig.id]).toEqual({ mode: "message", message: "נציג יחזור אלייך" });
    expect(DB.audits.at(-1)).toMatchObject({ action: "channel.handover_updated", targetId: ig.id, metadata: { from: null, to: "message" } });
    expect((await patch(ig.id, { mode: "whatsapp" })).body).toEqual({ error: "handover_invalid", reason: "mode_unavailable" });
    expect((await patch(ig.id, { mode: "bogus" })).status).toBe(422);
    const other = row({ tenantId: "tenant_b" });
    expect((await patch(other.id, { mode: "none" })).status).toBe(404);
    DB.denied = true;
    expect((await patch(ig.id, { mode: "none" })).status).toBe(403);
  });
  it("a webchat account's widget flag is mirrored: none turns it off, inbox on", async () => {
    process.env.HANDOVER_LIVE_MODES = "message,none";
    const web = row({ channel: "WEBCHAT", credentials: { v: 2, behaviour: { allowHumanHandoff: true } } });
    await patch(web.id, { mode: "none" });
    expect(DB.rows.find((x) => x.id === web.id).credentials.behaviour.allowHumanHandoff).toBe(false);
    await patch(web.id, { mode: "inbox" });
    expect(DB.rows.find((x) => x.id === web.id).credentials.behaviour.allowHumanHandoff).toBe(true);
    delete process.env.HANDOVER_LIVE_MODES;
  });
});
