/**
 * The comment judge's internal route (Instagram plan P4, 2026-12-14). Outside /api, like conversation's /internal/*
 * routes, so the gateway never reaches it; the internal key, and the tenant in x-tenant-id (Backend-Team 12-14).
 * incoming-worker's comment walker calls it only when no rule of the step decided, or a rule forced an outcome that
 * needs words. Always 200 with a decision: a failure is outcome "none" with error set.
 */
import { Router, Request, Response } from "express";
import { requireInternalKey } from "@chatcenter/shared";
import { judgeComment, OUTCOMES, type JudgeOutcome } from "../services/comment-judge.service";

const router = Router();

router.post("/", requireInternalKey, async (req: Request, res: Response) => {
  const tenantId = String(req.header("x-tenant-id") ?? "").trim();
  const b = req.body ?? {};
  if (!tenantId || typeof b.comment !== "string" || !b.comment.trim()) {
    res.status(400).json({ error: "tenant and comment required" });
    return;
  }
  const forced = OUTCOMES.includes(b.forcedOutcome) ? (b.forcedOutcome as JudgeOutcome) : null;
  const result = await judgeComment({
    tenantId,
    comment: b.comment,
    postCaption: typeof b.postCaption === "string" ? b.postCaption : null,
    products: Array.isArray(b.products) ? b.products.filter((x: unknown) => typeof x === "string").slice(0, 5) : [],
    knownCustomer: b.knownCustomer === true,
    openDm: b.openDm === true,
    policy: { noPricesInPublic: b.policy?.noPricesInPublic !== false },
    instruction: typeof b.instruction === "string" ? b.instruction : null,
    forcedOutcome: forced,
  });
  res.json(result);
});

export default router;
