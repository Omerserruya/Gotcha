/**
 * Orders older than 60 days on a Shopify grant without read_all_orders (2026-12-16, AMITTA): Shopify does not show
 * them, and "order_not_found" made the AI say there was no such order. With the grant read and read_all_orders
 * absent, the reason is order_outside_window: never "does not exist", hand over.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const P = vi.hoisted(() => ({
  config: {} as Record<string, any>,
  auditLog: { create: vi.fn(async () => ({})) },
  tenantIntegration: {
    findFirst: vi.fn(async () => ({ id: "ti1", status: "CONNECTED", credentials: { accessToken: "x" }, config: P.config, integration: { slug: "shopify" } })),
    update: vi.fn(async () => ({})),
    updateMany: vi.fn(async () => ({ count: 0 })),
  },
}));
vi.mock("@chatcenter/shared", () => ({
  prisma: P,
  encryptCredentials: (x: any) => x,
  decryptCredentials: (x: any) => x,
  isShopifyAuthorized: async () => true,
  shopifyCapabilityForTool: () => "orders",
}));

import { executeAdapterTool, registerAdapter, __resetRateLimits, outsideOrderWindow, ORDER_OUTSIDE_WINDOW } from "../services/connectors/integration-framework";

registerAdapter({
  slug: "shopify",
  tools: () => [{ name: "shopify.get_order", description: "", parameters: {}, category: "READ", riskLevel: "LOW" } as any],
  execute: vi.fn(async () => { throw new Error("order_not_found"); }),
} as any);
const lookup = () => executeAdapterTool({ tenantId: "T", toolFunctionName: "shopify.get_order", args: { order_name: "#1501" } });

beforeEach(() => { __resetRateLimits(); P.config = {}; });

describe("★ an order Shopify does not show (2026-12-16, AMITTA)", () => {
  it("grant read, no read_all_orders: order_outside_window, told never to say it does not exist", async () => {
    P.config = { capabilityState: { grantedScopes: ["read_orders", "read_customers"], status: "ok", lastCheckedAt: new Date().toISOString() } };
    const r: any = await lookup();
    expect(r).toMatchObject({ ok: false, reason: ORDER_OUTSIDE_WINDOW });
    expect(r.reason).toMatch(/^order_outside_window: .*older than 60 days.*Do not say the order does not exist.*hand the conversation over/);
  });
  it("read_all_orders granted: a missing order is just not found", async () => {
    P.config = { capabilityState: { grantedScopes: ["read_orders", "read_all_orders"] } };
    expect(((await lookup()) as any).reason).toBe("order_not_found");
  });
  it("grant never read: no claim either way", async () => {
    expect(((await lookup()) as any).reason).toBe("order_not_found");
    expect(outsideOrderWindow(null)).toBe(false);
    expect(outsideOrderWindow({ grantedScopes: ["read_orders"] })).toBe(true);
  });
});
