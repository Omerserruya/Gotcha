/**
 * GET /api/commerce-context/measurement/report?from=YYYY-MM-DD&to=YYYY-MM-DD[&tz=Asia/Jerusalem]
 *
 * The workspace's commerce measurement (commerce-measure/report.ts): add-to-cart and attributed orders, by day
 * and by source. The tenant is always the authenticated one, never a parameter. Ids and amounts only.
 * Mounted before the commerce-context router, whose GET /:conversationId would otherwise take "measurement".
 */
import { Router, type Request, type Response } from "express";
import { authenticate, resolveTenant, requireActiveTenant, requirePermission } from "@chatcenter/shared";
import { commerceReport, parseReportRange } from "../services/commerce-measure/report";

const router = Router();

router.get(
  "/report",
  authenticate,
  resolveTenant,
  requireActiveTenant(),
  requirePermission("analytics:workspace:read"),
  async (req: Request & { tenantId?: string }, res: Response) => {
    const range = parseReportRange(req.query as any);
    if ("error" in range) { res.status(400).json({ error: range.error }); return; }
    try {
      res.json({ data: await commerceReport(req.tenantId!, range) });
    } catch (err) {
      console.error("[commerce-measurement] report failed:", (err as Error)?.message);
      res.status(500).json({ error: "unavailable" });
    }
  },
);

export default router;
