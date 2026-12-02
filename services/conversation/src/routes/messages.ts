import { Router, Request, Response } from "express";
import { reopenOnSend, applyReopenOnSend, takeOverOnHumanReply } from "../services/reopen-on-send";
import { z } from "zod";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { prisma, authenticate, resolveTenant, validate, outgoingMessageQueue, decryptCredentials, requireActiveTenant,
  withHistoricalRecords, type EmailThreadContext, buildTemplateComponents, renderTemplateText, templatePlaceholders,
} from "@chatcenter/shared";
import * as messageService from "../services/message.service";
import { safeUploadExtension } from "@chatcenter/shared/src/lib/upload-safety";
import { requireVisibleConversation } from "../lib/require-visible-conversation";
import { replyWindowRefusal } from "../lib/reply-window-gate";
import { mediaNotFound, serveStoredUpload } from "../lib/media-serving";
import { STORED_UPLOAD_NAME, signMediaUrl, signedMediaPath, storedUploadName } from "@chatcenter/shared/src/lib/media-url";
import { singleActiveChannelAccountId, attachConversationAccount } from "@chatcenter/shared/src/lib/channel-account-reattach";

/**
 * A conversation whose channel account was deleted (SET NULL) is sent
 * through the tenant's one active account on that channel, and re-pointed to
 * it, instead of refusing every reply (prod GOTCHA 2026-11-14). With no
 * active account, or more than one, it stays detached and the send keeps its
 * 400: which number to answer from is not ours to guess.
 */
async function ensureChannelAccount<C extends { id: string; tenantId: string; channel: string | null; channelAccountId: string | null; channelAccount: any }>(conversation: C): Promise<C> {
  if (conversation.channelAccount) return conversation;
  const channel = conversation.channel || "WHATSAPP";
  const accountId = await singleActiveChannelAccountId(prisma as any, conversation.tenantId, channel);
  if (!accountId) return conversation;
  const account = await prisma.channelAccount.findUnique({ where: { id: accountId } });
  if (!account) return conversation;
  await attachConversationAccount(prisma as any, { tenantId: conversation.tenantId, conversationId: conversation.id, channelAccountId: accountId });
  console.log(`[conversation] detached conv=${conversation.id} re-pointed to the tenant's one ${channel} account ${accountId}`);
  return { ...conversation, channelAccountId: accountId, channelAccount: account };
}

const router = Router();
router.use(authenticate, resolveTenant, requireActiveTenant());
// Every /:conversationId route below answers only for a conversation this viewer may
// see; 404 otherwise. See lib/require-visible-conversation.ts.
router.param("conversationId", requireVisibleConversation);

const UPLOADS_DIR = process.env.UPLOADS_DIR || path.resolve(process.cwd(), "uploads");
const UPLOADS_BASE_URL = process.env.UPLOADS_BASE_URL || "/api/uploads";
const MAX_FILE_SIZE = 16 * 1024 * 1024; // 16MB

// Ensure uploads dir exists
fs.mkdirSync(UPLOADS_DIR, { recursive: true });

const sendMessageSchema = z.object({
  body: z.string().min(1),
  messageType: z.string().optional(),
  /**
   * The message being quoted.
   *
   * Declared here because `validate` reassigns `req.body` to the PARSED value
   * and Zod strips keys the schema does not name. Without this line the handler
   * below read `req.body.replyToMessageId` off an object it had already been
   * removed from, so every quoted reply from the inbox was silently sent as a
   * plain message. The resolution code was correct; it was never reached.
   */
  replyToMessageId: z.string().optional(),
  /**
   * Email only. "reply" (the default) continues the customer's existing mail
   * thread; "new" deliberately starts a fresh one.
   *
   * Defaulting to "reply" is the whole point: an agent answering from the inbox
   * is answering something, and a mail client that cannot see that puts the
   * answer in a separate message the customer has to connect by hand.
   */
  emailReplyMode: z.enum(["reply", "new"]).optional(),
  /** Subject for a deliberately new email thread. Ignored when replying. */
  subject: z.string().max(200).optional(),
});

