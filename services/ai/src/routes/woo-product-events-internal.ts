/**
 * POST /api/internal/woocommerce/product-events { tenantId, topic, payload } (internal key)
 * A WooCommerce product webhook, forwarded by the webhook service once its signature was verified against this
 * store's secret (2026-12-07, the product copy). Answers at once; the event is handled after.
 */
import { Router, type Request, type Response } from "express";
import { requireInternalKey } from "@chatcenter/shared";
import { handleWooProductEvent } from "../services/product-copy-events.service";

const router = Router();
router.use(requireInternalKey);

router.post("/product-events", (req: Request, res: Response) => {
  const { tenantId, topic, payload } = req.body ?? {};
  if (typeof tenantId !== "string" || !tenantId) { res.status(400).json({ error: "tenantId_required" }); return; }
  res.json({ ok: true });
  void handleWooProductEvent(tenantId, String(topic ?? ""), payload ?? {}).then((r) => console.log(`[woo-product-hooks] ${String(topic ?? "-")} tenant=${tenantId}: ${r}`));
});

export default router;
