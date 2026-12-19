/**
 * One site chat per workspace (2026-12-16, "the chat is ONE") and a Shopify workspace never uses the web chat.
 */
import { describe, it, expect } from "vitest";
import {
  isSiteChatActive,
  readSiteChatFacts,
  siteChatStatusOf,
  siteChatRefusalOf,
  assertSiteChatMayActivate,
  isWebchatDraft,
  siteChatDraftsToRetire,
  SiteChatRefusedError,
  type SiteChatRow,
} from "../lib/site-chat";
import { defaultShopifyLiveChatConfig } from "../lib/shopify-live-chat";

const web = (o: Partial<SiteChatRow> = {}): SiteChatRow => ({
  id: "wc1", externalId: "widget_1", channel: "WEBCHAT", isActive: true, connectionStatus: "CONNECTED",
  platformMeta: { webchatInstall: { lastHost: "shop.example" } }, ...o,
});
const shop = (enabled: boolean, o: Partial<SiteChatRow> = {}, domain: string | null = "demo.myshopify.com"): SiteChatRow => ({
  id: "sc1", externalId: "sfy_1", channel: "SHOPIFY_LIVE_CHAT", isActive: enabled, connectionStatus: enabled ? "CONNECTED" : "DISCONNECTED",
  platformMeta: { shopifyLiveChat: { ...defaultShopifyLiveChatConfig(), shopDomain: domain, enabled } }, ...o,
});
const facts = (rows: SiteChatRow[], shopify = false, woo = false) => ({ rows, shopify, shopDomain: shopify ? "demo.myshopify.com" : null, woo });

function fakeDb(rows: SiteChatRow[], integrations: any[]) {
  return {
    channelAccount: { findMany: async () => rows },
    tenantIntegration: { findMany: async () => integrations },
  };
}

describe("★ what counts as on", () => {
  it("web chat: on when active and PENDING or CONNECTED", () => {
    expect(isSiteChatActive(web())).toBe(true);
    expect(isSiteChatActive(web({ connectionStatus: "PENDING" }))).toBe(true);
    expect(isSiteChatActive(web({ connectionStatus: "DISCONNECTED" }))).toBe(false);
    expect(isSiteChatActive(web({ isActive: false }))).toBe(false);
  });
  it("Shopify chat: on only when enabled and CONNECTED (what its bootstrap serves)", () => {
    expect(isSiteChatActive(shop(true))).toBe(true);
    expect(isSiteChatActive(shop(false))).toBe(false);
    expect(isSiteChatActive(shop(true, { connectionStatus: "DISCONNECTED" }))).toBe(false);
  });
});

describe("★ the refusal", () => {
  it("a second chat on is refused, naming the one that is on", () => {
    const r = siteChatRefusalOf(facts([web(), shop(false)]), { channel: "SHOPIFY_LIVE_CHAT", accountId: "sc1" });
    expect(r).toMatchObject({ code: "site_chat_in_use", error: "site_chat_in_use", active: { channel: "WEBCHAT", accountId: "wc1", platform: "site", lastSeenHost: "shop.example" } });
  });
  it("one chat per site: a second shop is never refused, each shop is its own site", () => {
    const other = shop(true, { id: "sc2" }, "other.myshopify.com");
    expect(siteChatRefusalOf(facts([shop(false), other], true), { channel: "SHOPIFY_LIVE_CHAT", accountId: "sc1" })).toBeNull();
  });
  it("a live web chat still blocks a Shopify chat", () => {
    const r = siteChatRefusalOf(facts([web(), shop(false)], true), { channel: "SHOPIFY_LIVE_CHAT", accountId: "sc1" });
    expect(r?.code).toBe("site_chat_in_use");
  });
  it("the chat that is already on is not refused against itself", () => {
    expect(siteChatRefusalOf(facts([shop(true)], true), { channel: "SHOPIFY_LIVE_CHAT", accountId: "sc1" })).toBeNull();
  });
  it("nothing else on: allowed", () => {
    expect(siteChatRefusalOf(facts([web({ connectionStatus: "DISCONNECTED", isActive: false })]), { channel: "WEBCHAT", accountId: "wc1" })).toBeNull();
    expect(siteChatRefusalOf(facts([]), { channel: "WEBCHAT" })).toBeNull();
  });
  it("Shopify workspace: the web chat is refused even with nothing on, and points to the app embed", () => {
    const r = siteChatRefusalOf(facts([], true), { channel: "WEBCHAT" });
    expect(r).toEqual({ error: "site_chat_shopify_app_embed", code: "site_chat_shopify_app_embed", shopDomain: "demo.myshopify.com" });
  });
});

