/**
 * Canned replies (2026-12-09), services/canned-replies.service.ts:
 *
 *   GET    /api/canned-replies        { data: { items: [{id,title,body,updatedAt}], canManage } }, by title, at most 500
 *   POST   /api/canned-replies        { title, body } -> 201 { data: { item } }
 *   PATCH  /api/canned-replies/:id    { title?, body? } -> { data: { item } }
 *   DELETE /api/canned-replies/:id    -> { data: { success: true } }
 *
 * Reads: anyone who can reply in a chat (conversation:messages:reply, or ADMIN). Writes: whoever may
 * edit knowledge (ai:knowledge:write, or ADMIN). Errors { error, code, field? }: 403 PERMISSION_DENIED,
 * 404 NOT_FOUND, 409 DUPLICATE_TITLE, 422 TITLE_REQUIRED | TITLE_TOO_LONG | BODY_REQUIRED | BODY_TOO_LONG | NOTHING_TO_CHANGE.
 */
import { Router, type Request, type Response } from "express";
import { authenticate, resolveTenant, requireActiveTenant, requirePermissionOrRole, hasPermission } from "@chatcenter/shared";
import { listCannedReplies, createCannedReply, updateCannedReply, deleteCannedReply, CannedReplyError } from "../services/canned-replies.service";

const router = Router();
const READ = "conversation:messages:reply";
const WRITE = "ai:knowledge:write";

router.use(authenticate, resolveTenant, requireActiveTenant());

function fail(res: Response, err: unknown, what: string): void {
  if (err instanceof CannedReplyError) {
    res.status(err.status).json({ error: err.code, code: err.code, ...(err.field ? { field: err.field } : {}) });
    return;
  }
  console.error(`[canned-replies] ${what} failed:`, (err as any)?.message ?? err);
  res.status(500).json({ error: `Failed to ${what}`, code: "CANNED_REPLY_FAILED" });
}

async function canManage(req: Request): Promise<boolean> {
  const u: any = req.user;
  if (u?.role === "ADMIN" || u?.role === "SYSTEM_ADMIN") return true;
  try {
    return await hasPermission({ userId: u.userId, tenantId: req.tenantId!, role: u.role, departmentRole: u.departmentRole }, WRITE);
  } catch {
    return false;
  }
}

router.get("/", requirePermissionOrRole(READ, "ADMIN"), async (req: Request, res: Response) => {
  try {
    const [items, manage] = await Promise.all([listCannedReplies(req.tenantId!), canManage(req)]);
    res.setHeader("Cache-Control", "private, no-store");
    res.json({ data: { items, canManage: manage } });
  } catch (err) { fail(res, err, "list canned replies"); }
});

router.post("/", requirePermissionOrRole(WRITE, "ADMIN"), async (req: Request, res: Response) => {
  try {
    const { item } = await createCannedReply(req.tenantId!, req.user!.userId, req.body ?? {});
    res.status(201).json({ data: { item } });
  } catch (err) { fail(res, err, "save the canned reply"); }
});

router.patch("/:id", requirePermissionOrRole(WRITE, "ADMIN"), async (req: Request, res: Response) => {
  try {
    const { item } = await updateCannedReply(req.tenantId!, req.user!.userId, String(req.params.id), req.body ?? {});
    res.json({ data: { item } });
  } catch (err) { fail(res, err, "update the canned reply"); }
});

router.delete("/:id", requirePermissionOrRole(WRITE, "ADMIN"), async (req: Request, res: Response) => {
  try {
    await deleteCannedReply(req.tenantId!, req.user!.userId, String(req.params.id));
    res.json({ data: { success: true } });
  } catch (err) { fail(res, err, "delete the canned reply"); }
});

export default router;
