/**
 * The workspace's tags (2026-12-06, Omer's roadmap 2). Applying them is on the conversation and contact routes.
 * Agents read and create (Omer's default); only an admin renames, recolours or archives.
 */
import { Router, Request, Response } from "express";
import { authenticate, resolveTenant, requireActiveTenant, requirePermissionOrRole, requireRole } from "@chatcenter/shared";
import { createTag, listTags, updateTag, TAG_PALETTE } from "../services/tag.service";
import { sendTagError } from "../lib/tag-http";

const router = Router();
router.use(authenticate, resolveTenant, requireActiveTenant());

router.get("/", requirePermissionOrRole("conversation:messages:read", "ADMIN"), async (req: Request, res: Response) => {
  try {
    const kind = typeof req.query.kind === "string" ? req.query.kind : undefined;
    // meta.palette: the 12 colours a tag gets by default (white text on each is at least 4.5:1).
    res.json({ data: await listTags(req.tenantId!, { kind, includeArchived: req.query.includeArchived === "true" }), meta: { palette: TAG_PALETTE } });
  } catch (err) { sendTagError(res, err, "Failed to list tags"); }
});

router.post("/", requirePermissionOrRole("conversation:messages:reply", "ADMIN"), async (req: Request, res: Response) => {
  try {
    res.status(201).json({ data: await createTag(req.tenantId!, req.user!.userId, req.body ?? {}) });
  } catch (err) { sendTagError(res, err, "Failed to create the tag"); }
});

router.patch("/:id", requireRole("ADMIN"), async (req: Request, res: Response) => {
  try {
    res.json({ data: await updateTag(req.tenantId!, req.user!.userId, String(req.params.id), req.body ?? {}) });
  } catch (err) { sendTagError(res, err, "Failed to update the tag"); }
});

export default router;