/** Channels where a send is an email and therefore needs threading. */
const EMAIL_CHANNELS = new Set(["GMAIL", "OUTLOOK", "EMAIL"]);

router.get("/:conversationId/messages", async (req: Request, res: Response) => {
  try {
    const { page, limit } = req.query;
    const result = await messageService.listByConversation(
      req.tenantId!, req.params.conversationId as string,
      { page: page ? parseInt(page as string, 10) : undefined, limit: limit ? parseInt(limit as string, 10) : undefined }
    );
    res.json(result);
  } catch (err) {
    console.error("List messages error:", err);
    res.status(500).json({ error: "Failed to list messages" });
  }
});

router.post("/:conversationId/messages", validate(sendMessageSchema), async (req: Request, res: Response) => {
  try {
    const conversationId = req.params.conversationId as string;
    const { body, messageType, emailReplyMode, subject } = req.body;
    // The message the agent is replying to, if any. Validated below against
    // this conversation: a reply must quote something in the thread it is sent
    // to, or WhatsApp rejects the send and the agent gets a failure they cannot
    // explain.
    const replyToMessageId: string | undefined =
      typeof req.body?.replyToMessageId === "string" && req.body.replyToMessageId
        ? req.body.replyToMessageId
        : undefined;

    const found = await prisma.conversation.findFirst({
      where: { id: conversationId, tenantId: req.tenantId! },
      include: { channelAccount: true },
    });
    if (!found) { res.status(404).json({ error: "Conversation not found" }); return; }
    const conversation = await ensureChannelAccount(found);

    const channel = conversation.channel || "WHATSAPP";
    const recipientId = conversation.customerExternalId;

    // Resolve the quote before anything is sent.
    //
    // Scoped to this conversation and this tenant, so a stale or hand-crafted
    // id cannot make GOTCHA quote another customer's message into this thread.
    // A quoted message with no provider id (a webchat row, or one that never
    // reached the channel) can still be shown locally but cannot be quoted at
    // the provider, so the reply is sent as a normal message rather than
    // failing - the agent's words matter more than the quote decoration.
    let quoted: { id: string; externalMessageId: string | null } | null = null;
    if (replyToMessageId) {
      quoted = await prisma.message.findFirst({
        where: { id: replyToMessageId, tenantId: req.tenantId!, conversationId },
        select: { id: true, externalMessageId: true },
      });
      if (!quoted) {
        res.status(400).json({ error: "The message you are replying to is not in this conversation" });
        return;
      }
    }

    if (!conversation.channelAccount) {
      res.status(400).json({ error: "Channel not configured for this tenant" }); return;
    }

    // Browser-delivered channels: there is no external API to call. The
    // message row IS the delivery - the widget receives it over the
    // visitor socket and re-reads it on reconnect. Enqueuing an outbound
    // send here would only produce a no-op job and a misleading PENDING.
    if (channel === "WEBCHAT" || channel === "SHOPIFY_LIVE_CHAT") {
      // A person answered: the AI stops here until it is returned (reopen-on-send).
      await takeOverOnHumanReply(req.tenantId!, conversation as any, req.user as any, messageType);
      const reopen = reopenOnSend(conversation, req.user as any);
      if (reopen) await applyReopenOnSend(req.tenantId!, conversationId, reopen);
      const message = await messageService.create({
        tenantId: req.tenantId!,
        conversationId,
        direction: "OUTBOUND",
        body,
        messageType,
        channel,
        senderName: req.user!.email,
        replyToMessageId: quoted?.id,
        // Writing it IS the delivery (above). PENDING here meant a reply the
        // widget had already fetched showed in the inbox as never sent.
        status: "SENT",
      });

      await prisma.conversation.update({
        where: { id: conversationId },
        data: { lastMessageAt: new Date(), updatedAt: new Date() },
      });

      const io = (req as any).io;
      if (io) {
        io.to(`tenant:${req.tenantId}`).emit("message:new", {
          conversationId,
          message,
        });
      }

      res.status(201).json({ data: message });
      return;
    }

    const rawCreds = conversation.channelAccount.credentials;
    const creds = typeof rawCreds === "string" ? decryptCredentials(rawCreds) : (rawCreds as any);
    if (!creds?.accessToken) {
      res.status(400).json({ error: "Channel not configured for this tenant" }); return;
    }

    // The customer-service window, before anything is written (B7).
    const refused = await replyWindowRefusal(conversation as any);
    if (refused) { res.status(refused.status).json(refused.body); return; }

    // A person writing into a CLOSED conversation reopens it (reopen-on-send);
    // after the window check, so a refused send changes nothing. A person
    // answering takes the conversation from the AI first (human_replied).
    await takeOverOnHumanReply(req.tenantId!, conversation as any, req.user as any, messageType);
    const reopen = reopenOnSend(conversation, req.user as any);
    if (reopen) await applyReopenOnSend(req.tenantId!, conversationId, reopen);

    // ── Email threading ──
    //
    // The route carries the agent's CHOICE; the outgoing worker does the
    // resolution. Keeping it there means the bot, flows, approvals and
    // scheduled sends thread correctly too, without every producer having to
    // learn what a References header is.
    //
    // A deliberately new thread is the only case that needs anything here: its
    // subject is the agent's, and it must carry no In-Reply-To, no References
    // and no thread id, because those are exactly what would drag it back into
    // the conversation they chose to leave.
    const isEmail = EMAIL_CHANNELS.has(channel);
    const startsNewThread = isEmail && emailReplyMode === "new";
    const emailThread: EmailThreadContext | undefined =
      startsNewThread && subject ? { subject } : undefined;

    const message = await messageService.create({
      tenantId: req.tenantId!,
      conversationId,
      direction: "OUTBOUND",
      body,
      messageType,
      senderName: req.user!.email,
      replyToMessageId: quoted?.id,
      // Recorded on our side too, so the NEXT reply can chain onto this one
      // even if the customer never writes back in between.
      // A new thread's subject is recorded now so the NEXT reply chains onto
      // it. Everything else is stamped by the worker once the provider answers.
      metadata: emailThread ? { email: { subject: emailThread.subject } } : undefined,
    });

    await outgoingMessageQueue.add("send", {
      tenantId: req.tenantId!,
      conversationId,
      channel,
      channelAccountId: conversation.channelAccountId!,
      recipientExternalId: recipientId,
      body,
      messageType: messageType || "text",
      senderName: req.user!.email,
      // Typed by a person in the inbox: may use Meta's Human Agent window (Instagram, Messenger; HUMAN_AGENT_TAG).
      humanAgent: true,
      messageId: message.id,
      // The PROVIDER's id, not ours. This is what the channel needs to render
      // the quote on the customer's phone.
      replyToExternalId: quoted?.externalMessageId ?? undefined,
      emailThread,
      emailReplyMode: isEmail ? (emailReplyMode || "reply") : undefined,
    }, { attempts: 3, backoff: { type: "exponential", delay: 1000 } });

    res.status(201).json({ data: message });
  } catch (err) {
    console.error("Send message error:", err);
    res.status(500).json({ error: "Failed to send message" });
  }
});

