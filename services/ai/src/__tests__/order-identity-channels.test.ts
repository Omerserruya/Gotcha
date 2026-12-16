/** Hotfix 2026-12-16 (AMITTA): blank selectors through the dispatcher, on the live line. */
import { describe, it, expect, vi, beforeEach } from "vitest";

const prismaMock = vi.hoisted(() => ({
  conversation: { findFirst: vi.fn() },
  contact: { findFirst: vi.fn() },
  aIAgent: { findFirst: vi.fn() },
  customerVerification: { findMany: vi.fn(async (): Promise<any[]> => []) },
  auditLog: { create: vi.fn(async () => ({})) },
  tenantIntegration: { findFirst: vi.fn(), findUnique: vi.fn(), update: vi.fn(async () => ({})) },
}));
vi.mock("@chatcenter/shared", () => ({
  readDurableSetting: async () => null,
  writeDurableSetting: async () => undefined,
  settingCacheKey: (t: string, k: string) => `tenant:${t}:${k}`,
  shopifyApiVersion: () => "2026-07",
  checkShopifyResponseVersion: () => ({ ok: true, served: "2026-07" }),
  metaGraphBaseUrl: (legacy?: string) => legacy || "https://graph.facebook.com/v24.0",
  stripeVersionHeader: () => ({ "Stripe-Version": "2026-02-25.clover" }),
  prisma: prismaMock,
  encryptCredentials: (v: unknown) => v,
  decryptCredentials: (v: unknown) => v,
  assertPublicUrl: vi.fn(async () => {}),
  autoLinkByShopifyCustomer: vi.fn(async () => ({ outcome: "no_match" })),
  autoLinkByIdentifier: vi.fn(async () => ({ outcome: "no_match" })),
}));

import { executeAdapterTool, __resetRateLimits } from "../services/connectors/integration-framework";
import "../services/connectors/woocommerce.adapter";

let calls: Array<{ url: string }> = [];
function store(body: unknown = []) {
  calls = [];
  (globalThis as any).fetch = vi.fn(async (url: string) => {
    calls.push({ url: String(url) });
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => body, text: async () => JSON.stringify(body) };
  });
}

function conversation(channel: string, externalId: string, verification: boolean) {
  // Only real Conversation fields, and only the selected ones (2026-12-15: a select of "aiAgentId", no such field,
  // passed here and threw on dev).
  const row: Record<string, unknown> = { customerExternalId: externalId, channel, assignedAiAgentId: "ag1" };
  prismaMock.conversation.findFirst.mockImplementation((async (a: any) => {
    if (!a?.select) return row;
    const unknown = Object.keys(a.select).filter((k) => !(k in row) && !["id", "tenantId", "status", "isTest"].includes(k));
    if (unknown.length) throw new Error(`Unknown field ${unknown.join(",")} for select statement on model Conversation`);
    return Object.fromEntries(Object.keys(a.select).map((k) => [k, row[k]]));
  }) as any);
  prismaMock.aIAgent.findFirst.mockResolvedValue({ interactiveMessages: { orderVerification: { enabled: verification } } });
}

beforeEach(() => {
  vi.clearAllMocks();
  __resetRateLimits();
  prismaMock.contact.findFirst.mockResolvedValue(null);
  prismaMock.customerVerification.findMany.mockResolvedValue([]);
  prismaMock.tenantIntegration.findFirst.mockResolvedValue({
    id: "ti1", status: "CONNECTED", credentials: { consumerKey: "ck", consumerSecret: "cs" },
    config: { storeUrl: "https://shop.example.com" }, integration: { slug: "woocommerce" },
  });
  store();
});

const run = (tool: string, args: Record<string, unknown>) =>
  executeAdapterTool({ tenantId: "t1", conversationId: "conv1", accessScope: "customer", toolFunctionName: `woocommerce.${tool}`, args });

describe("★ a blank selector is no selector (2026-12-16, AMITTA: 7 of 7 lookups refused on email:\"\")", () => {
  it("WhatsApp sender's phone + email \"\" + customer_id \"\": allowed, never judged as a foreign email", async () => {
    conversation("WHATSAPP", "972501234567", false);
    const r: any = await run("list_customer_orders", { phone: "+972501234567", email: "", customer_id: "" });
    expect(r.ok).toBe(true);
    // Only the call's own ok row; no security denial.
    expect(prismaMock.auditLog.create.mock.calls.map((c: any) => c[0].data.action)).toEqual(["adapter.ok.woocommerce.list_customer_orders"]);
    expect((prismaMock.auditLog.create.mock.calls[0] as any)[0].data.metadata.args).toEqual({ phone: "+972501234567" });
    expect(calls.length).toBeGreaterThan(0);
  });
  it("only blanks: the sender's own phone is filled in", async () => {
    // Another sender: the previous case's answer is cached for the same lookup.
    conversation("WHATSAPP", "972521112233", false);
    const r: any = await run("list_customer_orders", { email: "  ", customer_id: "" });
    expect(r.ok).toBe(true);
    expect(calls.some((c) => c.url.includes("search=521112233"))).toBe(true);
  });
  it("a real email that is not theirs is still refused", async () => {
    conversation("WHATSAPP", "972501234567", false);
    const r: any = await run("list_customer_orders", { phone: "+972501234567", email: "someone@else.example" });
    expect(r).toMatchObject({ ok: false, failure: "refused" });
    expect(calls).toHaveLength(0);
  });
});

describe("★ a parcel tracking number is never an order number (2026-12-16, AMITTA)", () => {
  it("RR123456789IL as the order: refused before the store, with a re-ask", async () => {
    conversation("WHATSAPP", "972531112233", false);
    const r: any = await run("get_order", { order_id: "RR123456789IL" });
    expect(r).toMatchObject({ ok: false, failure: "refused" });
    expect(r.reason).toMatch(/^order_ref_is_tracking: /);
    expect(calls).toHaveLength(0);
  });
});
