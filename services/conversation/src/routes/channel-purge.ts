import { Router, Request, Response } from "express";
import { authenticate, resolveTenant, requireActiveTenant, requireRole, requireInternalKey } from "@chatcenter/shared";
import { channelConversations, channelPurgePreview } from "../lib/channel-purge";
import { enqueueChannelPurge, channelPurgeStatus } from "../lib/channel-purge.queue";
import { prisma } from "@chatcenter/shared";

/**
 * A deleted channel's conversations (lib/channel-purge.ts).
 * - GET  /api/conversations/channel-purge/preview/:channelAccountId  counts for the confirm dialog (ADMIN)
 * - GET  /api/conversations/channel-purge/jobs/:jobId                progress of a purge (ADMIN, own workspace)
 * - POST /internal/channel-purge                                     auth's channel delete, before the row goes
 */
export const channelPurgeRouter = Router();
channelPurgeRouter.use(authenticate, resolveTenant, requireActiveTenant(), requireRole("ADMIN"));
channelPurgeRouter.get("/preview/:channelAccountId", async (req: Request, res: Response) => {
  try {
    const p = await channelPurgePreview(req.tenantId!, String(req.params.channelAccountId));
    if (!p) { res.status(404).json({ error: "Channel not found", code: "CHANNEL_NOT_FOUND" }); return; }
    res.json({ data: p });
  } catch (err: any) {
    console.error("[channel-purge] preview failed:", err?.message);
    res.status(500).json({ error: "Could not count the channel's conversations" });
  }
});
channelPurgeRouter.get("/jobs/:jobId", async (req: Request, res: Response) => {
  try {
    const s = await channelPurgeStatus(req.tenantId!, String(req.params.jobId));
    if (!s) { res.status(404).json({ error: "Not found" }); return; }
    res.json({ data: s });
  } catch (err: any) {
    res.status(503).json({ error: "Progress unavailable" });
  }
});

export const internalChannelPurgeRouter = Router();
internalChannelPurgeRouter.post("/internal/channel-purge", requireInternalKey, async (req: Request, res: Response) => {
  const tenantId = String(req.body?.tenantId ?? "");
  const channelAccountId = String(req.body?.channelAccountId ?? "");
  if (!tenantId || !channelAccountId) { res.status(400).json({ error: "tenantId and channelAccountId are required" }); return; }
  try {
    const account = await prisma.channelAccount.findFirst({ where: { id: channelAccountId, tenantId }, select: { channel: true } });
    if (!account) { res.status(404).json({ error: "Channel not found" }); return; }
    // The ids are taken now: once the channel row is deleted its conversations no longer name it.
    const { ids, externalIds } = await channelConversations(tenantId, channelAccountId);
    const jobId = await enqueueChannelPurge({ tenantId, channelAccountId, channel: account.channel, conversationIds: ids, externalIds });
    res.status(202).json({ jobId, conversations: ids.length });
  } catch (err: any) {
    console.error("[channel-purge] enqueue failed:", err?.message);
    res.status(503).json({ error: "The purge could not be queued" });
  }
});
