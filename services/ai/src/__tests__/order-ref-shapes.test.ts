/** Order refs that are not orders, and a return lookup with no order (2026-12-16, AMITTA). */
import { describe, it, expect, vi } from "vitest";
vi.mock("@chatcenter/shared", () => ({
  readDurableSetting: async () => null, writeDurableSetting: async () => undefined,
  settingCacheKey: (t: string, k: string) => `tenant:${t}:${k}`, shopifyApiVersion: () => "2026-07",
  checkShopifyResponseVersion: () => ({ ok: true, served: "2026-07" }),
  metaGraphBaseUrl: (legacy?: string) => legacy || "https://graph.facebook.com/v24.0",
  stripeVersionHeader: () => ({ "Stripe-Version": "2026-02-25.clover" }), assertPublicUrl: vi.fn(async () => {}),
  prisma: {}, encryptCredentials: (v: unknown) => v, decryptCredentials: (v: unknown) => v,
}));
import { classifyOrderIdentifier, orderIdentifierFromArgs } from "../services/connectors/shopify-order-identifier";
import ShopifyAdapter from "../services/connectors/shopify.adapter";

describe("parcel numbers", () => {
  it.each(["RR123456789IL", "rr123456789il", "RR 123 456 789 IL", "CP123456789IL", "LX123456789CN"])("%s is not an order", (v) => {
    const r = classifyOrderIdentifier(v);
    expect(r.kind).toBe("malformed");
    expect(r.detail).toMatch(/parcel tracking number/);
    expect(orderIdentifierFromArgs({ order_name: v }).kind).toBe("malformed");
  });
  it.each(["#2792", "2792", "AM2792", "1234567890123"])("%s is still an order ref", (v) => {
    expect(classifyOrderIdentifier(v).kind).not.toBe("malformed");
  });
});

describe("check_return_status names its order", () => {
  it("the description says the order is required, like the order actions", () => {
    const def: any = ShopifyAdapter.tools().find((t: any) => t.name === "shopify.check_return_status");
    expect(def.description).toMatch(/REQUIRED: supply either order_id or order_name/);
  });
  it("called with {}: a re-ask, not a bare error", async () => {
    await expect(ShopifyAdapter.execute({ toolName: "check_return_status", args: {}, credentials: { accessToken: "x" }, config: { shopDomain: "s.myshopify.com" }, tenantId: "T" } as any))
      .rejects.toThrow(/^order_id_or_name_required: no order was named\. Ask the customer for the order number/);
  });
});
