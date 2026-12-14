/** Shopify complementary_products with bought together (Instagram plan item 1, 2026-12-14). */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@chatcenter/shared", () => ({
  // Durable tenant settings (business hours, auto-greeting, SLA). Exhaustive
  // mocks of this barrel must supply them or the read path throws instead of
  // returning "not configured". Default: nothing configured.
  readDurableSetting: async () => null,
  writeDurableSetting: async () => undefined,
  settingCacheKey: (t: string, k: string) => `tenant:${t}:${k}`,
  // Version pins now live in shared modules, so exhaustive mocks of this
  // barrel must supply them. Returning the real defaults keeps any URL the
  // code builds meaningful instead of "undefined/...".
  shopifyApiVersion: () => "2026-07",
  checkShopifyResponseVersion: () => ({ ok: true, served: "2026-07" }),
  metaGraphBaseUrl: (legacy?: string) => legacy || "https://graph.facebook.com/v24.0",
  stripeVersionHeader: () => ({ "Stripe-Version": "2026-02-25.clover" }),
  // The adapter only calls assertPublicUrl (SSRF guard). integration-framework
  // (pulled in via registerAdapter) references prisma/encryption at call time
  // only, so inert stubs are enough for module load.
  assertPublicUrl: vi.fn(async () => {}),
  prisma: {},
  encryptCredentials: (v: unknown) => v,
  decryptCredentials: (v: unknown) => v,
}));

const BT = vi.hoisted(() => ({ rows: [] as any[], calls: [] as any[], kinds: [] as string[], kindCalls: [] as any[] }));
vi.mock("../services/bought-together.service", async (orig) => ({
  ...((await orig()) as any),
  boughtTogether: async (...a: any[]) => { BT.calls.push(a); return BT.rows; },
  kindPartners: async (...a: any[]) => { BT.kindCalls.push(a); return BT.kinds; },
}));

import ShopifyAdapter from "../services/connectors/shopify.adapter";

const CTX = { tenantId: "t1", tenantIntegrationId: "ti1" } as any;
const node = (id: number, o: any = {}) => ({
  legacyResourceId: String(id), title: `P${id}`, status: "ACTIVE", productType: o.type ?? "Hat",
  variants: { nodes: [{ legacyResourceId: `${id}1`, price: "50.00", availableForSale: o.available ?? true }] },
});
function stub(o: { curated?: string[] } = {}) {
  const asked: string[] = [];
  (globalThis as any).fetch = vi.fn(async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}"));
    const q = String(body.query);
    asked.push(q.includes("ProductComplements") ? "anchor" : q.includes("ProductsByIds") ? `ids:${body.variables.ids.map((g: string) => g.split("/").pop()).join(",")}` : q.includes("CollectionProducts") ? "collection" : "other");
    const data = q.includes("ProductComplements")
      ? { product: { ...node(1, { type: "Hoodie" }), metafield: o.curated ? { value: JSON.stringify(o.curated) } : null, collections: { nodes: [{ id: "gid://shopify/Collection/9" }] } } }
      : q.includes("ProductsByIds")
        ? { nodes: body.variables.ids.map((g: string) => { const id = Number(g.split("/").pop()); return id === 3 ? node(3, { available: false }) : node(id); }) }
        : q.includes("CollectionProducts") ? { collection: { products: { nodes: [node(7, { type: "Scarf" })] } } } : {};
    return { ok: true, status: 200, json: async () => ({ data }), text: async () => JSON.stringify({ data }), headers: { get: () => null } } as any;
  });
  return asked;
}
const run = (args: any): Promise<any[]> => ShopifyAdapter.execute({ ctx: CTX, toolName: "complementary_products", args, credentials: { accessToken: "shpat_test" }, config: { shopDomain: "test-shop.myshopify.com" } } as any) as Promise<any[]>;

beforeEach(() => { BT.rows = []; BT.calls = []; BT.kinds = []; BT.kindCalls = []; });

describe("★ Shopify complementary_products: merchant, then bought together, then inferred", () => {
  it("bought together, in stock, the most frequent first, with its share; asked for this store's key", async () => {
    BT.rows = [{ partnerId: "4", confidence: 0.62 }, { partnerId: "3", confidence: 0.5 }, { partnerId: "5", confidence: 0.2 }];
    stub();
    const out: any[] = await run({ product_id: "1" });
    expect(out.map((p) => [String(p.id), p.recommendation_source, p.bought_together_share])).toEqual([["4", "bought_together", 62], ["5", "bought_together", 20]]);
    expect(BT.calls[0].slice(0, 3)).toEqual(["t1", "shopify:test-shop.myshopify.com", "1"]);
  });
  it("the merchant's list wins; no pairs: inferred as before", async () => {
    BT.rows = [{ partnerId: "4", confidence: 0.9 }];
    stub({ curated: ["gid://shopify/Product/6"] });
    expect((await run({ product_id: "1" })).map((p: any) => p.recommendation_source)).toEqual(["merchant"]);
    expect(BT.calls).toEqual([]);
    BT.rows = [];
    stub();
    expect((await run({ product_id: "1" })).map((p: any) => [String(p.id), p.recommendation_source])).toEqual([["7", "inferred"]]);
  });
  it("★ a new product with no pairs: products of the kinds bought with its kind, in stock, no share; then inferred", async () => {
    BT.kinds = ["3", "8"];
    stub();
    const out: any[] = await run({ product_id: "1" });
    expect(out.map((p) => [String(p.id), p.recommendation_source, "bought_together_share" in p])).toEqual([["8", "bought_together_kind", false]]);
    expect(BT.kindCalls[0].slice(0, 3)).toEqual(["t1", "shopify:test-shop.myshopify.com", "1"]);
    BT.rows = [{ partnerId: "4", confidence: 0.6 }];
    BT.kindCalls = [];
    stub();
    await run({ product_id: "1" });
    expect(BT.kindCalls).toEqual([]);
  });
});
