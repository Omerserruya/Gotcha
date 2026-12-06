/**
 * Actions an automation (Studio > Automations) asks of the ai service, which
 * owns the CRM adapters. Internal only (X-Internal-Key): the caller is the
 * flow walker in incoming-worker, never a browser.
 *
 *   POST /api/internal/automation-actions/create-task
 *     { tenantId, conversationId, title, body?, dueInMinutes? }
 *     → 200 { ok: true, taskId } | 422 { ok: false, reason }
 *
 * The task goes to the customer's record in the tenant's CRM by the same
 * kind-aware path the post-conversation summary uses. No CRM link or a CRM
 * that cannot hold tasks is a reason, never a pretend success.
 */
import { Router, type Request, type Response } from "express";
import { requireInternalKey, writeAudit, prisma } from "@chatcenter/shared";
import { createCrmTaskKindAware } from "../services/post-conversation-crm.service";
import { continueOnWhatsapp, websiteChatConfig } from "../services/whatsapp-continue.service";

const router = Router();
router.use(requireInternalKey);

router.post("/create-task", async (req: Request, res: Response) => {
  const { tenantId, conversationId, title, body, dueInMinutes } = req.body ?? {};
  if (!tenantId || !conversationId || typeof title !== "string" || !title.trim()) {
    res.status(400).json({ ok: false, reason: "tenantId, conversationId and title are required" });
    return;
  }
  try {
    const conv = await prisma.conversation.findFirst({ where: { id: String(conversationId), tenantId: String(tenantId) }, select: { id: true } });
    if (!conv) { res.status(404).json({ ok: false, reason: "conversation_not_found" }); return; }
    const due = Number(dueInMinutes) > 0 ? new Date(Date.now() + Number(dueInMinutes) * 60_000).toISOString() : undefined;
    const r = await createCrmTaskKindAware({
      tenantId: String(tenantId),
      conversationId: conv.id,
      task: { subject: title.trim().slice(0, 200), body: typeof body === "string" ? body.slice(0, 2000) : undefined, priority: "normal", due_at: due },
      sourceInteractionId: conv.id,
    });
    await writeAudit({
      tenantId: String(tenantId), actorType: "system", action: "automation.create_task",
      targetType: "conversation", targetId: conv.id,
      metadata: { ok: r.ok, reason: r.reason ?? null, kind: r.kind, taskId: r.taskId ?? null },
    });
    if (!r.ok) { res.status(422).json({ ok: false, reason: r.reason ?? "skipped" }); return; }
    res.json({ ok: true, taskId: r.taskId ?? null });
  } catch (err: any) {
    console.error("[automation-actions] create-task failed:", err?.message);
    res.status(500).json({ ok: false, reason: "failed" });
  }
});

/**
 * POST /api/internal/automation-actions/whatsapp-continue
 *   { tenantId, conversationId, mode: "phone" | "code", phone?, flowId? }
 *   -> 200 { data: { outcome: "sent", digits, channelAccountId } | { outcome: "link", url } } | 4xx { error: outcome }
 * The automation step "continue on WhatsApp" (2026-11-27, item E): the widget's own send, for a website chat of
 * this tenant only. Consent in an automation is the visitor's number given to the business's own question.
 */
router.post("/whatsapp-continue", async (req: Request, res: Response) => {
  const { tenantId, conversationId, mode, phone, flowId } = req.body ?? {};
  if (!tenantId || !conversationId) { res.status(400).json({ error: "invalid_request" }); return; }
  try {
    const conv = await prisma.conversation.findFirst({ where: { id: String(conversationId), tenantId: String(tenantId), channel: "WEBCHAT" as any }, select: { id: true, tenantId: true, channelAccountId: true } });
    if (!conv) { res.status(404).json({ error: "not_website_chat" }); return; }
    const config = await websiteChatConfig(conv);
    if (!config) { res.status(404).json({ error: "no_number" }); return; }
    const locale = (await prisma.tenant.findUnique({ where: { id: conv.tenantId }, select: { defaultLocale: true } }).catch(() => null))?.defaultLocale === "en" ? "en" : "he";
    const r = await continueOnWhatsapp({
      conv, config, mode: mode === "code" ? "code" : "phone", phone: typeof phone === "string" ? phone : null,
      consent: { text: "the visitor gave this number to the business's own question in an automation", source: "automation", flowId: typeof flowId === "string" ? flowId : null },
      locale,
    });
    await writeAudit({ tenantId: conv.tenantId, actorType: "system", action: "automation.whatsapp_continue", targetType: "conversation", targetId: conv.id, metadata: { outcome: r.outcome, mode: mode === "code" ? "code" : "phone", flowId: flowId ?? null } }).catch(() => undefined);
    if (r.outcome === "sent") { res.json({ data: { outcome: "sent", digits: r.digits, channelAccountId: r.channelAccountId } }); return; }
    if (r.outcome === "link") { res.json({ data: { outcome: "link", url: r.url } }); return; }
    res.status(r.outcome === "no_number" ? 404 : r.outcome === "rate_limited" ? 429 : r.outcome === "invalid_phone" ? 400 : 503).json({ error: r.outcome });
  } catch (err: any) {
    console.error("[automation-actions] whatsapp-continue failed:", err?.message);
    res.status(500).json({ error: "failed" });
  }
});

export default router;
