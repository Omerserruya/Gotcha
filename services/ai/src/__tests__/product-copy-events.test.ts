/** The product copy kept current by webhooks (2026-12-07): Woo registration and events, Shopify product events. */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../services/ai.service", () => ({ generateEmbeddings: vi.fn(async () => []) }));
vi.mock("@chatcenter/shared", async (orig) => ({ ...((await orig()) as any), encryptCredentials: (c: any) => ({ enc: c }) }));
const woo = vi.hoisted(() => ({ withWooVariations: vi.fn(async (_a: string, _b: string, _l: any, ps: any[]) => { for (const p of ps) p._variations = [{ id: 1 }]; }), allowed: vi.fn(() => true) }));
vi.mock("../services/connectors/woocommerce.adapter", () => ({
  productLanguage: (_a: any, c: any) => c?.lang ?? null,
  wooIndexStoreKey: (u: string, l: string | null) => (l ? `${u}|${l}` : u),
  wooProductAllowed: woo.allowed,
  withWooVariations: woo.withWooVariations,
  wooStoreRequest: vi.fn(),
}));

import { ensureWooProductWebhooks, handleWooProductEvent, handleShopifyProductEvent, wooWebhookKeyHash, WOO_PRODUCT_TOPICS } from "../services/product-copy-events.service";
import { _setCopyColumnsReady } from "../services/product-index.service";

const conn = (config: any = {}, credentials: any = {}) => ({ tenantIntegrationId: "ti1", credentials: { consumerKey: "ck", consumerSecret: "cs", ...credentials }, config: { storeUrl: "https://store.example", ...config } });

beforeEach(() => { process.env.WOO_PRODUCT_WEBHOOKS = "on"; _setCopyColumnsReady(true); vi.clearAllMocks(); });
afterEach(() => { delete process.env.WOO_PRODUCT_WEBHOOKS; _setCopyColumnsReady(null); });

