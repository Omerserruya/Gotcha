/**
 * The GOTCHA web chat on a Shopify store gets the same product cards as the Shopify chat (2026-12-16, Omer: "the
 * chat is ONE"; AMITTA's web chat had no_card_channel). One card path: the same staging and the same record.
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
  conv: { current: null as any },
  account: { current: null as any },
  woo: { current: null as any },
  store: { current: null as any },
  snapshots: { current: [] as any[] },
  features: { current: {} as Record<string, boolean> },
}));

vi.mock("@chatcenter/shared", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    isFeatureEnabledForTenant: vi.fn(async (_t: string, f: string) => H.features.current[f] !== false),
    prisma: {
      // The Shopify chat's own lookup asks for channel SHOPIFY_LIVE_CHAT: a web chat is not one.
      conversation: { findFirst: vi.fn(async (q: any) => (q?.where?.channel ? null : H.conv.current)) },
      channelAccount: { findFirst: vi.fn(async () => H.account.current) },
      message: { findFirst: vi.fn(async () => null) },
    },
  };
});

vi.mock("../services/website-widget.service", () => ({ connectedWooStore: vi.fn(async () => H.woo.current) }));

vi.mock("../services/shopify-catalog.service", () => ({
  resolveShopifyStore: vi.fn(async () => H.store.current),
  getProductSnapshot: vi.fn(async () => ({ ok: true, store: H.store.current.store, data: H.snapshots.current[0] })),
  getProductSnapshots: vi.fn(async () => ({ ok: true, store: H.store.current.store, data: H.snapshots.current })),
}));

import { prepareShopifyTurn, prepareWebchatShopifyTurn } from "../services/shopify-chat-turn.service";
import { buildProductSnapshot, webchatSeedConfig } from "@chatcenter/shared";

const SHOP = "demo-store.myshopify.com";
const snap = () =>
  buildProductSnapshot({
    shopDomain: SHOP,
    currency: "ILS",
    product: {
      id: 111, title: "Charm bracelet", handle: "charm-bracelet", status: "active", vendor: "Demo",
      image: { src: "https://cdn.shopify.com/s/files/1/x.jpg" }, options: [{ name: "Size" }],
      variants: [{ id: 9001, title: "S", price: "120.00", available: true, option1: "S" }],
    },
  })!;
const webchat = (productsOn = true, addToCart = true) => {
  const c: any = webchatSeedConfig("he");
  c.commerce = { ...c.commerce, productMessagingEnabled: productsOn, addToCartEnabled: addToCart };
  return { id: "wc1", tenantId: "t1", externalId: "widget_x", displayName: "Site chat", connectionStatus: "CONNECTED", credentials: c, createdAt: new Date(), updatedAt: new Date() };
};

beforeEach(() => {
  vi.clearAllMocks();
  H.conv.current = { channel: "WEBCHAT", channelAccountId: "wc1" };
  H.account.current = webchat();
  H.woo.current = null;
  H.store.current = { ok: true, store: { tenantIntegrationId: "ti1", shopDomain: SHOP, currency: "ILS" } };
  H.snapshots.current = [snap()];
  H.features.current = {};
});

describe("★ the web chat on a Shopify store gets cards", () => {
  it("stages the same Shopify product record the Shopify chat stages, on the web chat's account", async () => {
    const turn = await prepareShopifyTurn({ tenantId: "t1", conversationId: "c1" });
    expect(turn?.productMessagingEnabled).toBe(true);
    expect(turn?.channel.id).toBe("wc1");
    expect(turn?.channel.config.shopDomain).toBe(SHOP);
    const r = await turn!.sendShopifyProducts!({ products: [{ productId: "111" }] } as any);
    expect(r.ok).toBe(true);
    expect(turn!.staged).toHaveLength(1);
    expect(JSON.stringify(turn!.staged[0])).toContain("charm-bracelet");
  });

  it("no add to cart: the web chat's cart path is the Woo link, so the card shows and links", async () => {
    const turn = await prepareWebchatShopifyTurn({ tenantId: "t1", conversationId: "c1" });
    expect(turn?.channel.config.commerce.addToCartEnabled).toBe(false);
    await turn!.sendShopifyProducts!({ products: [{ productId: "111" }] } as any);
    expect(JSON.stringify(turn!.staged[0])).toMatch(/"addToCartEnabled":false/);
  });

  it("an invented id stages nothing", async () => {
    H.snapshots.current = [];
    const turn = await prepareWebchatShopifyTurn({ tenantId: "t1", conversationId: "c1" });
    const r = await turn!.sendShopifyProducts!({ products: [{ productId: "999" }] } as any);
    expect(r.ok).toBe(false);
    expect(turn!.staged).toHaveLength(0);
  });
});

describe("★ when it stays out", () => {
  it("products off on the web chat: no turn", async () => {
    H.account.current = webchat(false);
    expect(await prepareShopifyTurn({ tenantId: "t1", conversationId: "c1" })).toBeNull();
  });
  it("a Woo store is connected: the Woo turn answers, not this one", async () => {
    H.woo.current = { storeUrl: "https://shop.example" };
    expect(await prepareShopifyTurn({ tenantId: "t1", conversationId: "c1" })).toBeNull();
  });
  it("no Shopify store connected: no turn", async () => {
    H.store.current = { ok: false, reason: "not_connected" };
    expect(await prepareShopifyTurn({ tenantId: "t1", conversationId: "c1" })).toBeNull();
  });
  it("not a web chat: no turn", async () => {
    H.conv.current = { channel: "WHATSAPP", channelAccountId: "wa1" };
    expect(await prepareShopifyTurn({ tenantId: "t1", conversationId: "c1" })).toBeNull();
  });
  it("the product-messaging feature off: a turn with no card sender, like the Shopify chat", async () => {
    H.features.current = { SHOPIFY_PRODUCT_MESSAGING: false, shopify_product_messaging: false };
    const turn = await prepareWebchatShopifyTurn({ tenantId: "t1", conversationId: "c1" });
    expect(turn?.productMessagingEnabled).toBe(false);
    expect(turn?.sendShopifyProducts).toBeUndefined();
  });
});
