/**
 * The product index sync and the store's product events refresh the token as executeAdapterTool does (2026-12-08,
 * prod on 0c85a804: Shopify expiring offline tokens last about an hour; the sync and the events read the stored
 * token as it was, so after an hour every read was shopify_401 and three stores' copies stopped being refreshed,
 * while the same stores' adapter calls refreshed and worked).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const { updates } = vi.hoisted(() => ({ updates: [] as any[] }));
vi.mock("../services/ai.service", () => ({ generateEmbeddings: vi.fn(async () => []) }));
vi.mock("@chatcenter/shared", async (orig) => {
  const actual: any = await orig();
  return {
    ...actual,
    encryptCredentials: (c: any) => c,
    prisma: { ...actual.prisma, tenantIntegration: { update: vi.fn(async (a: any) => { updates.push(a); return {}; }) } },
  };
});

import { withFreshCredentials, registerAdapter, type ProviderAdapter } from "../services/connectors/integration-framework";
import { syncAllProductIndexes } from "../services/product-index-sync.service";
import { handleShopifyProductEvent } from "../services/product-copy-events.service";

const PAST = () => new Date(Date.now() - 60_000).toISOString();
const LATER = () => new Date(Date.now() + 3_600_000).toISOString();
let refreshes = 0;
const fake: ProviderAdapter = {
  slug: "shopify",
  migratesLegacyCredentials: true,
  tools: () => [],
  execute: async () => ({}),
  refreshTokens: async () => { refreshes++; return { accessToken: `new${refreshes}`, refreshToken: `rt${refreshes}`, expiresAt: new Date(Date.now() + 3_600_000) }; },
} as any;
registerAdapter(fake);

const conn = (creds: Record<string, any>, status = "CONNECTED") => ({ tenantIntegrationId: "ti1", credentials: creds, config: { shop: "s.myshopify.com" }, status, expiresAt: null });

beforeEach(() => { refreshes = 0; updates.length = 0; });

describe("★ withFreshCredentials", () => {
  it("★ an expired token is refreshed before the read, and the rotated token is saved", async () => {
    const seen: string[] = [];
    const out = await withFreshCredentials(conn({ accessToken: "old", refreshToken: "rt", expiresAt: PAST() }), "shopify", async (c) => { seen.push(c.accessToken); return "ok"; });
    expect(out).toBe("ok");
    expect(seen).toEqual(["new1"]);
    expect(updates[0]).toMatchObject({ where: { id: "ti1" }, data: { credentials: { accessToken: "new1", refreshToken: "rt1" } } });
  });
  it("★ a 401 on a token that looked valid: one forced refresh, one retry", async () => {
    const seen: string[] = [];
    const out = await withFreshCredentials(conn({ accessToken: "old", refreshToken: "rt", expiresAt: LATER() }), "shopify", async (c) => {
      seen.push(c.accessToken);
      if (c.accessToken === "old") throw new Error("shopify_401: [API] Invalid API key or access token");
      return "ok";
    });
    expect(out).toBe("ok");
    expect(seen).toEqual(["old", "new1"]);
  });
  it("a second 401 is not retried again", async () => {
    let calls = 0;
    await expect(withFreshCredentials(conn({ accessToken: "old", refreshToken: "rt", expiresAt: LATER() }), "shopify", async () => { calls++; throw new Error("shopify_401"); })).rejects.toThrow("shopify_401");
    expect(calls).toBe(2);
  });
  it("another error is not an auth error: no refresh, no retry", async () => {
    let calls = 0;
    await expect(withFreshCredentials(conn({ accessToken: "old", refreshToken: "rt", expiresAt: LATER() }), "shopify", async () => { calls++; throw new Error("DNS resolution failed"); })).rejects.toThrow("DNS");
    expect(calls).toBe(1);
    expect(refreshes).toBe(0);
  });
  it("a provider without an adapter reads with the stored credentials", async () => {
    const seen: any[] = [];
    await withFreshCredentials(conn({ consumerKey: "ck" }), "nosuch", async (c) => { seen.push(c); });
    expect(seen).toEqual([{ consumerKey: "ck" }]);
  });
});

describe("★ the sync and the Shopify events read with the refreshed token", () => {
  it("★ the 4-hour sync: an expired Shopify token is refreshed and the catalogue read with the new one", async () => {
    const tokens: string[] = [];
    const r = await syncAllProductIndexes({
      stores: async () => [{ tenantId: "t1", slug: "shopify" }],
      load: (async () => conn({ accessToken: "old", refreshToken: "rt", expiresAt: PAST() })) as any,
      readers: { shopify: async (c) => { tokens.push(c.accessToken); return { storeKey: "shopify:s.myshopify.com", products: [], complete: true }; } },
      sync: (async () => ({ total: 0, embedded: 0, removed: 0 })) as any,
    });
    expect(tokens).toEqual(["new1"]);
    expect(r[0].result).toMatchObject({ total: 0 });
  });
  it("★ a product event: the 401 refreshes once and the product is read again", async () => {
    const tokens: string[] = [];
    const upsert = vi.fn(async () => "upserted");
    const out = await handleShopifyProductEvent("t1", "s.myshopify.com", "products/update", { id: 42 }, {
      load: (async () => conn({ accessToken: "old", refreshToken: "rt", expiresAt: LATER() })) as any,
      readShopify: async (c) => { tokens.push(c.accessToken); if (c.accessToken === "old") throw new Error("shopify_401: Invalid API key or access token"); return [{ id: 42 }]; },
      upsert: upsert as any,
    });
    expect(tokens).toEqual(["old", "new1"]);
    expect(out).toBe("upserted");
  });
});