describe("ensureWooProductWebhooks", () => {
  const db = (): any => ({ tenantIntegration: { update: vi.fn(async (_q: any) => ({})) } });

  it("off unless WOO_PRODUCT_WEBHOOKS is on", async () => {
    delete process.env.WOO_PRODUCT_WEBHOOKS;
    const request = vi.fn();
    expect(await ensureWooProductWebhooks("t", { load: async () => conn() as any, request, base: "https://app.example" })).toBe("off");
    expect(request).not.toHaveBeenCalled();
  });

  it("registers the four topics to this store's own callback; the key's hash in config, the secret encrypted in credentials", async () => {
    let n = 0;
    const request: any = vi.fn(async () => ({ id: ++n }));
    const d = db();
    const keys = ["K".repeat(43), "S".repeat(43)];
    const out = await ensureWooProductWebhooks("t", { load: async () => conn() as any, request, db: d, base: "https://app.example", random: () => keys.shift()!, now: Date.parse("2026-12-07T10:00:00Z") });
    expect(out).toBe("registered");
    const posts = request.mock.calls.filter((c: any) => c[1] === "POST");
    expect(posts.map((c: any) => c[3].topic)).toEqual([...WOO_PRODUCT_TOPICS]);
    expect(posts[0][2]).toBe("https://store.example/wp-json/wc/v3/webhooks");
    expect(posts[0][3]).toMatchObject({ delivery_url: `https://app.example/api/webhook/integrations/woocommerce/${"K".repeat(43)}`, secret: "S".repeat(43), status: "active" });
    const data = d.tenantIntegration.update.mock.calls[0][0].data;
    expect(data.config.productWebhooks).toEqual({ state: "active", at: "2026-12-07T10:00:00.000Z", hookIds: ["1", "2", "3", "4"], keyHash: wooWebhookKeyHash("K".repeat(43)) });
    expect(data.credentials).toEqual({ enc: expect.objectContaining({ consumerKey: "ck", productWebhookSecret: "S".repeat(43) }) });
    expect(JSON.stringify(data.config)).not.toContain("S".repeat(43));
  });

  it("★ a read-only key: no_permission recorded, no secret stored, retried only after a day", async () => {
    const request: any = vi.fn(async () => { throw new Error("woocommerce_401: {\"code\":\"woocommerce_rest_cannot_create\"}"); });
    const d = db();
    expect(await ensureWooProductWebhooks("t", { load: async () => conn() as any, request, db: d, base: "https://app.example", now: 0 })).toBe("no_permission");
    const data = d.tenantIntegration.update.mock.calls[0][0].data;
    expect(data.config.productWebhooks.state).toBe("no_permission");
    expect(data.credentials).toBeUndefined();
    const later = vi.fn();
    expect(await ensureWooProductWebhooks("t", { load: async () => conn({ productWebhooks: { state: "no_permission", at: new Date(3600_000).toISOString() } }) as any, request: later, db: d, base: "https://app.example", now: 2 * 3600_000 })).toBe("no_permission");
    expect(later).not.toHaveBeenCalled();
  });

  it("active and checked within a day: nothing asked; a hook Woo disabled is replaced, the old ones deleted first", async () => {
    const state = { state: "active", at: new Date(0).toISOString(), hookIds: ["7", "8", "9", "10"], keyHash: "x" };
    const quiet = vi.fn();
    expect(await ensureWooProductWebhooks("t", { load: async () => conn({ productWebhooks: state }, { productWebhookSecret: "s" }) as any, request: quiet, db: db(), base: "https://app.example", now: 3600_000 })).toBe("active");
    expect(quiet).not.toHaveBeenCalled();
    let n = 20;
    const request: any = vi.fn(async (_a: string, method: string) => (method === "GET" ? { status: "disabled" } : method === "POST" ? { id: ++n } : null));
    expect(await ensureWooProductWebhooks("t", { load: async () => conn({ productWebhooks: state }, { productWebhookSecret: "s" }) as any, request, db: db(), base: "https://app.example", now: 2 * 86_400_000 })).toBe("registered");
    const methods = request.mock.calls.map((c: any) => `${c[1]} ${String(c[2]).replace("https://store.example/wp-json/wc/v3", "")}`);
    expect(methods.slice(0, 5)).toEqual(["GET /webhooks/7", "DELETE /webhooks/7?force=true", "DELETE /webhooks/8?force=true", "DELETE /webhooks/9?force=true", "DELETE /webhooks/10?force=true"]);
  });

  it("a partial registration is rolled back and recorded as failed", async () => {
    let n = 0;
    const request: any = vi.fn(async (_a: string, method: string) => { if (method === "POST" && ++n === 3) throw new Error("woocommerce_500: x"); return method === "POST" ? { id: n } : null; });
    const d = db();
    expect(await ensureWooProductWebhooks("t", { load: async () => conn() as any, request, db: d, base: "https://app.example" })).toBe("failed");
    expect(request.mock.calls.filter((c: any) => c[1] === "DELETE")).toHaveLength(3);
    expect(d.tenantIntegration.update.mock.calls[0][0].data.config.productWebhooks.state).toBe("failed");
  });
});

