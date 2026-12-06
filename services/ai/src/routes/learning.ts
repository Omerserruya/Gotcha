/**
 * Daily learning (item 2): what the AI learnt from the team's own replies, a
 * day at a time, with one-click undo.
 *
 *   GET    /api/learning/daily?date=YYYY-MM-DD  one day: runs, items, conflicts, duplicates skipped
 *   GET    /api/learning/days?limit=30          the days with something, newest first
 *   DELETE /api/learning/items/:id              undo one item (ADMIN)
 *   DELETE /api/learning/runs/:runId            undo every item of a run (ADMIN)
 *   GET    /api/learning/settings               { enabled }
 *   PUT    /api/learning/settings               { enabled: boolean } (ADMIN)
 *
 * Reads take an authenticated member of the workspace; every write takes ADMIN.
 */
import { Router, type Request, type Response } from "express";
import { authenticate, resolveTenant, requireRole, dayOf } from "@chatcenter/shared";
import { dailyView, daysView, undoItem, undoRun, learningEnabled, setLearningEnabled, workspaceTimezone } from "../services/learning/daily-learning.service";

const router = Router();
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

router.get("/daily", authenticate, resolveTenant, async (req: Request, res: Response) => {
  try {
    const tenantId = req.tenantId! as string;
    const raw = typeof req.query.date === "string" ? req.query.date.trim() : "";
    if (raw && (!DATE_RE.test(raw) || !Number.isFinite(new Date(`${raw}T00:00:00Z`).getTime()))) {
      res.status(422).json({ error: "date must be YYYY-MM-DD", field: "date" });
      return;
    }
    const date = raw || dayOf(new Date(), await workspaceTimezone(tenantId));
    res.json(await dailyView(tenantId, date));
  } catch (err: any) {
    console.error("[learning] daily read failed:", err?.message);
    res.status(500).json({ error: "Failed to read what was learnt" });
  }
});

router.get("/days", authenticate, resolveTenant, async (req: Request, res: Response) => {
  try {
    const n = Number(req.query.limit ?? 30);
    const limit = Number.isFinite(n) ? Math.min(60, Math.max(1, Math.floor(n))) : 30;
    res.json(await daysView(req.tenantId! as string, limit));
  } catch (err: any) {
    console.error("[learning] days read failed:", err?.message);
    res.status(500).json({ error: "Failed to read the learning days" });
  }
});

router.delete("/items/:id", authenticate, resolveTenant, requireRole("ADMIN"), async (req: Request, res: Response) => {
  try {
    const removed = await undoItem(req.tenantId! as string, String(req.params.id), req.user?.userId ?? null);
    if (!removed) { res.status(404).json({ error: "Learnt item not found" }); return; }
    res.json({ removed });
  } catch (err: any) {
    console.error("[learning] undo item failed:", err?.message);
    res.status(500).json({ error: "Failed to undo the item" });
  }
});

router.delete("/runs/:runId", authenticate, resolveTenant, requireRole("ADMIN"), async (req: Request, res: Response) => {
  try {
    const removed = await undoRun(req.tenantId! as string, String(req.params.runId), req.user?.userId ?? null);
    if (removed === null) { res.status(404).json({ error: "Learning run not found" }); return; }
    res.json({ removed });
  } catch (err: any) {
    console.error("[learning] undo run failed:", err?.message);
    res.status(500).json({ error: "Failed to undo the run" });
  }
});

router.get("/settings", authenticate, resolveTenant, async (req: Request, res: Response) => {
  try {
    res.json({ enabled: await learningEnabled(req.tenantId! as string) });
  } catch (err: any) {
    console.error("[learning] settings read failed:", err?.message);
    res.status(500).json({ error: "Failed to read the learning settings" });
  }
});

router.put("/settings", authenticate, resolveTenant, requireRole("ADMIN"), async (req: Request, res: Response) => {
  const enabled = req.body?.enabled;
  if (typeof enabled !== "boolean") {
    res.status(422).json({ error: "enabled must be true or false", field: "enabled" });
    return;
  }
  try {
    await setLearningEnabled(req.tenantId! as string, enabled, req.user?.userId);
    res.json({ enabled });
  } catch (err: any) {
    console.error("[learning] settings write failed:", err?.message);
    res.status(500).json({ error: "Failed to save the learning settings" });
  }
});

export default router;