// ─── Templates in a conversation (B7, 2026-10-12) ───────────
//
// Past WhatsApp's 24h window only an approved template may be sent; it is
// also what reopens the window when the customer answers. The template list
// in Outreach (/api/templates) is for admins, so the people answering
// conversations had no way to see or send one here.

/** The approved templates of this conversation's WhatsApp number. */
async function usableTemplates(tenantId: string, conversation: { channel: string | null; channelAccountId: string | null }) {
  if ((conversation.channel || "WHATSAPP") !== "WHATSAPP") return [];
  return prisma.messageTemplate.findMany({
    where: {
      tenantId,
      status: "APPROVED",
      isActive: true,
      OR: [{ channel: "WHATSAPP" as any }, { channel: null }],
      // Bound to this number, or to none (a template from before numbers were bound).
      AND: [{ OR: [{ channelAccountId: conversation.channelAccountId }, { channelAccountId: null }] }],
    },
    orderBy: [{ name: "asc" }, { language: "asc" }],
  });
}

/**
 * The template the number reopens a conversation with (Omer I4, 2026-12-01): its own setting
 * (channelAccount.platformMeta.reopenTemplateId) when that template is still usable here, else GOTCHA's own reopen
 * template (gotcha_reopen, in the conversation's language first), else none. The picker starts on it.
 */