describe("handleWooProductEvent", () => {
  const deps = (extra: any = {}) => ({ load: async () => conn({ lang: "he" }) as any, upsert: vi.fn(async () => "embedded" as const), remove: vi.fn(async () => 1), request: vi.fn(), ...extra });

  it("an update: variations read, upserted into this store's copy", async () => {
    const d = deps();
    const p = { id: 12, type: "variable", lang: "he", variations: [1] };
    expect(await handleWooProductEvent("t", "product.updated", p, d)).toBe("embedded");
    expect(woo.withWooVariations).toHaveBeenCalled();
    expect(d.upsert).toHaveBeenCalledWith({ tenantId: "t", storeKey: "https://store.example|he", product: expect.objectContaining({ id: 12, _variations: [{ id: 1 }] }) });
  });

  it("a delete removes; a variation's event re-reads its parent; another language is left alone", async () => {
    const d = deps({ request: vi.fn(async () => ({ id: 12, type: "simple", lang: "he" })) });
    expect(await handleWooProductEvent("t", "product.deleted", { id: 12 }, d)).toBe("removed:1");
    expect(d.remove).toHaveBeenCalledWith({ tenantId: "t", storeKey: "https://store.example|he", productId: "12" });
    await handleWooProductEvent("t", "product.updated", { id: 121, parent_id: 12 }, d);
    expect(d.request.mock.calls[0][2]).toBe("https://store.example/wp-json/wc/v3/products/12?lang=he");
    expect(d.upsert).toHaveBeenCalledWith(expect.objectContaining({ product: expect.objectContaining({ id: 12 }) }));
    expect(await handleWooProductEvent("t", "product.updated", { id: 13, lang: "en" }, d)).toBe("other_language");
  });

  it("a product outside the store's allowed categories leaves the copy", async () => {
    woo.allowed.mockReturnValueOnce(false);
    const d = deps();
    expect(await handleWooProductEvent("t", "product.updated", { id: 14, lang: "he" }, d)).toBe("removed:1");
    expect(d.upsert).not.toHaveBeenCalled();
  });

  it("no store connected, or a malformed id: nothing written", async () => {
    const d = deps({ load: async () => null });
    expect(await handleWooProductEvent("t", "product.updated", { id: 1 }, d)).toBe("not_connected");
    expect(await handleWooProductEvent("t", "product.updated", { id: "1;drop" }, deps())).toBe("ignored");
  });
});

describe("handleShopifyProductEvent", () => {
  const deps = (extra: any = {}) => ({
    load: async () => ({ credentials: { accessToken: "x" }, config: { shopDomain: "a.myshopify.com" } }) as any,
    readShopify: vi.fn(async (_c: any, _cfg: any, ids: string[]) => ids.map((id) => ({ id, title: "P", status: "active", variants: [] }))),
    upsert: vi.fn(async () => "unchanged" as const),
    remove: vi.fn(async () => 1),
    byInventoryItem: vi.fn(async () => ["55"]),
    ...extra,
  });

  it("an update reads the product once by id and upserts it into this shop's copy", async () => {
    const d = deps();
    expect(await handleShopifyProductEvent("t", "a.myshopify.com", "products/update", { id: 55 }, d)).toBe("unchanged");
    expect(d.readShopify).toHaveBeenCalledWith({ accessToken: "x" }, { shopDomain: "a.myshopify.com" }, ["55"]);
    expect(d.upsert).toHaveBeenCalledWith({ tenantId: "t", storeKey: "shopify:a.myshopify.com", product: expect.objectContaining({ id: "55" }) });
  });

  it("a product no longer active, or deleted, leaves the copy", async () => {
    const d = deps({ readShopify: vi.fn(async () => []) });
    expect(await handleShopifyProductEvent("t", "a.myshopify.com", "products/update", { id: 55 }, d)).toBe("removed:1");
    expect(await handleShopifyProductEvent("t", "a.myshopify.com", "products/delete", { id: 56 }, deps())).toBe("removed:1");
  });

  it("an inventory event finds its product through the copy's variants (this shop only) and reads it again", async () => {
    const d = deps();
    await handleShopifyProductEvent("t", "a.myshopify.com", "inventory_levels/update", { inventory_item_id: 9001, available: 3 }, d);
    expect(d.byInventoryItem).toHaveBeenCalledWith("t", "shopify:a.myshopify.com", "9001");
    expect(d.readShopify.mock.calls[0][2]).toEqual(["55"]);
  });

  it("several events for one product at once share one read", async () => {
    let release!: () => void;
    const d = deps({ readShopify: vi.fn(() => new Promise<any[]>((r) => { release = () => r([{ id: "55", status: "active", variants: [] }]); })) });
    const a = handleShopifyProductEvent("t", "a.myshopify.com", "products/update", { id: 55 }, d);
    const b = handleShopifyProductEvent("t", "a.myshopify.com", "inventory_levels/update", { inventory_item_id: 1 }, d);
    await new Promise((r) => setTimeout(r, 0));
    release();
    await Promise.all([a, b]);
    expect(d.readShopify).toHaveBeenCalledTimes(1);
  });
});
