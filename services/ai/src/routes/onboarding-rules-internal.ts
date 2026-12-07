/**
 * Onboarding fact cards: the owner's free text as a rule for the AI employee (2026-12-06).
 * INTERNAL ONLY (X-Internal-Key; the tenant in x-tenant-id). Called by auth's fact cards (fact-cards.ts); the model
 * call lives here because new model calls belong only in this service. See services/onboarding-rule.service.ts.
 *
 * POST /api/internal/onboarding/classify-rule  { text, language? }
 *   200 { data: { isRule: boolean, rule?: { type: "never"|"handover", text }, topic?: shipping|returns|exchange|hours|payments|warranty|sizes|contact|other|null,
 *                 source: "prefilter"|"model"|"error" } }   (topic only from the model)
 *   Always 200 for a well-formed call: a failure is { isRule: false, source: "error" }.
 * POST /api/internal/onboarding/employee-rule  { rule?: { type, text }, replaces?: string }
 *   200 { data: { result: "created"|"exists"|"removed"|"unchanged"|"no_employee"|"full" } }
 *   The go-live employee's rules: `rule` appended once, `replaces` (this card's earlier rule text) taken out.
 */
import { Router, type Request, type Response } from "express";
import { requireInternalKey } from "@chatcenter/shared";
import { classifyRule, applyEmployeeRule, type OwnerRule } from "../services/onboarding-rule.service";

const TEXT_MAX = 2000;
const router = Router();

const tenantOf = (req: Request): string => {
  const h = req.headers["x-tenant-id"];
  const v = (Array.isArray(h) ? h[0] : h) ?? (req.body ?? {}).tenantId;
  return typeof v === "string" ? v.trim() : "";
};

router.post("/classify-rule", requireInternalKey, async (req: Request, res: Response) => {
  const tenantId = tenantOf(req);
  const { text, language } = (req.body ?? {}) as { text?: unknown; language?: unknown };
  if (!tenantId || typeof text !== "string") { res.status(400).json({ error: "tenant and text are required", code: "BAD_REQUEST" }); return; }
  if (text.length > TEXT_MAX) { res.status(400).json({ error: "text is too long", code: "TEXT_TOO_LONG", max: TEXT_MAX }); return; }
  const v = await classifyRule({ tenantId, text, language: typeof language === "string" ? language : null });
  res.json({ data: v });
});

router.post("/employee-rule", requireInternalKey, async (req: Request, res: Response) => {
  const tenantId = tenantOf(req);
  const { rule, replaces, actor } = (req.body ?? {}) as { rule?: any; replaces?: unknown; actor?: unknown };
  const r: OwnerRule | null = rule && (rule.type === "never" || rule.type === "handover") && typeof rule.text === "string" && rule.text.trim()
    ? { type: rule.type, text: rule.text } : null;
  if (!tenantId || (rule != null && !r)) { res.status(400).json({ error: "tenant and a valid rule are required", code: "BAD_REQUEST" }); return; }
  try {
    const result = await applyEmployeeRule({ tenantId, rule: r, replaces: typeof replaces === "string" ? replaces : null, actor: typeof actor === "string" ? actor : null });
    res.json({ data: { result } });
  } catch (err) {
    console.error(`[onboarding-rule] employee rule failed tenant=${tenantId}:`, (err as Error)?.message);
    res.status(500).json({ error: "Failed to write the rule", code: "RULE_WRITE_FAILED" });
  }
});

export default router;