export async function reopenDefault(tenantId: string, conversation: { channelAccountId: string | null; detectedLocale?: string | null }, templates: Array<{ id: string; name: string; language: string }>): Promise<string | null> {
  if (!templates.length) return null;
  const account: any = conversation.channelAccountId
    ? await prisma.channelAccount.findFirst({ where: { id: conversation.channelAccountId, tenantId }, select: { platformMeta: true } }).catch(() => null)
    : null;
  const chosen = typeof account?.platformMeta?.reopenTemplateId === "string" ? account.platformMeta.reopenTemplateId : null;
  if (chosen && templates.some((t) => t.id === chosen)) return chosen;
  const own = templates.filter((t) => t.name === "gotcha_reopen");
  const lang = String(conversation.detectedLocale ?? "").slice(0, 2).toLowerCase();
  return (own.find((t) => String(t.language).toLowerCase().startsWith(lang) && lang) ?? own[0])?.id ?? null;
}

router.get("/:conversationId/reply-templates", async (req: Request, res: Response) => {
  try {
    const conversation = await prisma.conversation.findFirst({
      where: { id: req.params.conversationId as string, tenantId: req.tenantId! },
      select: { channel: true, channelAccountId: true, detectedLocale: true } as any,
    });
    if (!conversation) { res.status(404).json({ error: "Conversation not found" }); return; }
    const templates = await usableTemplates(req.tenantId!, conversation as any);
    const defaultTemplateId = await reopenDefault(req.tenantId!, conversation as any, templates as any[]);
    res.setHeader("Cache-Control", "private, no-store");
    res.json({
      defaultTemplateId,
      data: templates.map((t: any) => ({
        id: t.id,
        name: t.name,
        language: t.language,
        category: t.category,
        body: t.body,
        headerType: t.headerType ?? null,
        headerContent: t.headerType === "TEXT" ? t.headerContent ?? null : null,
        footer: t.footer ?? null,
        buttons: t.buttons ?? [],
        // What the agent fills in, in order, with the sample the form can show.
        placeholders: templatePlaceholders(`${t.headerType === "TEXT" ? t.headerContent ?? "" : ""} ${t.body ?? ""}`).map((key) => ({
          key,
          sample: (Array.isArray(t.variables) ? (t.variables as any[]).find((v) => v?.key === key)?.sample : null) ?? null,
        })),
      })),
    });
  } catch (err) {
    console.error("List reply templates error:", err);
    res.status(500).json({ error: "Failed to list templates" });
  }
});

const sendTemplateSchema = z.object({
  templateId: z.string().min(1),
  variables: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
});

