/**
 * POST /api/webhook/integrations/konimbo/:secret
 * A Konimbo store's webhook (order_created, item_inventory_updated; 2026-11-27, Omer's batch item C).
 *
 * Konimbo documents no signature, so each connected store calls back a URL with its own random secret (registered
 * by the ai service at connect); only the secret's hash is stored, in the store connection's config.webhookKeyHash.
 * The hash finds the tenant BEFORE anything else is read; an unknown secret is acknowledged and dropped (no oracle).
 * The event goes to the ai service (which owns the store adapter) and the store gets its 200 at once. A webhook never
 * calls the model and never writes a message.
 */
import crypto from "crypto";
import { Router, type Request, type Response } from "express";
import { prisma, getInternalServiceKey } from "@chatcenter/shared";

const AI_SERVICE_URL = process.env.AI_SERVICE_URL || "http://ai:4006";
export const konimboKeyHash = (secret: string) => crypto.createHash("sha256").update(`konimbo:${secret}`).digest("hex");

export interface KonimboWebhookDeps { db?: any; fetch?: typeof fetch }

export function konimboWebhookRouter(deps: KonimboWebhookDeps = {}) {
  const router = Router();
  router.post("/integrations/konimbo/:secret", async (req: Request, res: Response) => {
    const secret = String(req.params.secret ?? "");
    // The answer first: the store must not wait on us, and an unknown secret learns nothing.
    res.status(200).json({ ok: true });
    if (!/^[A-Za-z0-9_-]{20,80}$/.test(secret)) return;
    try {
      const db = deps.db ?? prisma;
      const row = await db.tenantIntegration.findFirst({
        where: { status: "CONNECTED", integration: { slug: "konimbo" }, config: { path: ["webhookKeyHash"], equals: konimboKeyHash(secret) } },
        select: { tenantId: true },
      });
      if (!row) { console.warn("[konimbo-webhook] unknown callback secret, dropped"); return; }
      const body: any = req.body ?? {};
      const event = String(body?.order?.event ?? body?.event ?? (body?.order ? "order_created" : body?.item ? "item_inventory_updated" : ""));
      const r = await (deps.fetch ?? fetch)(`${AI_SERVICE_URL}/api/internal/konimbo/events`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Internal-Key": getInternalServiceKey(), "x-tenant-id": row.tenantId },
        body: JSON.stringify({ tenantId: row.tenantId, event, payload: body }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!r.ok) console.warn(`[konimbo-webhook] ai answered ${r.status} for tenant=${row.tenantId} event=${event}`);
    } catch (e: any) {
      console.warn(`[konimbo-webhook] not forwarded: ${String(e?.message ?? e).slice(0, 160)}`);
    }
  });
  return router;
}

export default konimboWebhookRouter();
