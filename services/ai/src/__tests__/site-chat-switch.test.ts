/**
 * One site chat per workspace (2026-12-16): the switch, the Shopify chat's refused enable, the Shopify connect that
 * leaves its chat off, and the widget save that keeps a refused web chat switched off.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.hoisted(() => {
  process.env.NODE_ENV = "test";
  process.env.JWT_SECRET = "test-secret-that-is-long-enough";
});

vi.mock("bullmq", () => ({ Queue: class { add = vi.fn(); }, Worker: class {}, Job: class {} }));
vi.mock("ioredis", () => ({ default: class { publish = vi.fn(); on = vi.fn(); subscribe = vi.fn(); quit = vi.fn(); } }));
vi.mock("@prisma/client", () => ({ PrismaClient: class { $extends() { return this; } } }));

const H = vi.hoisted(() => ({
  rows: [] as any[],
  integrations: [] as any[],
  audits: [] as any[],
  redisDel: [] as string[],
  seq: 0,
}));

vi.mock("@chatcenter/shared", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  const pick = (r: any, select?: any) => (select ? Object.fromEntries(Object.keys(select).filter((k) => select[k]).map((k) => [k, r[k]])) : r);
  const channelAccount = {
    findMany: vi.fn(async (q: any) => H.rows.filter((r) => q.where.channel.in.includes(r.channel)).map((r) => pick(r, q.select))),
    findFirst: vi.fn(async (q: any) => H.rows.find((r) => r.channel === q.where.channel && (!q.where.id || r.id === q.where.id)) ?? null),
    update: vi.fn(async (q: any) => {
      const r = H.rows.find((x) => x.id === q.where.id);
      Object.assign(r, q.data);
      return r;
    }),
    create: vi.fn(async (q: any) => {
      const r = { id: `new${++H.seq}`, platformMeta: null, createdAt: new Date(), updatedAt: new Date(), ...q.data };
      H.rows.push(r);
      return r;
    }),
  };
  const db: any = {
    channelAccount,
    tenantIntegration: { findMany: vi.fn(async () => H.integrations) },
    tenant: { findUnique: vi.fn(async () => ({ defaultLocale: "he" })) },
  };
  db.$transaction = vi.fn(async (fn: any) => fn(db));
  return {
    ...actual,
    prisma: db,
    getRedis: () => ({ del: vi.fn(async (k: string) => { H.redisDel.push(k); return 1; }) }),
    auditUser: vi.fn(async (...a: any[]) => { H.audits.push(a); }),
  };
});

import { switchSiteChat, SiteChatSwitchError } from "../services/site-chat.service";
import { saveChannelConfig } from "../services/shopify-live-chat.service";
import { ensureWebchat } from "../services/website-widget.service";
import { defaultShopifyLiveChatConfig, readShopifyLiveChatConfig, SiteChatRefusedError } from "@chatcenter/shared";

const webRow = (o: any = {}) => ({
  id: "wc1", tenantId: "t1", externalId: "widget_1", channel: "WEBCHAT", isActive: true, connectionStatus: "CONNECTED",
  platformMeta: null, credentials: {}, displayName: "Site chat", createdAt: new Date(), updatedAt: new Date(), ...o,
});
const shopRow = (enabled: boolean, o: any = {}, domain: string | null = "demo.myshopify.com") => ({
  id: "sc1", tenantId: "t1", externalId: "sfy_1", channel: "SHOPIFY_LIVE_CHAT", isActive: enabled,
  connectionStatus: enabled ? "CONNECTED" : "DISCONNECTED", displayName: "Store", createdAt: new Date(), updatedAt: new Date(),
  platformMeta: { shopifyLiveChat: { ...defaultShopifyLiveChatConfig(), shopDomain: domain, enabled } }, ...o,
});
const channelOf = (r: any) => ({
  id: r.id, tenantId: r.tenantId, publicKey: r.externalId, displayName: r.displayName, connectionStatus: r.connectionStatus,
  config: readShopifyLiveChatConfig(r.platformMeta), createdAt: r.createdAt, updatedAt: r.updatedAt,
});
const row = (id: string) => H.rows.find((r) => r.id === id);

beforeEach(() => {
  vi.clearAllMocks();
  H.rows = [];
  H.integrations = [];
  H.audits = [];
  H.redisDel = [];
});

describe("★ switch", () => {
  it("one chat per site: switching a second shop on leaves the first shop on", async () => {
    H.rows = [shopRow(true), shopRow(false, { id: "sc2", externalId: "sfy_2" }, "other.myshopify.com")];
    const r = await switchSiteChat("t1", "u1", { accountId: "sc2" });
    expect(row("sc1")).toMatchObject({ isActive: true, connectionStatus: "CONNECTED" });
    expect(row("sc2")).toMatchObject({ isActive: true, connectionStatus: "CONNECTED" });
    expect(readShopifyLiveChatConfig(row("sc2").platformMeta).enabled).toBe(true);
    expect(r.siteChat.activeShops.map((c: any) => c.accountId)).toEqual(["sc1", "sc2"]);
    expect(r.cleanup).toBeNull();
    expect(H.audits).toHaveLength(1);
    expect(H.audits[0][2]).toBe("site_chat.switched");
  });

  it("web chat to a Shopify chat: the web chat goes off, cleanup names the snippet", async () => {
    H.rows = [webRow(), shopRow(false)];
    const r = await switchSiteChat("t1", "u1", { accountId: "sc1" });
    expect(row("wc1")).toMatchObject({ isActive: false, connectionStatus: "DISCONNECTED" });
    expect(row("sc1")).toMatchObject({ isActive: true, connectionStatus: "CONNECTED" });
    expect(r.cleanup).toBe("remove_snippet");
    expect(H.redisDel).toContain("channel_account:WEBCHAT:widget_1");
  });

  it("non-Shopify workspace: { channel: WEBCHAT } creates the web chat and turns it on, one audit row", async () => {
    H.rows = [shopRow(true, {}, null)]; // a Shopify chat never bound to a shop: not a Shopify workspace
    const r = await switchSiteChat("t1", "u1", { channel: "WEBCHAT" });
    const made = H.rows.find((x) => x.channel === "WEBCHAT");
    expect(made).toMatchObject({ isActive: true, connectionStatus: "PENDING" });
    expect(row("sc1")).toMatchObject({ isActive: false });
    expect(r.siteChat.active).toMatchObject({ channel: "WEBCHAT", accountId: made.id });
    expect(H.audits[0][4]).toMatchObject({ to: { created: true } });
  });

  it("web chat back on from Woo plugin's off state: PENDING, cache dropped, cleanup names what went off", async () => {
    H.integrations = [{ status: "CONNECTED", config: {}, integration: { slug: "woocommerce" } }];
    H.rows = [webRow({ isActive: false, connectionStatus: "DISCONNECTED" }), shopRow(true, {}, null)];
    await switchSiteChat("t1", "u1", { accountId: "wc1" });
    expect(row("wc1")).toMatchObject({ isActive: true, connectionStatus: "PENDING" });
    expect(H.redisDel).toContain("channel_account:WEBCHAT:widget_1");
  });

  it("idempotent: already the one on gives cleanup null and writes nothing", async () => {
    H.rows = [shopRow(true)];
    const r = await switchSiteChat("t1", "u1", { accountId: "sc1" });
    expect(r).toMatchObject({ cleanup: null, siteChat: { active: { accountId: "sc1" } } });
    expect(H.audits).toHaveLength(0);
  });

  it("Shopify workspace: switching to the web chat is refused and points to the app embed", async () => {
    H.integrations = [{ status: "CONNECTED", config: { shopDomain: "demo.myshopify.com" }, integration: { slug: "shopify" } }];
    H.rows = [webRow({ isActive: false, connectionStatus: "DISCONNECTED" }), shopRow(true)];
    await expect(switchSiteChat("t1", "u1", { accountId: "wc1" })).rejects.toMatchObject({ body: { code: "site_chat_shopify_app_embed" } });
    await expect(switchSiteChat("t1", "u1", { channel: "WEBCHAT" })).rejects.toBeInstanceOf(SiteChatRefusedError);
    expect(row("sc1").isActive).toBe(true);
  });

  it("errors: unknown id 404, both or neither 400, a Shopify chat with no shop 422", async () => {
    H.rows = [shopRow(false, {}, null)];
    await expect(switchSiteChat("t1", "u1", { accountId: "nope" })).rejects.toMatchObject({ status: 404, code: "site_chat_not_found" });
    await expect(switchSiteChat("t1", "u1", {})).rejects.toMatchObject({ status: 400 });
    await expect(switchSiteChat("t1", "u1", { accountId: "sc1", channel: "WEBCHAT" })).rejects.toBeInstanceOf(SiteChatSwitchError);
    await expect(switchSiteChat("t1", "u1", { channel: "SMS" })).rejects.toMatchObject({ status: 400 });
    await expect(switchSiteChat("t1", "u1", { accountId: "sc1" })).rejects.toMatchObject({ status: 422, code: "site_chat_not_ready" });
  });
});

describe("★ turning the Shopify chat on", () => {
  it("refused while the web chat is on; nothing written", async () => {
    H.rows = [webRow(), shopRow(false)];
    await expect(saveChannelConfig(channelOf(row("sc1")) as any, { enabled: true })).rejects.toMatchObject({ body: { code: "site_chat_in_use", active: { channel: "WEBCHAT" } } });
    expect(row("sc1").isActive).toBe(false);
  });
  it("re-saving a chat that is already on is not turning it on", async () => {
    H.rows = [webRow(), shopRow(true)];
    await expect(saveChannelConfig(channelOf(row("sc1")) as any, { enabled: true })).resolves.toBeTruthy();
  });
  it("turning it off is never refused", async () => {
    H.rows = [webRow(), shopRow(true)];
    await saveChannelConfig(channelOf(row("sc1")) as any, { enabled: false });
    expect(row("sc1").isActive).toBe(false);
  });
});

describe("★ the widget save keeps a refused web chat, switched off", () => {
  it("Shopify workspace with no chat yet: the web chat is made off", async () => {
    H.integrations = [{ status: "CONNECTED", config: { shopDomain: "demo.myshopify.com" }, integration: { slug: "shopify" } }];
    const made: any = await ensureWebchat("t1");
    expect(made).toMatchObject({ channel: "WEBCHAT", isActive: false, connectionStatus: "DISCONNECTED" });
  });
  it("otherwise a PENDING draft, as before", async () => {
    const made: any = await ensureWebchat("t1");
    expect(made).toMatchObject({ isActive: true, connectionStatus: "PENDING" });
  });
});
