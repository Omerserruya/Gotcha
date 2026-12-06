/**
 * ★ The comment trigger's post picker (2026-12-01, Omer A1): GET /api/channels/:id/posts pages with Meta's cursor,
 * looks chosen posts up by id (fresh thumbnails for a saved trigger), and says each post's platform and media type.
 * The ids are the ones the comment webhook carries, so a stored postIds matches them.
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

const H = vi.hoisted(() => ({ gets: [] as Array<{ url: string; params: any }>, accounts: [] as any[], fail: null as any }));
vi.mock("axios", () => ({
  default: {
    get: async (url: string, opts: any) => {
      H.gets.push({ url, params: opts?.params ?? {} });
      if (H.fail) throw H.fail;
      if (url.endsWith("/me/media")) return { data: { data: [{ id: "179001", caption: "Reel", media_type: "VIDEO", media_product_type: "REELS", thumbnail_url: "https://cdn/t.jpg", permalink: "https://ig/p/1", timestamp: "2026-11-30T10:00:00+0000" }], paging: { cursors: { after: "AFTER1" }, next: "https://next" } } };
      if (url.endsWith("/page_1/posts")) return { data: { data: [{ id: "page_1_55", message: "Sale", full_picture: "https://cdn/p.jpg", permalink_url: "https://fb/55", created_time: "2026-11-29T08:00:00+0000" }], paging: { cursors: { after: "X" } } } };
      if (/\/179002$/.test(url)) return { data: { id: "179002", caption: "Post", media_type: "IMAGE", media_url: "https://cdn/m.jpg", timestamp: "2026-11-28T00:00:00+0000" } };
      if (/\/179404$/.test(url)) throw Object.assign(new Error("gone"), { response: { data: { error: { message: "not found" } } } });
      throw new Error(`unexpected GET ${url}`);
    },
    post: async () => ({ data: { success: true } }),
  },
}));
vi.mock("@chatcenter/shared", async () => {
  const actual = await vi.importActual<any>("@chatcenter/shared");
  return {
    ...actual,
    prisma: { channelAccount: { findFirst: async (a: any) => H.accounts.find((r) => r.id === a.where.id && r.tenantId === a.where.tenantId) ?? null } },
    getRedis: () => ({ get: async () => null, set: async () => "OK", del: async () => 0 }),
    authenticate: (req: any, _r: any, n: any) => { req.user = { userId: "u1", role: "ADMIN" }; n(); },
    resolveTenant: (req: any, _r: any, n: any) => { req.tenantId = "T"; n(); },
    requirePermission: () => (_q: any, _s: any, n: any) => n(),
    requirePermissionOrRole: () => (_q: any, _s: any, n: any) => n(),
    requireCapacity: () => (_q: any, _s: any, n: any) => n(),
  };
});

import { encryptCredentials } from "@chatcenter/shared";
import channelsRouter from "../routes/channels";

const app = express();
app.use(express.json());
app.use("/api/channels", channelsRouter);

beforeEach(() => {
  H.gets = []; H.fail = null;
  H.accounts = [
    { id: "ig1", tenantId: "T", channel: "INSTAGRAM", externalId: "1784", credentials: encryptCredentials({ accessToken: "igtok", igLogin: true }), platformMeta: { igLogin: true } },
    { id: "fb1", tenantId: "T", channel: "MESSENGER", externalId: "page_1", credentials: encryptCredentials({ accessToken: "pgtok", pageId: "page_1" }), platformMeta: {} },
  ];
});

describe("★ the post picker", () => {
  it("Instagram: a page of media with platform, media type (a reel is REEL), its thumbnail and Meta's next cursor", async () => {
    const r = await request(app).get("/api/channels/ig1/posts");
    expect(r.status).toBe(200);
    expect(r.body.nextCursor).toBe("AFTER1");
    expect(r.body.data[0]).toMatchObject({ id: "179001", platform: "INSTAGRAM", mediaType: "REEL", thumbnailUrl: "https://cdn/t.jpg", timestamp: "2026-11-30T10:00:00+0000", createdAt: "2026-11-30T10:00:00+0000" });
    expect(H.gets[0].url).toMatch(/graph\.instagram\.com.*\/me\/media$/);
  });
  it("the next page goes with the cursor; the last page has no next cursor", async () => {
    await request(app).get("/api/channels/ig1/posts?cursor=AFTER1");
    expect(H.gets[0].params.after).toBe("AFTER1");
    const fb = await request(app).get("/api/channels/fb1/posts");
    expect(fb.body.nextCursor).toBeNull();
    // A page post's id is the "<page>_<post>" the feed webhook carries.
    expect(fb.body.data[0]).toMatchObject({ id: "page_1_55", platform: "MESSENGER", mediaType: "PHOTO", caption: "Sale" });
  });
  it("chosen posts by id, fresh; a post gone at Meta is left out", async () => {
    const r = await request(app).get("/api/channels/ig1/posts?ids=179002,179404");
    expect(r.status).toBe(200);
    expect(r.body.data.map((p: any) => p.id)).toEqual(["179002"]);
    expect(r.body.data[0]).toMatchObject({ mediaType: "IMAGE", thumbnailUrl: "https://cdn/m.jpg" });
  });
  it("a dead token: 409 with Meta's own words in detail", async () => {
    H.fail = Object.assign(new Error("x"), { response: { data: { error: { message: "Error validating access token: The session has been invalidated" } } } });
    const r = await request(app).get("/api/channels/ig1/posts");
    expect(r.status).toBe(409);
    expect(r.body.detail).toContain("session has been invalidated");
  });
});