describe("★ the onboarding scan's web chat draft", () => {
  const draft = () => web({ connectionStatus: "PENDING", platformMeta: null });
  it("a draft (PENDING, never seen on a site) does not block the Shopify chat and is the one to retire", () => {
    const f = facts([draft(), shop(false)], true);
    expect(siteChatRefusalOf(f, { channel: "SHOPIFY_LIVE_CHAT", accountId: "sc1" })).toBeNull();
    expect(siteChatDraftsToRetire(f, { channel: "SHOPIFY_LIVE_CHAT" }).map((r) => r.id)).toEqual(["wc1"]);
  });
  it("a PENDING web chat already seen on a site is not a draft: it blocks", () => {
    const seen = web({ connectionStatus: "PENDING" });
    expect(isWebchatDraft(seen)).toBe(false);
    expect(siteChatRefusalOf(facts([seen, shop(false)]), { channel: "SHOPIFY_LIVE_CHAT", accountId: "sc1" })?.code).toBe("site_chat_in_use");
  });
  it("assert returns the drafts to retire when allowed", async () => {
    const rows = [draft(), shop(false)];
    expect((await assertSiteChatMayActivate(fakeDb(rows, []), "t1", { channel: "SHOPIFY_LIVE_CHAT", accountId: "sc1" })).map((r) => r.id)).toEqual(["wc1"]);
  });
});

describe("★ the status", () => {
  it("one active, the rest inactive; web chats on a Shopify workspace are blocked", () => {
    const st = siteChatStatusOf(facts([web({ isActive: false, connectionStatus: "DISCONNECTED" }), shop(true)], true));
    expect(st.active).toMatchObject({ channel: "SHOPIFY_LIVE_CHAT", platform: "shopify", blocked: null });
    expect(st.inactive).toEqual([expect.objectContaining({ channel: "WEBCHAT", blocked: "shopify_app_embed" })]);
    expect(st.activeShops.map((c) => c.accountId)).toEqual(["sc1"]);
  });
  it("two shops on: both in activeShops, active names the first, neither is inactive", () => {
    const st = siteChatStatusOf(facts([shop(true), shop(true, { id: "sc2" }, "other.myshopify.com")], true));
    expect(st.activeShops.map((c) => c.accountId)).toEqual(["sc1", "sc2"]);
    expect(st.active?.accountId).toBe("sc1");
    expect(st.inactive).toEqual([]);
  });
  it("a workspace without Shopify: active is the web chat, activeShops empty", () => {
    const st = siteChatStatusOf(facts([web()]));
    expect(st).toMatchObject({ active: { channel: "WEBCHAT" }, activeShops: [], inactive: [] });
  });
  it("none on: active null", () => {
    expect(siteChatStatusOf(facts([shop(false)])).active).toBeNull();
  });
  it("an older workspace with both on reports the Shopify one on a Shopify workspace", () => {
    expect(siteChatStatusOf(facts([web(), shop(true)], true)).active?.channel).toBe("SHOPIFY_LIVE_CHAT");
  });
  it("web chat with a Woo store is platform woocommerce", () => {
    expect(siteChatStatusOf(facts([web()], false, true)).active?.platform).toBe("woocommerce");
  });
});

describe("★ the facts", () => {
  it("a connected Shopify integration, or a Shopify chat bound to a shop, makes it a Shopify workspace", async () => {
    const a = await readSiteChatFacts(fakeDb([], [{ status: "CONNECTED", config: { shopDomain: "A.myshopify.com" }, integration: { slug: "shopify" } }]), "t1");
    expect(a).toMatchObject({ shopify: true, shopDomain: "a.myshopify.com", woo: false });
    const b = await readSiteChatFacts(fakeDb([shop(false)], []), "t1");
    expect(b).toMatchObject({ shopify: true, shopDomain: "demo.myshopify.com" });
    const c = await readSiteChatFacts(fakeDb([web()], [{ status: "CONNECTED", config: {}, integration: { slug: "woocommerce" } }]), "t1");
    expect(c).toMatchObject({ shopify: false, woo: true });
  });
  it("assert throws the refusal body for a 409", async () => {
    await expect(assertSiteChatMayActivate(fakeDb([shop(true)], []), "t1", { channel: "WEBCHAT" })).rejects.toBeInstanceOf(SiteChatRefusedError);
  });
});
