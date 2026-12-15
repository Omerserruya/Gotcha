import { Router, Request, Response } from "express";
import { requireInternalKey } from "@chatcenter/shared";
import { conversationTagNames, addAiConversationTag } from "../services/tag.service";

/**
 * The AI employee's conversation tag (2026-12-15): the ai service reads the workspace's conversation tag names and adds
 * one by its exact name, through this service's own tag rules (setConversationTag). Internal key only, outside /api so
 * the gateway never routes to it; the tenant comes from x-tenant-id and scopes both.
 */
export function internalAiTagsRouter(): Router {
  const router = Router();
  const tenantOf = (req: Request, res: Response): string | null => {
    const tenantId = String(req.header("x-tenant-id") ?? "").trim();
    if (!tenantId) { res.status(400).json({ error: "x-tenant-id is required" }); return null; }
    return tenantId;
  };
  router.get("/internal/conversation-tags", requireInternalKey, async (req: Request, res: Response) => {
    const tenantId = tenantOf(req, res);
    if (!tenantId) return;
    try {
      res.json({ data: await conversationTagNames(tenantId) });
    } catch (err: any) {
      console.error("Internal conversation tags read error:", err?.message);
      res.status(500).json({ error: "Failed to read tags" });
    }
  });
  router.post("/internal/conversations/:id/ai-tag", requireInternalKey, async (req: Request, res: Response) => {
    const tenantId = tenantOf(req, res);
    if (!tenantId) return;
    try {
      const out = await addAiConversationTag(tenantId, String(req.params.id), String(req.body?.name ?? ""));
      res.json({ data: out });
    } catch (err: any) {
      console.error("Internal AI tag write error:", err?.message);
      res.status(500).json({ error: "Failed to add the tag" });
    }
  });
  return router;
}
