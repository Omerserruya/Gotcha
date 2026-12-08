/** WooCommerce product webhooks (2026-12-07, the product copy): the key finds the store, Woo's signature is checked, then ai. */
import { describe, it, expect, vi } from "vitest";
import express from "express";
import request from "supertest";
import crypto from "crypto";

const X = vi.hoisted(() => ({ cross: false }));
vi.mock("@chatcenter/shared", async (orig) => ({
  ...((await orig()) as any),
  getInternalServiceKey: () => "internal-key",
  withCrossTenantAccess: async (fn: any) => { X.cross = true; try { return await fn(); } finally { X.cross = false; } },
}));
import { wooProductWebhookRouter, wooWebhookKeyHash, verifyWooSignature } from "../routes/woo-product-webhook";

const KEY_A = "a".repeat(43);
const KEY_B = "b".repeat(43);
const stores: Record<string, { tenantId: string; secret: string }> = {
  [wooWebhookKeyHash(KEY_A)]: { tenantId: "tA", secret: "secret-A" },
  [wooWebhookKeyHash(KEY_B)]: { tenantId: "tB", secret: "secret-B" },
};
const db = () => ({
  tenantIntegration: {
    findFirst: vi.fn(async (q: any) => {
      // As the tenant guard: a query without a tenant id only inside cross-tenant access (dev 2026-12-08).
      if (!X.cross) throw new Error("[TenantGuard] TenantIntegration.findFirst blocked");
      const s = q.where.status === "CONNECTED" && q.where.integration.slug === "woocommerce" ? stores[q.where.config.equals] : null;
      return s ? { tenantId: s.tenantId, credentials: { productWebhookSecret: s.secret } } : null;
    }),
  },
});
const appWith = (f: any) => {
  const a = express();
  a.use("/api/webhook", express.json({ verify: (req: any, _res, buf) => { req.rawBody = buf; } }));
  a.use("/api/webhook", wooProductWebhookRouter({ db: db(), fetch: f, decrypt: (c: any) => c }));
  return a;
};
const sign = (body: string, secret: string) => crypto.createHmac("sha256", secret).update(body).digest("base64");
const settle = () => new Promise((r) => setTimeout(r, 20));
const post = (f: any, key: string, body: object, secret: string | null, topic = "product.updated") => {
  const raw = JSON.stringify(body);
  const r = request(appWith(f)).post(`/api/webhook/integrations/woocommerce/${key}`).set("content-type", "application/json").set("x-wc-webhook-topic", topic);
  if (secret) r.set("x-wc-webhook-signature", sign(raw, secret));
  return r.send(raw);
};

describe("★ WooCommerce product webhook", () => {
  it("a signed event: 200, forwarded to ai with this store's tenant and the payload", async () => {
    const f = vi.fn(async () => ({ ok: true, status: 200 })) as any;
    const r = await post(f, KEY_A, { id: 11, name: "Shirt", sale_price: "80" }, "secret-A");
    expect(r.status).toBe(200);
    await settle();
    const [url, init] = f.mock.calls[0];
    expect(url).toMatch(/\/api\/internal\/woocommerce\/product-events$/);
    expect(JSON.parse(init.body)).toEqual({ tenantId: "tA", topic: "product.updated", payload: { id: 11, name: "Shirt", sale_price: "80" } });
    expect(init.headers["X-Internal-Key"]).toBe("internal-key");
  });

  it("★ a wrong signature (or another store's secret) is 401 and never forwarded", async () => {
    const f = vi.fn() as any;
    expect((await post(f, KEY_A, { id: 11 }, "secret-B")).status).toBe(401);
    expect((await post(f, KEY_A, { id: 11 }, null)).status).toBe(401);
    await settle();
    expect(f).not.toHaveBeenCalled();
  });

  it("★ tenant isolation: each key reaches only its own store's tenant", async () => {
    const f = vi.fn(async () => ({ ok: true, status: 200 })) as any;
    await post(f, KEY_B, { id: 5 }, "secret-B");
    await settle();
    expect(JSON.parse(f.mock.calls[0][1].body).tenantId).toBe("tB");
  });

  it("an unknown or malformed key is 410 (Woo disables a hook of a store no longer here)", async () => {
    const f = vi.fn() as any;
    expect((await post(f, "z".repeat(43), { id: 1 }, "x")).status).toBe(410);
    expect((await post(f, "short", { id: 1 }, "x")).status).toBe(410);
    expect(f).not.toHaveBeenCalled();
  });

  it("Woo's creation ping (form body, no signature) gets 200 and nothing else", async () => {
    const f = vi.fn() as any;
    const r = await request(appWith(f)).post(`/api/webhook/integrations/woocommerce/${KEY_A}`).type("form").send("webhook_id=42");
    expect(r.status).toBe(200);
    expect(f).not.toHaveBeenCalled();
  });

  it("a verified event of another topic is acknowledged, not forwarded", async () => {
    const f = vi.fn() as any;
    expect((await post(f, KEY_A, { id: 1 }, "secret-A", "order.created")).status).toBe(200);
    await settle();
    expect(f).not.toHaveBeenCalled();
  });

  it("the signature check is constant-length safe and the key hash is the ai service's formula", () => {
    expect(verifyWooSignature(Buffer.from("{}"), "short", "s")).toBe(false);
    expect(verifyWooSignature(undefined, "x", "s")).toBe(false);
    expect(wooWebhookKeyHash("k")).toBe(crypto.createHash("sha256").update("woo-products:k").digest("hex"));
  });

  it("a failure before verification is a 500 (Woo retries), never a 200", async () => {
    const f = vi.fn() as any;
    const a = express();
    a.use("/api/webhook", express.json({ verify: (req: any, _res, buf) => { req.rawBody = buf; } }));
    a.use("/api/webhook", wooProductWebhookRouter({ db: { tenantIntegration: { findFirst: async () => { throw new Error("db down"); } } }, fetch: f, decrypt: (c: any) => c }));
    const raw = JSON.stringify({ id: 1 });
    const r = await request(a).post(`/api/webhook/integrations/woocommerce/${KEY_A}`).set("content-type", "application/json").set("x-wc-webhook-signature", sign(raw, "secret-A")).send(raw);
    expect(r.status).toBe(500);
    expect(f).not.toHaveBeenCalled();
  });
});