router.post("/:conversationId/messages/template", validate(sendTemplateSchema), async (req: Request, res: Response) => {
  try {
    const conversationId = req.params.conversationId as string;
    const { templateId, variables } = req.body as { templateId: string; variables?: Record<string, string | number> };
    const found = await prisma.conversation.findFirst({
      where: { id: conversationId, tenantId: req.tenantId! },
      include: { channelAccount: true },
    });
    if (!found) { res.status(404).json({ error: "Conversation not found" }); return; }
    const conversation = await ensureChannelAccount(found);
    if ((conversation.channel || "WHATSAPP") !== "WHATSAPP") {
      res.status(400).json({ error: "Templates are sent on WhatsApp only", code: "TEMPLATES_WHATSAPP_ONLY" }); return;
    }
    if (!conversation.channelAccount) { res.status(400).json({ error: "Channel not configured for this tenant" }); return; }
    const rawCreds = conversation.channelAccount.credentials;
    const creds = typeof rawCreds === "string" ? decryptCredentials(rawCreds) : (rawCreds as any);
    if (!creds?.accessToken) { res.status(400).json({ error: "Channel not configured for this tenant" }); return; }

    const tmpl = (await usableTemplates(req.tenantId!, conversation as any)).find((t: any) => t.id === templateId);
    if (!tmpl) {
      res.status(409).json({ error: "This template is not approved for this number", code: "TEMPLATE_NOT_USABLE" }); return;
    }

    const values = Object.fromEntries(Object.entries(variables ?? {}).map(([k, v]) => [k, String(v)]));
    const body = renderTemplateText(tmpl as any, values);
    // A person sent it: the AI stops here until it is returned (human_replied).
    await takeOverOnHumanReply(req.tenantId!, conversation as any, req.user as any, "template");
    const message = await messageService.create({
      tenantId: req.tenantId!,
      conversationId,
      direction: "OUTBOUND",
      body,
      messageType: "template",
      senderName: req.user!.email,
      metadata: { template: { id: tmpl.id, name: tmpl.name, language: tmpl.language } },
    });
    await outgoingMessageQueue.add("send", {
      tenantId: req.tenantId!,
      conversationId,
      channel: "WHATSAPP",
      channelAccountId: conversation.channelAccountId!,
      recipientExternalId: conversation.customerExternalId,
      body,
      messageType: "template",
      senderName: req.user!.email,
      messageId: message.id,
      templateName: tmpl.name,
      templateLanguage: tmpl.language || "en",
      templateComponents: buildTemplateComponents(tmpl as any, values),
    } as any, { attempts: 3, backoff: { type: "exponential", delay: 1000 } });
    res.status(201).json({ data: message });
  } catch (err) {
    console.error("Send template error:", err);
    res.status(500).json({ error: "Failed to send template" });
  }
});

