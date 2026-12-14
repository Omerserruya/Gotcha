import { Router, Request, Response } from "express";
import { authenticate, resolveTenant, requireOnboardingOrActiveTenant, requirePermissionOrRole } from "@chatcenter/shared";
import { listIndexedProducts, startTenantProductSync } from "../services/product-index-screen.service";
import { boughtTogetherForScreen } from "../services/bought-together.service";

/**
 * The studio's products screen (2026-12-07). Mounted at /api/products. Tenant-scoped: every read and the
 * sync use the caller's tenant only.
 *
 *   GET  /index?q=&cursor=   { total, lastSyncedAt, store: { slug } | null, sync: { state, startedAt, finishedAt, error? },
 *                              items: [{ id, title, price, currency, inStock, categories, updatedAt }], nextCursor }
 *                            q: keywords over title, categories and tags (no AI). 50 a page.
 *   POST /index/sync         202 { started: true } | 409 { error: "no_store" }
 *                            | 429 { error: "rate_limited", reason: "running" | "too_soon", retryAfter }  (seconds)
 *
 * Reading is ai:knowledge:read (or ADMIN); starting a sync is ai:knowledge:write (or ADMIN).
 */
const router = Router();

router.use(authenticate, resolveTenant, requireOnboardingOrActiveTenant());

router.get("/index", requirePermissionOrRole("ai:knowledge:read", "ADMIN"), async (req: Request, res: Response) => {
  try {
    res.setHeader("Cache-Control", "private, no-store");
    res.json(await listIndexedProducts({ tenantId: req.tenantId!, q: req.query.q, cursor: req.query.cursor }));
  } catch (err: any) {
    console.error("[products-index] list failed:", err?.message);
    res.status(500).json({ error: "failed" });
  }
});

router.post("/index/sync", requirePermissionOrRole("ai:knowledge:write", "ADMIN"), async (req: Request, res: Response) => {
  try {
    const out = await startTenantProductSync(req.tenantId!);
    if (out.started) { res.status(202).json({ started: true }); return; }
    if (out.error === "no_store") { res.status(409).json({ error: "no_store" }); return; }
    res.setHeader("Retry-After", String(out.retryAfter));
    res.status(429).json({ error: out.error, reason: out.reason, retryAfter: out.retryAfter });
  } catch (err: any) {
    console.error("[products-index] sync start failed:", err?.message);
    res.status(500).json({ error: "failed" });
  }
});

// Bought together for one product (F4.1, Instagram plan item 1): its partners in the store connected now. productId is
// the store's own id, as GET /index lists it. Read only; aggregates only.
router.get("/:productId/bought-together", requirePermissionOrRole("ai:knowledge:read", "ADMIN"), async (req: Request, res: Response) => {
  const productId = String(req.params.productId ?? "");
  if (!/^[\w:-]{1,64}$/.test(productId)) { res.status(400).json({ error: "invalid_product_id" }); return; }
  try {
    res.setHeader("Cache-Control", "private, no-store");
    res.json(await boughtTogetherForScreen(req.tenantId!, productId));
  } catch (err: any) {
    console.error("[products-index] bought together failed:", err?.message);
    res.status(500).json({ error: "failed" });
  }
});

export default router;
