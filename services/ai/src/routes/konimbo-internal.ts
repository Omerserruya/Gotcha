/**
 * POST /api/internal/konimbo/events { tenantId, event, payload } (internal key)
 * A Konimbo store's webhook, forwarded by the webhook service once the callback's secret matched this tenant
 * (2026-11-27, item C). Answers at once; the event is handled after.
 */
import { Router, type Request, type Response } from "express";
import { requireInternalKey } from "@chatcenter/shared";
import { handleKonimboEvent } from "../services/konimbo-events.service";

const router = Router();
router.use(requireInternalKey);

router.post("/events", (req: Request, res: Response) => {
  const { tenantId, event, payload } = req.body ?? {};
  if (typeof tenantId !== "string" || !tenantId) { res.status(400).json({ error: "tenantId_required" }); return; }
  res.json({ ok: true });
  void handleKonimboEvent(tenantId, String(event ?? ""), payload ?? {}).then((r) => console.log(`[konimbo] event ${String(event ?? "-")} tenant=${tenantId}: ${r}`));
});

export default router;