// ─── Send Media Message (file upload) ────────────────────────
router.post("/:conversationId/messages/media", async (req: Request, res: Response) => {
  try {
    const conversationId = req.params.conversationId as string;

    const found = await prisma.conversation.findFirst({
      where: { id: conversationId, tenantId: req.tenantId! },
      include: { channelAccount: true },
    });
    if (!found) { res.status(404).json({ error: "Conversation not found" }); return; }
    const conversation = await ensureChannelAccount(found);
    if (!conversation.channelAccount) { res.status(400).json({ error: "Channel not configured" }); return; }
    const channel = conversation.channel || "WHATSAPP";
    // Browser-delivered channels (2026-12-02, Omer: an agent's image into the website chat was refused with
    // "Channel not configured"): a webchat account's credentials are the widget's config, with no access token,
    // and there is no provider to call. As in the text route, the row IS the delivery: written SENT, it reaches
    // the visitor over the visitor socket (signed link) and on her next read. No reply window, no queue.
    const browserDelivered = channel === "WEBCHAT" || channel === "SHOPIFY_LIVE_CHAT";

    if (!browserDelivered) {
      const rawCreds = conversation.channelAccount.credentials;
      const creds = typeof rawCreds === "string" ? decryptCredentials(rawCreds) : (rawCreds as any);
      if (!creds?.accessToken) { res.status(400).json({ error: "Channel not configured" }); return; }

      // The window first: a refused send stores no file and no row (B7).
      const refused = await replyWindowRefusal(conversation as any);
      if (refused) { res.status(refused.status).json(refused.body); return; }
    }

    // Parse multipart form data manually using built-in approach
    const contentType = req.headers["content-type"] || "";
    if (!contentType.includes("multipart/form-data")) {
      res.status(400).json({ error: "Expected multipart/form-data" }); return;
    }

    // Use busboy for multipart parsing
    const busboy = (await import("busboy")).default;
    const bb = busboy({ headers: req.headers, limits: { fileSize: MAX_FILE_SIZE, files: 1 } });

    let fileBuffer: Buffer | null = null;
    let originalName = "";
    let mimeType = "";
    let caption = "";

    await new Promise<void>((resolve, reject) => {
      bb.on("file", (_fieldname: string, file: any, info: { filename: string; mimeType: string }) => {
        originalName = info.filename;
        mimeType = info.mimeType;
        const chunks: Buffer[] = [];
        file.on("data", (chunk: Buffer) => chunks.push(chunk));
        file.on("end", () => { fileBuffer = Buffer.concat(chunks); });
      });
      bb.on("field", (fieldname: string, val: string) => {
        if (fieldname === "body" || fieldname === "caption") caption = val;
      });
      bb.on("finish", resolve);
      bb.on("error", reject);
      req.pipe(bb);
    });

    if (!fileBuffer || !originalName) {
      res.status(400).json({ error: "No file uploaded" }); return;
    }

    // Determine message type from mime
    let messageType = "document";
    if (mimeType.startsWith("image/")) messageType = "image";
    else if (mimeType.startsWith("video/")) messageType = "video";

    // Save file to uploads directory
    // Only an allowlisted extension is ever stored: the uploader's name could
    // say ".html" (2026-10-09). The original name still goes on the message.
    const ext = safeUploadExtension(path.extname(originalName), getExtFromMime(mimeType));
    const savedName = `${crypto.randomUUID()}${ext}`;
    const filePath = path.join(UPLOADS_DIR, savedName);
    fs.writeFileSync(filePath, fileBuffer);

    const mediaUrl = `${UPLOADS_BASE_URL}/${savedName}`;

    // The job carries the STORED path, never a public /api/uploads link: the
    // outgoing worker signs a short-lived /api/media/s link at send time
    // (2026-10-10). The worker has no PUBLIC_URL of its own, so the origin
    // travels with the job.
    const publicBaseUrl = process.env.PUBLIC_URL || process.env.NEXT_PUBLIC_API_URL || "";

    // A person sent it: the AI stops here until it is returned (human_replied).
    await takeOverOnHumanReply(req.tenantId!, conversation as any, req.user as any, messageType);

    if (browserDelivered) {
      const reopen = reopenOnSend(conversation, req.user as any);
      if (reopen) await applyReopenOnSend(req.tenantId!, conversationId, reopen);
      // create() emits message:new to the inbox and on the bus; the visitor relay signs the media for the widget.
      const message = await messageService.create({
        tenantId: req.tenantId!,
        conversationId,
        direction: "OUTBOUND",
        body: caption || "",
        messageType,
        channel,
        senderName: req.user!.email,
        mediaUrl,
        fileName: originalName,
        metadata: { media: uploadMediaFacts(mimeType, (fileBuffer as Buffer).length, originalName) },
        status: "SENT",
      });
      await prisma.conversation.update({ where: { id: conversationId }, data: { lastMessageAt: new Date(), updatedAt: new Date() } });
      res.status(201).json({ data: message });
      return;
    }

    const message = await messageService.create({
      tenantId: req.tenantId!,
      conversationId,
      direction: "OUTBOUND",
      body: caption || "",
      messageType,
      senderName: req.user!.email,
      mediaUrl,
      fileName: originalName,
      // Same shape the incoming worker writes for customer media (2026-10-09).
      metadata: { media: uploadMediaFacts(mimeType, (fileBuffer as Buffer).length, originalName) },
    });

    await outgoingMessageQueue.add("send", {
      tenantId: req.tenantId!,
      conversationId,
      channel,
      channelAccountId: conversation.channelAccountId!,
      recipientExternalId: conversation.customerExternalId,
      body: caption || "",
      messageType,
      senderName: req.user!.email,
      // Typed by a person in the inbox: may use Meta's Human Agent window (Instagram, Messenger; HUMAN_AGENT_TAG).
      humanAgent: true,
      messageId: message.id,
      mediaUrl,
      publicBaseUrl,
      fileName: originalName,
    }, { attempts: 3, backoff: { type: "exponential", delay: 1000 } });

    res.status(201).json({ data: message });
  } catch (err) {
    console.error("Send media message error:", err);
    res.status(500).json({ error: "Failed to send media message" });
  }
});

/**
 * metadata.media for an agent's upload (2026-10-09): busboy's declared type,
 * the bytes actually received, and the uploader's name made safe to render.
 */
