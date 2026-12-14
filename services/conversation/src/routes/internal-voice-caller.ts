import { Router, Request, Response } from "express";
import { requireInternalKey } from "@chatcenter/shared";
import { ensureVoiceCallerContact } from "../lib/voice-caller-contact";

/**
 * The caller's contact at the end of a call (2026-12-14, lib/voice-caller-contact). Called by the ai post-call
 * worker. Internal key only, outside /api so the gateway never routes to it; the tenant comes from x-tenant-id.
 */
export function internalVoiceCallerRouter(): Router {
  const router = Router();
  router.post("/internal/voice/caller-contact", requireInternalKey, async (req: Request, res: Response) => {
    const tenantId = String(req.header("x-tenant-id") ?? "").trim();
    const conversationId = String(req.body?.conversationId ?? "").trim();
    if (!tenantId || !conversationId) { res.status(400).json({ error: "x-tenant-id and conversationId are required" }); return; }
    const out = await ensureVoiceCallerContact(tenantId, conversationId);
    res.json({ data: out });
  });
  return router;
}
