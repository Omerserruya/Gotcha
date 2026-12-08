/**
 * POST /api/webhook/integrations/woocommerce/:key
 * A WooCommerce store's product webhook (product.created|updated|deleted|restored; 2026-12-07, the product copy).
 *
 * The ai service registered the hooks with a random URL key (only its hash is kept, in the store connection's
 * config.productWebhooks.keyHash) and a random signing secret (in the connection's encrypted credentials). The key
 * finds the store; Woo's X-WC-Webhook-Signature (base64 HMAC-SHA256 of the raw body with that secret) is checked
 * before anything is forwarded. Woo's creation ping (form body webhook_id=..., no signature) gets its 200. An unknown
 * key gets 410, so Woo disables a hook of a store no longer connected. A verified event goes to the ai service, which
 * owns the store adapter and the copy. A webhook never calls the model and never writes a message.
 */
import crypto from "crypto";
import { Router, type Request, type Response } from "express";
import { prisma, getInternalServiceKey, decryptCredentials, withCrossTenantAccess } from "@chatcenter/shared";

const AI_SERVICE_URL = process.env.AI_SERVICE_URL || "http://ai:4006";
export const wooWebhookKeyHash = (key: string) => crypto.createHash("sha256").update(`woo-products:${key}`).digest("hex");
const TOPICS = new Set(["product.created", "product.updated", "product.deleted", "product.restored"]);

/** Woo's signature: base64 of HMAC-SHA256 over the raw body. Constant-time compare. */
export function verifyWooSignature(raw: Buffer | undefined | null, signature: string | undefined, secret: string): boolean {
  if (!raw || !signature || !secret) return false;
  const want = Buffer.from(crypto.createHmac("sha256", secret).update(raw).digest("base64"));
  const got = Buffer.from(String(signature));
  return want.length === got.length && crypto.timingSafeEqual(want, got);
}

export interface WooProductWebhookDeps { db?: any; fetch?: typeof fetch; decrypt?: (c: any) => any }

export function wooProductWebhookRouter(deps: WooProductWebhookDeps = {}) {
  const router = Router();
  router.post("/integrations/woocommerce/:key", async (req: Request, res: Response) => {
    const key = String(req.params.key ?? "");
    const signature = req.get("x-wc-webhook-signature") ?? undefined;
    // The creation ping: no signature, a form body with the hook id. Nothing else is read.
    if (!signature && (req.is("application/x-www-form-urlencoded") || req.body?.webhook_id != null)) { res.status(200).json({ ok: true }); return; }
    if (!/^[A-Za-z0-9_-]{30,80}$/.test(key)) { res.status(410).json({ error: "gone" }); return; }
    try {
      const db = deps.db ?? prisma;
      // The key names the store, so the lookup is across tenants by design (dev 2026-12-08: the tenant guard refused
      // it unwrapped); only the store whose key hash matches is read, and its own secret then verifies the body.
      const row: any = await withCrossTenantAccess(() => db.tenantIntegration.findFirst({
        where: { status: "CONNECTED", integration: { slug: "woocommerce" }, config: { path: ["productWebhooks", "keyHash"], equals: wooWebhookKeyHash(key) } },
        select: { tenantId: true, credentials: true },
      }));
      if (!row) { res.status(410).json({ error: "gone" }); return; }
      const creds = typeof row.credentials === "string" ? (deps.decrypt ?? decryptCredentials)(row.credentials) : row.credentials;
      if (!verifyWooSignature((req as any).rawBody, signature, String(creds?.productWebhookSecret ?? ""))) {
        console.warn(`[woo-product-webhook] bad signature for tenant=${row.tenantId}, dropped`);
        res.status(401).json({ error: "unverified" });
        return;
      }
      const topic = String(req.get("x-wc-webhook-topic") ?? "");
      res.status(200).json({ ok: true });
      if (!TOPICS.has(topic)) return;
      const r = await (deps.fetch ?? fetch)(`${AI_SERVICE_URL}/api/internal/woocommerce/product-events`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Internal-Key": getInternalServiceKey(), "x-tenant-id": row.tenantId },
        body: JSON.stringify({ tenantId: row.tenantId, topic, payload: req.body ?? {} }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!r.ok) console.warn(`[woo-product-webhook] ai answered ${r.status} for tenant=${row.tenantId} topic=${topic}`);
    } catch (e: any) {
      console.warn(`[woo-product-webhook] not forwarded: ${String(e?.message ?? e).slice(0, 160)}`);
      // Not verified yet: never a 200 (Woo retries a 5xx later).
      if (!res.headersSent) res.status(500).json({ error: "failed" });
    }
  });
  return router;
}

export default wooProductWebhookRouter();