function uploadMediaFacts(mimeType: string, byteSize: number, originalName: string) {
  const name = originalName
    .replace(/[\\/]/g, "_")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .slice(0, 180);
  return {
    mimeType: mimeType.split(";")[0]?.trim().toLowerCase() || null,
    byteSize,
    originalName: name || null,
  };
}

function getExtFromMime(mime: string): string {
  const map: Record<string, string> = {
    "image/jpeg": ".jpg", "image/png": ".png", "image/gif": ".gif", "image/webp": ".webp",
    "video/mp4": ".mp4", "video/webm": ".webm",
    "application/pdf": ".pdf",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
    "application/zip": ".zip",
  };
  return map[mime] || ".bin";
}

// ─── Message media (logged in) ───────────────────────────────
// The inbox's URL for a stored upload (2026-10-10, replacing the public
// /api/uploads). Inherits authenticate, tenant, active tenant and the
// conversation visibility check above. The name must be exactly the one this
// message stored, so no other file, and no path outside the directory, is
// reachable. Every refusal is the same bare 404.
router.get("/:conversationId/messages/:messageId/media/:storedName", async (req: Request, res: Response) => {
  try {
    const storedName = String(req.params.storedName);
    if (!STORED_UPLOAD_NAME.test(storedName)) return mediaNotFound(res);
    // The caller already chose this conversation, so an imported one's media
    // opens too (same reason as listByConversation).
    const message = await withHistoricalRecords(() => prisma.message.findFirst({
      where: { id: req.params.messageId as string, conversationId: req.params.conversationId as string, tenantId: req.tenantId! },
      select: { mediaUrl: true },
    }));
    if (!message || storedUploadName(message.mediaUrl) !== storedName) return mediaNotFound(res);
    serveStoredUpload(res, UPLOADS_DIR, storedName);
  } catch {
    mediaNotFound(res);
  }
});

// ─── A short-lived link to a message's file (logged in) ──────
// The phone app opens a document (a PDF) in the phone's own viewer, outside
// the app, where there is no GOTCHA login: the logged-in URL above answered
// 401 there (Omer, 2026-11-04). This mints the same signed link the providers
// fetch with (GET /api/media/s/:m), for five minutes, for a caller who may
// open the file here: same tenant, the visibility check above, and a file the
// message stored. Anything else is the same bare 404.
export const MEDIA_LINK_TTL_SECONDS = 300;
router.get("/:conversationId/messages/:messageId/media-link", async (req: Request, res: Response) => {
  try {
    const message = await withHistoricalRecords(() => prisma.message.findFirst({
      where: { id: req.params.messageId as string, conversationId: req.params.conversationId as string, tenantId: req.tenantId! },
      select: { id: true, mediaUrl: true },
    }));
    if (!message || !storedUploadName(message.mediaUrl)) return mediaNotFound(res);
    const signed = signMediaUrl({ messageId: message.id, tenantId: req.tenantId!, ttlSeconds: MEDIA_LINK_TTL_SECONDS });
    res.setHeader("Cache-Control", "private, no-store");
    res.json({ data: { url: signedMediaPath(message.id, signed), expiresAt: new Date(signed.exp * 1000).toISOString() } });
  } catch {
    mediaNotFound(res);
  }
});

// ─── Delete Message ──────────────────────────────────────────
router.delete("/:conversationId/messages/:messageId", async (req: Request, res: Response) => {
  try {
    const userRole = (req as any).user?.role;

    if (userRole !== "ADMIN" && userRole !== "SYSTEM_ADMIN") {
      res.status(403).json({ error: "Insufficient permissions" });
      return;
    }

    const message = await prisma.message.findFirst({
      where: {
        id: req.params.messageId as string,
        tenantId: req.tenantId!,
        conversationId: req.params.conversationId as string,
      },
    });

    if (!message) {
      res.status(404).json({ error: "Message not found" });
      return;
    }

    await prisma.message.delete({ where: { id: message.id } });

    res.json({ data: { deleted: true, messageId: message.id } });
  } catch (err: any) {
    res.status(500).json({ error: "Failed to delete message" });
  }
});

export default router;
