import crypto from "crypto";
import { Router, Request, Response } from "express";
import {
  prisma,
  incomingMessageQueue,
  publishEvent,
  detectInboundAdapter,
  gmailInboundAdapter,
  gmailFetchNewMessages,
  outlookInboundAdapter,
  fetchOutlookMessage,
  slackInboundAdapter,
  decryptCredentials,
  crossTenantMiddleware,
  verifyWebhookSignature,
  verifySharedSecretToken,
  timingSafeEqualStr,
  reportOperationalFailure,
  ERROR_CODES,
  isPlatformWaba,
  isPlatformPhoneNumberId,
  metaTemplateStatus,
  applyPlatformTemplateStatus,
  notePlatformPhoneQuality,
  channelHealthQueue,
  whatsappAccessRemoval,
} from "@chatcenter/shared";

const IS_PRODUCTION = process.env.NODE_ENV === "production";
import type { NormalizedInboundMessage, NormalizedStatusUpdate, NormalizedOutboundEcho } from "@chatcenter/shared";
import * as sharedIndex from "@chatcenter/shared";
import { paymentBlockFromStatus } from "@chatcenter/shared/src/lib/whatsapp-phone-handoff";
import { splitPartIds } from "@chatcenter/shared/src/channels/meta-attachments";

/** How long an Instagram echo waits before the worker reads it (our own send stores its mid in the meantime). */
export const IG_ECHO_DELAY_MS = 15_000;
/** The payment signal's durable setting, through the shared reader and writer (read when used). */
const PAYMENT_SETTINGS = {
  read: (t: string, k: string) => sharedIndex.readDurableSetting(t, k),
  write: (t: string, k: string, v: string | null, by?: string) => sharedIndex.writeDurableSetting(t, k, v, by),
};

const router = Router();

/**
 * Verify a Meta webhook against every app secret that could legitimately have
 * signed it.
 *
 * GOTCHA talks to Meta through TWO apps, not one. WhatsApp and Messenger live
 * in the Facebook app (`META_APP_ID`); Instagram is connected through Instagram
 * Login, which is a SEPARATE app with its own id and its own secret. Meta signs
 * each delivery with the secret of the app that owns the subscription.
 *
 * This code used to verify everything with `WHATSAPP_APP_SECRET ||
 * META_APP_SECRET`, so every Instagram message failed the HMAC and was dropped
 * fail-closed at the door - while the connect flow, the subscription and the
 * channel row all looked perfectly healthy, because those go through the auth
 * service, which DOES have the Instagram secret. The customer sees "connected"
 * and never receives a DM. Confirmed in production on 2026-08-16:
 * `Rejected INSTAGRAM webhook: signature mismatch`, immediately after a real
 * customer message reached us.
 *
 * Both secrets are tried rather than switching strictly on channel. The app
 * layout is a deployment fact, not a property of the payload: a workspace may
 * run one app for everything, or two, and either app's secret can be rotated
 * independently. Trying both is correct in all of those and needs no redeploy
 * when one changes.
 *
 * This does NOT weaken the gate. Each candidate is the full HMAC check, a
 * signature matching none of them is still rejected, and a request with no
 * signature or no configured secret still fails closed.
 *
 * The Facebook app's secret can be configured under two names, and both are
 * candidates. With `WHATSAPP_APP_SECRET || META_APP_SECRET` only the first was
 * ever tried, so when the two named DIFFERENT apps (dev on 2026-10-10: the
 * first was the prod app's secret, the second the dev app's) every delivery
 * for a number or Page subscribed to the second app failed the HMAC and was
 * dropped, while connect and health looked fine.
 */
function verifyMetaSignature(adapter: { channel: string; getSignatureHeader(): string; verifySignature(s: string, b: Buffer, sig: string): boolean }, req: Request) {
  // Ordered by which app most likely signed this channel, so the common case
  // matches on the first try.
  type Named = { name: string; secret: string | undefined };
  const fbSecrets: Named[] = [
    { name: "WHATSAPP_APP_SECRET", secret: process.env.WHATSAPP_APP_SECRET },
    { name: "META_APP_SECRET", secret: process.env.META_APP_SECRET },
  ];
  const igSecret: Named = { name: "INSTAGRAM_APP_SECRET", secret: process.env.INSTAGRAM_APP_SECRET };
  const ordered = adapter.channel === "INSTAGRAM" ? [igSecret, ...fbSecrets] : [...fbSecrets, igSecret];

  // One candidate per distinct secret, named by the first env var holding it.
  const seen = new Set<string>();
  const configured = ordered.filter((c) => !!c.secret && !seen.has(c.secret) && (seen.add(c.secret), true));
  // With nothing configured, still make ONE call with an empty secret so the
  // "not configured" verdict keeps coming from the shared verifier rather than
  // being re-implemented here with a reason string that could drift from it.
  const candidates: Named[] = configured.length > 0 ? configured : [{ name: "none", secret: undefined }];

  let last: ReturnType<typeof verifyWebhookSignature> = { ok: false, reason: "signature mismatch" };
  for (const { name, secret } of candidates) {
    const verdict = verifyWebhookSignature({
      secret,
      rawBody: (req as any).rawBody,
      signature: req.headers[adapter.getSignatureHeader()] as string | undefined,
      verify: (s, b, sig) => adapter.verifySignature(s, b, sig),
    });
    // Which app signed it, by env NAME (never the value): the only way to tell
    // two subscriptions delivering the same event apart (2026-10-11, every
    // Instagram event arrived twice ~400ms apart).
    if (verdict.ok) return { ...verdict, via: name };
    // A missing body or missing header is a property of the REQUEST, not of the
    // secret, so retrying with another key cannot help and the reason must not
    // be flattened into "signature mismatch" - that is the difference between
    // "the wrong app signed this" and "our body parser is misconfigured".
    if (verdict.reason !== "signature mismatch") return verdict;
    last = verdict;
  }
  return last;
}

// Inbound webhooks arrive without a user JWT - the tenant is derived by
// looking up the target ChannelAccount across all tenants. That lookup
// is a legitimate cross-tenant query; enable the Prisma tenant-guard
// opt-out for this entire router. Safe because these endpoints verify
// provider signatures before touching anything.
router.use(crossTenantMiddleware);

// Webhook verification (GET) - shared by WhatsApp and Messenger
router.get("/", (req: Request, res: Response) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];
  const verifyToken = process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN;

  if (mode !== "subscribe" || token !== verifyToken) {
    // The Meta verification handshake failed. Either the configured token
    // drifted from the one in the Meta dashboard - in which case NO webhook
    // will ever be delivered - or someone is probing the endpoint.
    // The report can never change the answer: a 5xx here makes Meta retry
    // (2026-10-09), and the answer below is always 403.
    try {
      reportOperationalFailure({
        errorCode: ERROR_CODES.webhook_verification_failed,
        domain: "webhook", service: "webhook", provider: "meta",
        context: { mode: String(mode ?? "none"), configured: Boolean(verifyToken) },
      });
    } catch (err: any) {
      console.warn("[webhook] verification failure could not be reported:", err?.message);
    }
  }
  if (mode === "subscribe" && token === verifyToken) {
    console.log("Webhook verified");
    res.status(200).send(challenge);
  } else {
    res.status(403).send("Forbidden");
  }
});

// Unified webhook handler (POST) - detects platform via adapter pattern
router.post("/", async (req: Request, res: Response) => {
  // Always respond 200 quickly (required by both WhatsApp and Messenger)
  res.sendStatus(200);

  try {
    const body = req.body;
    // 500 chars used to be the cap, and it cut one field short of the message
    // `type` on a real WhatsApp payload - so the one investigation that needed
    // it found the log stopping exactly before the answer. 2000 covers a
    // message object with its contacts block and errors array; a media-heavy
    // history chunk is still truncated, which is fine - those are diagnosed
    // from their own [WEBHOOK.HISTORY] line.
    console.log(`[WEBHOOK] Incoming: object=${body?.object}, entries=${body?.entry?.length || 0}`, JSON.stringify(body).slice(0, 2000));

    // Surface `failed` message statuses as their own untruncated log line.
    // The block above caps at 500 chars, which chops off the error code we
    // need to diagnose template rejects. Walk the payload for WhatsApp
    // `statuses[].status === "failed"` entries and emit one line each
    // carrying the full wamid + error code + error title + error_data.
    try {
      const entries = Array.isArray(body?.entry) ? body.entry : [];
      for (const entry of entries) {
        const changes = Array.isArray(entry?.changes) ? entry.changes : [];
        for (const ch of changes) {
          const statuses = Array.isArray(ch?.value?.statuses) ? ch.value.statuses : [];
          for (const s of statuses) {
            if (s?.status !== "failed") continue;
            const wamid = String(s?.id ?? "").slice(-32);
            const errs = Array.isArray(s?.errors) ? s.errors : [];
            for (const e of errs) {
              console.warn(
                `[WEBHOOK.FAIL] wamid=...${wamid} code=${e?.code ?? "?"} title=${JSON.stringify(e?.title ?? "")} details=${JSON.stringify(e?.error_data ?? e?.message ?? "")}`,
              );
            }
            if (errs.length === 0) {
              console.warn(`[WEBHOOK.FAIL] wamid=...${wamid} status=failed (no errors array)`);
            }
          }
        }
      }
    } catch { /* observability only - never crash the webhook on a logging miss */ }

    // Step 1: Detect which platform sent this webhook
    const adapter = detectInboundAdapter(body);
    if (!adapter) {
      console.warn("Webhook received from unknown platform:", body?.object);
      return;
    }

    // Step 2: Verify signature (MANDATORY, fail-closed). Verification is done
    // via the shared verifier so no route can regress to the old "skip when the
    // header is absent" bypass. A missing signature, missing/unconfigured app
    // secret, or HMAC mismatch all drop the request.
    const verdict = verifyMetaSignature(adapter, req);
    if (!verdict.ok) {
      console.error(`[WEBHOOK] Rejected ${adapter.channel} webhook: ${verdict.reason}`);
      // Single failures are internet background noise - a scanner, a stale
      // secret, a provider replaying an old delivery. The RATE is the signal,
      // which is why the alert on this code is a spike rule and not per-event.
      reportOperationalFailure({
        errorCode: ERROR_CODES.webhook_signature_invalid,
        domain: "webhook", service: "webhook",
        provider: String(adapter.channel).toLowerCase(),
        context: { reason: verdict.reason },
      });
      return;
    }
    console.log(`[WEBHOOK] ${adapter.channel} signature verified via=${(verdict as { via?: string }).via ?? "?"}`);

    // Step 2.5: Template-related updates from WhatsApp arrive at the WABA level
    // (entry.id = WABA id, no phone_number_id), so they cannot be resolved via
    // resolveChannelAccountExternalId. Handle them independently up-front.
    const TEMPLATE_FIELDS = new Set([
      "message_template_status_update",
      "template_category_update",
      "template_correct_category_detection",
      "message_template_components_update",
      "message_template_quality_update",
    ]);
    if (adapter.channel === "WHATSAPP") {
      for (const entry of body.entry || []) {
        // The platform number's quality and messaging limit (its WABA has no
        // ChannelAccount, so nothing else would record them).
        for (const c of (entry.changes || []).filter((x: any) => x.field === "phone_number_quality_update")) {
          if (await isPlatformWaba(String(entry.id || ""))) {
            await notePlatformPhoneQuality(c.value || {}).catch((e: any) => console.warn("[WEBHOOK] platform quality update failed:", e?.message));
          }
        }
        // Meta removed our app from a business's WhatsApp account
        // (PARTNER_REMOVED, PARTNER_APP_UNINSTALLED; 2026-11-22). Nothing read
        // this before, so the channel went on saying CONNECTED. The webhook only
        // forwards it: the channel health worker owns the channel's status. The
        // WABA is the one named inside the value, never entry.id.
        for (const c of (entry.changes || []).filter((x: any) => x.field === "account_update")) {
          const removal = whatsappAccessRemoval(c.value);
          if (!removal) continue;
          console.warn(`[WEBHOOK] WhatsApp ${removal.event} for WABA ${removal.wabaId}: forwarded to the channel health worker`);
          await channelHealthQueue
            .add("whatsapp-access-removed", { type: "whatsapp_access_removed", ...removal }, { attempts: 5, backoff: { type: "exponential", delay: 5_000 }, removeOnComplete: { count: 50 }, removeOnFail: { count: 50 } })
            .catch((e: any) => console.error(`[WEBHOOK] could not forward WhatsApp ${removal.event} for WABA ${removal.wabaId}:`, e?.message));
        }
        const templateChanges = (entry.changes || []).filter((c: any) => TEMPLATE_FIELDS.has(c.field));
        if (templateChanges.length === 0) continue;

        const wabaId = String(entry.id || "");
        if (!wabaId) continue;

        // Find the matching channel account by decrypting credentials (rare event, OK to iterate)
        const candidates = await prisma.channelAccount.findMany({
          where: { channel: "WHATSAPP", isActive: true },
        });
        let matchedAccount: typeof candidates[number] | null = null;
        for (const acc of candidates) {
          try {
            const creds = decryptCredentials(acc.credentials as any);
            if (String(creds?.wabaId || "") === wabaId) {
              matchedAccount = acc;
              break;
            }
          } catch {}
        }
        if (!matchedAccount) {
          // GOTCHA's own alerts number has no ChannelAccount: its WABA's
          // template statuses go to platform_whatsapp_templates (2026-11-15).
          if (await isPlatformWaba(wabaId)) {
            for (const change of templateChanges) {
              if (change.field !== "message_template_status_update") continue;
              const tu = change.value || {};
              const status = metaTemplateStatus(tu.event);
              if (!tu.message_template_name || !status) continue;
              await applyPlatformTemplateStatus({
                name: String(tu.message_template_name),
                language: tu.message_template_language ? String(tu.message_template_language) : null,
                metaTemplateId: tu.message_template_id ? String(tu.message_template_id) : null,
                status,
                rejectedReason: tu.reason ? String(tu.reason) : null,
                source: "webhook",
              }).catch((e: any) => console.error("[WEBHOOK] platform template update failed:", e?.message));
              console.log(`[WEBHOOK] Platform template "${tu.message_template_name}" ${tu.message_template_language ?? ""} -> ${status}`);
            }
            continue;
          }
          console.warn(`[WEBHOOK] No channel account found for WABA ${wabaId} template update`);
          continue;
        }

        // Meta's own id first; otherwise name AND language on this number (or
        // an unbound one). By name alone, a status for the English template
        // overwrote the Hebrew one of the same name (2026-10-13).
        const whereTemplate = (name: string, language: string | null, metaTemplateId: string | null) => ({
          tenantId: matchedAccount!.tenantId,
          channel: "WHATSAPP" as const,
          OR: [
            ...(metaTemplateId ? [{ metaTemplateId }] : []),
            {
              AND: [
                { name },
                ...(language ? [{ language }] : []),
                ...(metaTemplateId ? [{ metaTemplateId: null }] : []),
                { OR: [{ channelAccountId: matchedAccount!.id }, { channelAccountId: null }] },
              ],
            },
          ],
        });

        for (const change of templateChanges) {
          try {
            const tu = change.value || {};
            const metaTemplateName = tu.message_template_name;
            const metaTemplateId = tu.message_template_id ? String(tu.message_template_id) : null;
            if (!metaTemplateName) continue;

            const data: any = {};
            if (metaTemplateId) data.metaTemplateId = metaTemplateId;

            switch (change.field) {
              case "message_template_status_update": {
                const statusMap: Record<string, string> = {
                  APPROVED: "APPROVED",
                  REJECTED: "REJECTED",
                  PENDING_DELETION: "APPROVED",
                  DISABLED: "REJECTED",
                  FLAGGED: "REJECTED",
                  // A paused template cannot be sent; it used to be ignored
                  // and stayed APPROVED, so it was still offered.
                  PAUSED: "REJECTED",
                };
                const newStatus = statusMap[tu.event];
                if (!newStatus) continue;
                data.status = newStatus;
                // The exact Meta state rides in front of the reason ("[PAUSED]
                // ..."), as lastError codes do: our enum has no PAUSED/DISABLED.
                const precise = tu.event === "REJECTED" || newStatus === "APPROVED" ? null : String(tu.event);
                if (precise) data.rejectionReason = `[${precise}] ${tu.reason ? String(tu.reason) : ""}`.trim();
                else if (tu.reason) data.rejectionReason = tu.reason;
                else if (newStatus === "APPROVED") data.rejectionReason = null;
                break;
              }
              case "template_category_update": {
                if (tu.new_category) data.category = String(tu.new_category).toUpperCase();
                break;
              }
              case "template_correct_category_detection": {
                // Meta suggests a different category; we just record it in rejectionReason for visibility
                if (tu.correct_category) {
                  data.rejectionReason = `Meta suggested category: ${tu.correct_category}`;
                }
                break;
              }
              case "message_template_quality_update": {
                // Optional: we don't have a column; skip DB write but log
                console.log(`[WEBHOOK] Template "${metaTemplateName}" quality: ${tu.new_quality_score}`);
                if (Object.keys(data).length === 0) continue;
                break;
              }
              case "message_template_components_update": {
                // Meta edited components on their side; we can't reliably map them back, just log
                console.log(`[WEBHOOK] Template "${metaTemplateName}" components updated on Meta`);
                if (Object.keys(data).length === 0) continue;
                break;
              }
            }

            if (Object.keys(data).length === 0) continue;

            const metaLanguage = tu.message_template_language ? String(tu.message_template_language) : null;
            await prisma.messageTemplate.updateMany({
              where: whereTemplate(metaTemplateName, metaLanguage, metaTemplateId),
              data,
            });
            console.log(`[WEBHOOK] Template "${metaTemplateName}" updated via ${change.field}:`, data);
          } catch (tplErr) {
            console.error(`[WEBHOOK] ${change.field} error:`, tplErr);
          }
        }
      }
    }

    // Step 3: Resolve tenant via ChannelAccount
    const channelExternalId = adapter.resolveChannelAccountExternalId(body);
    if (!channelExternalId) {
      // Template-only payloads are already handled in Step 2.5; silent return is fine.
      return;
    }

    const channelAccount = await prisma.channelAccount.findFirst({
      where: { externalId: channelExternalId, channel: adapter.channel, isActive: true },
    });

    if (!channelAccount) {
      // GOTCHA's own number (approval requests to managers) belongs to no
      // workspace: only its button replies are taken, as approval decisions.
      // The console's number or the env one: both during a switch, so a tap
      // on a message sent before it still lands (2026-11-15).
      if (adapter.channel === "WHATSAPP" && (await isPlatformPhoneNumberId(channelExternalId))) {
        for (const msg of adapter.extractMessages(body)) {
          const payload = msg.content.interactiveReply?.payload;
          if (!payload) continue;
          await incomingMessageQueue.add("platform-approval-reply", { payload, senderId: msg.senderId }, { jobId: `platform-approval-${msg.externalMessageId}` });
        }
        return;
      }
      console.warn(`No channel account found for ${adapter.channel} account: ${channelExternalId}`);
      return;
    }

    const tenantId = channelAccount.tenantId;
    const channelAccountId = channelAccount.id;

    // Step 4: Extract and enqueue normalized messages
    const messages = adapter.extractMessages(body);
    // One provider message split into several rows (Instagram/Messenger attachments): the first row's job names the rest.
    const partIds = splitPartIds(messages.map((m) => m.externalMessageId));
    for (const msg of messages) {
      const { body: msgBody, messageType, mediaUrl, fileName, mimeType } = normalizeContentToBodyAndType(msg);
      const parts = partIds.get(msg.externalMessageId);
      await incomingMessageQueue.add(
        "process",
        {
          tenantId,
          channel: adapter.channel,
          channelAccountId,
          normalizedMessage: {
            externalMessageId: msg.externalMessageId,
            senderId: msg.senderId,
            senderDisplayName: msg.senderDisplayName,
            timestamp: msg.timestamp.toISOString(),
            contentType: msg.content.type,
            body: msgBody,
            messageType,
            interactiveReply: msg.content.interactiveReply,
            replyToExternalId: msg.replyToExternalId,
            ...(parts?.length ? { partIds: parts } : {}),
            // A reaction or a revoke: the worker applies it to the message it names (support gap 5, 2026-12-08).
            ...(msg.content.messageEvent ? { messageEvent: msg.content.messageEvent } : {}),
            // Click-to-WhatsApp origin. Travels with the message because the
            // worker owns conversation creation - it is the only place that
            // knows whether this is the conversation's FIRST message.
            referral: msg.referral,
            // Structured and already reduced by the adapter to name, numbers,
            // emails and organization. The worker copies producer metadata onto
            // the message row verbatim.
            ...(msg.content.contacts?.length || msg.content.unsupported || msg.content.storyMention || msg.content.location || msg.content.edited || msg.content.igContext
              ? {
                  metadata: {
                    ...(msg.content.contacts?.length ? { contacts: msg.content.contacts } : {}),
                    // A shared location: coordinates, the place's name and
                    // address, and a map link, for the inbox and the AI.
                    ...(msg.content.location ? { location: msg.content.location } : {}),
                    // An Instagram story mention: the story's link, for the
                    // inbox and for "Story mention" automations.
                    ...(msg.content.storyMention ? { storyMention: msg.content.storyMention } : {}),
                    // What an Instagram DM refers to (a story, a post, a reel): the worker downloads its media and
                    // stores our own link in place of Meta's (B1.1/B1.2, 2026-12-14).
                    ...(msg.content.igContext ? { igContext: msg.content.igContext } : {}),
                    // The provider's own reason for a message it could not
                    // represent. Persisted because it is the ONLY evidence
                    // that will exist: the payload log truncates, and the
                    // queue holds the already-normalized message.
                    ...(msg.content.unsupported ? { unsupported: msg.content.unsupported } : {}),
                    // An edit: the body is the corrected text; this names the message it replaces.
                    ...(msg.content.edited ? { edited: msg.content.edited } : {}),
                  },
                }
              : {}),
            mediaUrl,
            fileName,
            mimeType,
          },
        },
        { attempts: 3, backoff: { type: "exponential", delay: 1000 } }
      );
    }

    // Step 4b: Extract and enqueue comment events (IG comments, FB feed
    // comments). Different job name → handled by a separate processor on the
    // same incoming-worker. Adapters that don't implement extractCommentEvents
    // simply yield no events.
    const commentEvents = adapter.extractCommentEvents?.(body) || [];
    for (const ev of commentEvents) {
      await incomingMessageQueue.add(
        "process-comment",
        {
          tenantId,
          channel: adapter.channel as "INSTAGRAM" | "MESSENGER",
          channelAccountId,
          comment: {
            commentId: ev.commentId,
            postId: ev.postId,
            postPermalink: ev.postPermalink,
            text: ev.text,
            fromUserId: ev.fromUserId,
            fromUsername: ev.fromUsername,
            timestamp: ev.timestamp.toISOString(),
            parentCommentId: ev.parentCommentId,
          },
        },
        { attempts: 3, backoff: { type: "exponential", delay: 1000 } }
      );
    }

    // Step 4c (Instagram too since 2026-12-15): Messages the BUSINESS sent from a provider-native app, mirrored
    // back to us. WhatsApp Coexistence only today: the owner replied from the
    // WhatsApp Business app on their phone. Separate job name → separate
    // handler, because an echo is OUTBOUND and must never be fed to the bot as
    // if the customer had written it.
    const echoes = adapter.extractOutboundEchoes?.(body) || [];
    for (const echo of echoes) {
      const { body: echoBody, messageType, mediaUrl, fileName, mimeType } = normalizeContentToBodyAndType(echo);
      await incomingMessageQueue.add(
        "process-echo",
        {
          tenantId,
          channel: adapter.channel as "WHATSAPP" | "INSTAGRAM",
          channelAccountId,
          echo: {
            externalMessageId: echo.externalMessageId,
            ...(echo.appId ? { appId: echo.appId } : {}),
            customerExternalId: echo.customerExternalId,
            businessExternalId: echo.businessExternalId,
            timestamp: echo.timestamp.toISOString(),
            contentType: echo.content.type,
            body: echoBody,
            messageType,
            mediaUrl,
            fileName,
            mimeType,
            ...(echo.content.messageEvent ? { messageEvent: echo.content.messageEvent } : {}),
          },
        },
        // Instagram echoes our own sends too, often before the send has stored its mid: the echo waits so the mid
        // check in the worker sees it (2026-12-15).
        { attempts: 3, backoff: { type: "exponential", delay: 1000 }, ...(adapter.channel === "INSTAGRAM" ? { delay: IG_ECHO_DELAY_MS } : {}) }
      );
    }

    // Step 4d: The business's PAST conversations, delivered once in the minutes
    // after Coexistence onboarding.
    //
    // Enqueued rather than handled here for the usual reason - Meta expects a
    // fast 200 and a chunk can carry thousands of messages - but also for a
    // second one specific to history: this data must never touch the live
    // pipeline. A separate job name means there is no code path from a
    // historical message to the bot, rather than a flag somewhere deciding not
    // to call it.
    //
    // `attempts: 5` is higher than the inbound paths use. Meta grants ONE
    // history sync per onboarding, with no way to ask again; a chunk dropped
    // because Redis blinked is a chunk the customer can never get back without
    // offboarding and repeating Embedded Signup.
    const historyChunks = adapter.extractHistorySync?.(body) || [];
    for (const chunk of historyChunks) {
      await incomingMessageQueue.add(
        "process-history",
        {
          tenantId,
          channelAccountId,
          source: "WHATSAPP_BUSINESS_APP" as const,
          chunk: {
            phase: chunk.phase,
            chunkOrder: chunk.chunkOrder,
            progress: chunk.progress,
            threadCount: chunk.threadCount,
            ...(chunk.unavailable ? { unavailable: chunk.unavailable } : {}),
            messages: chunk.messages.map((m) => {
              const { body: mBody, messageType, mediaUrl, fileName, mimeType } =
                normalizeContentToBodyAndType(m);
              return {
                externalMessageId: m.externalMessageId,
                customerExternalId: m.customerExternalId,
                direction: m.direction,
                timestamp: m.timestamp.toISOString(),
                body: mBody,
                messageType,
                mediaUrl,
                fileName,
                mimeType,
                sourceStatus: m.sourceStatus,
              };
            }),
          },
        },
        { attempts: 5, backoff: { type: "exponential", delay: 2000 } }
      );
    }
    // One structured line PER CHUNK, not one summary per delivery.
    //
    // Chunks arrive out of order across three phases and there is no "done"
    // event other than progress reaching 100, so the only way to answer "did
    // Meta actually send everything" after the fact is a line per chunk with
    // its phase and sequence number. A single aggregate line cannot show a
    // missing chunk 7.
    //
    // Counts and sequence only. A history chunk is a customer's private
    // correspondence and none of it belongs in log aggregation.
    for (const chunk of historyChunks) {
      if (chunk.unavailable) {
        console.warn(
          `[WEBHOOK.HISTORY] account=${channelExternalId} UNAVAILABLE ` +
            `code=${chunk.unavailable.code ?? "-"} reason=${JSON.stringify(chunk.unavailable.reason)}`,
        );
        continue;
      }
      console.log(
        `[WEBHOOK.HISTORY] account=${channelExternalId} phase=${chunk.phase} ` +
          `chunk=${chunk.chunkOrder} progress=${chunk.progress} ` +
          `threads=${chunk.threadCount} messages=${chunk.messages.length}` +
          (chunk.progress >= 100 ? " COMPLETE" : ""),
      );
    }

    // Step 5: Handle status updates inline (lightweight)
    const statusUpdates = adapter.extractStatusUpdates(body);
    for (const status of statusUpdates) {
      await handleStatusUpdate(tenantId, status);
    }

  } catch (err) {
    console.error("Webhook processing error:", err);
  }
});

// ─── Helpers ─────────────────────────────────────────────────

// Shared by the inbound and the business-app-echo paths: both carry the same
// normalized `content`, and both need the same body/type/media flattening.
function normalizeContentToBodyAndType(
  msg: Pick<NormalizedInboundMessage | NormalizedOutboundEcho, "content">,
): { body: string; messageType: string; mediaUrl?: string; fileName?: string; mimeType?: string } {
  const content = msg.content;
  if (content.interactiveReply) {
    return { body: content.interactiveReply.title || content.text || "", messageType: "interactive" };
  }
  // The sender's own filename and the channel's MIME type ride along on every
  // media kind. They are what let the worker save the file under a name a
  // human recognises and pick the right extension when the download's
  // content-type is generic (`application/octet-stream`, which is what a lot
  // of documents actually arrive as).
  const media = { mediaUrl: content.mediaUrl, fileName: content.fileName, mimeType: content.mimeType };
  switch (content.type) {
    case "text":
      return { body: content.text || "", messageType: "text" };
    case "image":
      return { body: content.caption || "[Image]", messageType: "image", ...media };
    case "sticker":
      // Without this case the default branch drops the media id (2026-10-09).
      return { body: content.caption || "[Sticker]", messageType: "sticker", ...media };
    case "document":
      return { body: content.caption || content.fileName || "[Document]", messageType: "document", ...media };
    case "audio":
      // Voice notes stay `messageType: "audio"` rather than getting their own
      // value. `messageType` is read by the unsupported-media gate, the
      // outbound dispatcher and the bubble renderer; a new value would have to
      // be taught to all three to gain nothing, since both render as a player.
      // The distinction lives in the body text the adapter chose.
      return { body: content.text || "[Audio message]", messageType: "audio", ...media };
    case "video":
      return { body: content.caption || "[Video]", messageType: "video", ...media };
    case "location":
      return { body: content.text || "[Location]", messageType: "location" };
    case "contact":
      // The card itself rides on `metadata.contacts`, not in the body. The body
      // is the readable summary an inbox list and a notification need; the
      // structure is what the bubble turns into something clickable.
      return { body: content.text || "[Contact]", messageType: "contact" };
    default:
      return { body: content.text || `[${content.type} message]`, messageType: content.type };
  }
}

/**
 * Meta repeats the conversation's origin on every delivery status for the
 * whole 72-hour window. That redundancy is the point: a conversation whose
 * first message arrived before we captured referrals - or whose referral Meta
 * simply did not send - is still identifiable as ad-sourced from any status
 * that follows.
 *
 * Only ever turns the flag ON. A later status without the marker means Meta
 * stopped repeating it, not that the ad stopped being the source.
 */
async function markAdSourcedConversation(tenantId: string, status: NormalizedStatusUpdate) {
  if (status.conversationOrigin !== "referral_conversion") return;
  const message = await prisma.message.findFirst({
    where: { tenantId, externalMessageId: status.externalMessageId },
    select: { conversationId: true },
  });
  if (!message?.conversationId) return;
  await prisma.conversation.updateMany({
    where: { id: message.conversationId, tenantId, fromAdCampaign: false },
    data: { fromAdCampaign: true, referralAt: new Date() },
  });
}

async function handleStatusUpdate(tenantId: string, status: NormalizedStatusUpdate) {
  await markAdSourcedConversation(tenantId, status).catch((err) =>
    console.warn("[webhook] could not mark ad-sourced conversation:", err?.message ?? err),
  );
  const statusMap: Record<string, string> = {
    sent: "SENT", delivered: "DELIVERED", read: "READ", failed: "FAILED",
  };
  const mappedStatus = statusMap[status.status];
  if (!mappedStatus) return;

  const message = await prisma.message.findFirst({
    where: { externalMessageId: status.externalMessageId },
  });

  if (message) {
    // Persist Meta's failure reason when present so the operator can see
    // *why* - empty error_message after a FAILED webhook is unhelpful. Store
    // BOTH the human string (errorMessage column) and the full structured
    // provider breakdown (metadata.sendError) so an async delivery failure is
    // as diagnosable as a synchronous send failure.
    const failureData =
      mappedStatus === "FAILED" && (status.errorMessage || status.error)
        ? {
            ...(status.errorMessage ? { errorMessage: status.errorMessage } : {}),
            ...(status.error
              ? {
                  metadata: {
                    ...((message.metadata && typeof message.metadata === "object")
                      ? (message.metadata as Record<string, any>)
                      : {}),
                    sendError: status.error,
                  },
                }
              : {}),
          }
        : {};
    await prisma.message.update({
      where: { id: message.id },
      data: {
        status: mappedStatus as any,
        ...failureData,
      },
    });
    // "Leave your number" (W2): Meta accepted the template, then could not bill the business's WABA
    // (131042 on delivery). The widget goes back to the WhatsApp link for a day.
    // Any other WhatsApp send that fails the same way marks its number too (outbound reads it, 2026-12-09).
    await paymentBlockFromStatus(tenantId, message, { mapped: mappedStatus, error: status.error as any }, new Date(), PAYMENT_SETTINGS, async () =>
      message.conversationId
        ? (await prisma.conversation.findFirst({ where: { id: message.conversationId, tenantId, channel: "WHATSAPP" as any }, select: { channelAccountId: true } }))?.channelAccountId ?? null
        : null,
    ).catch(() => false);
    // Mirror onto ScheduledMessage so its UI reflects the real outcome
    // instead of the optimistic SENT the scheduled worker set earlier.
    if (mappedStatus === "FAILED" && (message as any).scheduledMessageId) {
      try {
        await prisma.scheduledMessage.update({
          where: { id: (message as any).scheduledMessageId },
          data: {
            status: "FAILED",
            error: status.errorMessage ?? "Delivery failed",
          },
        });
      } catch (err: any) {
        console.warn("[webhook] scheduled-message status mirror failed:", err?.message);
      }
    }
    await publishEvent({
      event: "message:status",
      tenantId,
      data: {
        messageId: message.id,
        conversationId: message.conversationId,
        status: mappedStatus,
        error: mappedStatus === "FAILED" ? status.errorMessage ?? null : null,
        sendError: mappedStatus === "FAILED" ? status.error ?? null : null,
        scheduledMessageId: (message as any).scheduledMessageId ?? null,
      },
    });
  }
}

// ─── Email Webhook (POST) ──────────────────────────────────────
router.post("/email", async (req: Request, res: Response) => {
  res.sendStatus(200);

  try {
    const body = req.body;
    console.log(`[WEBHOOK] Email incoming from: ${body?.from}`);

    // Use the email adapter directly
    const { emailInboundAdapter } = await import("@chatcenter/shared");

    // MANDATORY signature verification (fail-closed). The inbound-email provider
    // signs the raw body with EMAIL_WEBHOOK_SECRET (HMAC-SHA256). Without this,
    // the tenant is resolved from the attacker-controlled recipient address and
    // anyone could inject a forged customer email into any tenant.
    const emailVerdict = verifyWebhookSignature({
      secret: process.env.EMAIL_WEBHOOK_SECRET,
      rawBody: (req as any).rawBody,
      signature: req.headers[emailInboundAdapter.getSignatureHeader()] as string | undefined,
      verify: (s, b, sig) => emailInboundAdapter.verifySignature(s, b, sig),
    });
    if (!emailVerdict.ok) {
      console.error(`[WEBHOOK] Rejected email webhook: ${emailVerdict.reason}`);
      return;
    }

    if (!emailInboundAdapter.canHandle(body)) {
      console.warn("Email webhook: invalid payload");
      return;
    }

    // Resolve channel account by recipient email
    const recipientEmail = emailInboundAdapter.resolveChannelAccountExternalId(body);
    if (!recipientEmail) {
      console.warn("Email webhook: no recipient found");
      return;
    }

    const channelAccount = await prisma.channelAccount.findFirst({
      where: { externalId: recipientEmail, channel: "EMAIL", isActive: true },
    });

    if (!channelAccount) {
      console.warn(`No email channel account found for: ${recipientEmail}`);
      return;
    }

    const tenantId = channelAccount.tenantId;
    const channelAccountId = channelAccount.id;

    // Extract and enqueue messages
    const messages = emailInboundAdapter.extractMessages(body);
    for (const msg of messages) {
      await incomingMessageQueue.add(
        "process",
        {
          tenantId,
          channel: "EMAIL",
          channelAccountId,
          normalizedMessage: {
            externalMessageId: msg.externalMessageId,
            senderId: msg.senderId,
            senderDisplayName: msg.senderDisplayName,
            timestamp: msg.timestamp.toISOString(),
            contentType: msg.content.type,
            body: msg.content.text || "",
            messageType: "email",
          },
        },
        { attempts: 3, backoff: { type: "exponential", delay: 1000 } }
      );
    }
  } catch (err) {
    console.error("Email webhook error:", err);
  }
});

// ─── Gmail Webhook (POST) - Google Pub/Sub push ────────────────

router.post("/gmail", async (req: Request, res: Response) => {
  res.sendStatus(200);

  try {
    const body = req.body;
    console.log(`[WEBHOOK] Gmail push notification received`);

    // Verify the Google Pub/Sub push token. Configure the push subscription URL
    // with ?token=<GMAIL_PUBSUB_TOKEN>; Google echoes it on every push. Missing
    // or mismatched token is dropped (fail-closed in production).
    const gmailVerdict = verifySharedSecretToken({
      expected: process.env.GMAIL_PUBSUB_TOKEN,
      provided: (req.query.token as string | undefined) ?? undefined,
      isProduction: IS_PRODUCTION,
      label: "Gmail Pub/Sub",
    });
    if (!gmailVerdict.ok) {
      console.error(`[WEBHOOK] Rejected Gmail webhook: ${gmailVerdict.reason}`);
      return;
    }

    if (!gmailInboundAdapter.canHandle(body)) {
      console.warn("Gmail webhook: invalid payload");
      return;
    }

    const emailAddress = gmailInboundAdapter.resolveChannelAccountExternalId(body);
    if (!emailAddress) {
      console.warn("Gmail webhook: no email address found");
      return;
    }

    const channelAccount = await prisma.channelAccount.findFirst({
      where: { externalId: emailAddress, channel: "GMAIL", isActive: true },
    });

    if (!channelAccount) {
      console.warn(`No Gmail channel account found for: ${emailAddress}`);
      return;
    }

    const tenantId = channelAccount.tenantId;
    const channelAccountId = channelAccount.id;

    // Decrypt credentials for Gmail API calls
    const rawCreds = channelAccount.credentials;
    const credentials = typeof rawCreds === "string" ? decryptCredentials(rawCreds) : (rawCreds as any);

    // Extract historyId from Pub/Sub notification
    let pubsubHistoryId: string;
    try {
      const pubsubData = JSON.parse(
        Buffer.from(body.message.data, "base64").toString("utf8")
      );
      pubsubHistoryId = pubsubData.historyId?.toString() || "";
    } catch {
      console.warn("Gmail webhook: failed to parse Pub/Sub data");
      return;
    }

    // Get lastHistoryId from platformMeta
    const platformMeta = (channelAccount.platformMeta as any) || {};
    const lastHistoryId = platformMeta.lastHistoryId?.toString();

    if (!lastHistoryId) {
      // No lastHistoryId stored yet - store current one and skip
      console.log(`[WEBHOOK] Gmail: no lastHistoryId, storing ${pubsubHistoryId}`);
      await prisma.channelAccount.update({
        where: { id: channelAccountId },
        data: { platformMeta: { ...platformMeta, lastHistoryId: pubsubHistoryId } },
      });
      return;
    }

    // Fetch actual emails from Gmail API
    const { messages, newHistoryId } = await gmailFetchNewMessages(
      credentials,
      lastHistoryId,
      emailAddress!
    );

    console.log(`[WEBHOOK] Gmail: fetched ${messages.length} new message(s) for ${emailAddress}`);

    // Enqueue each real message
    for (const msg of messages) {
      await incomingMessageQueue.add(
        "process",
        {
          tenantId,
          channel: "GMAIL",
          channelAccountId,
          normalizedMessage: {
            externalMessageId: msg.messageId,
            senderId: msg.senderId,
            senderDisplayName: msg.senderDisplayName,
            timestamp: new Date().toISOString(),
            contentType: "text",
            body: msg.body,
            subject: msg.subject,
            messageType: "email",
            // Threading headers, carried through to Message.metadata.email.
            // This is the ONLY moment they exist: by the time an agent types a
            // reply, the customer's Message-ID is gone unless we wrote it down
            // here. Without it every reply starts a new email thread.
            metadata: { email: msg.email },
          },
        },
        { attempts: 3, backoff: { type: "exponential", delay: 1000 } }
      );
    }

    // Update lastHistoryId so we don't re-fetch the same messages
    await prisma.channelAccount.update({
      where: { id: channelAccountId },
      data: { platformMeta: { ...platformMeta, lastHistoryId: newHistoryId } },
    });
  } catch (err) {
    console.error("Gmail webhook error:", err);
    // Signature already verified upstream, so this is a REAL delivery we
    // failed to process. No raw payload travels - only what it was and why.
    reportOperationalFailure({
      errorCode: ERROR_CODES.webhook_processing_failed,
      domain: "webhook", service: "webhook", provider: "gmail",
      cause: err,
      context: { stage: "process" },
    });
  }
});

// ─── Outlook Webhook (POST) - Microsoft Graph subscriptions ────

router.post("/outlook", async (req: Request, res: Response) => {
  // Microsoft Graph subscription validation: respond to validationToken query
  const validationToken = req.query.validationToken as string;
  if (validationToken) {
    console.log("[WEBHOOK] Outlook subscription validation");
    res.status(200).contentType("text/plain").send(validationToken);
    return;
  }

  res.sendStatus(202);

  try {
    const body = req.body;
    console.log(`[WEBHOOK] Outlook notification received, count=${body?.value?.length || 0}`);

    if (!outlookInboundAdapter.canHandle(body)) {
      console.warn("Outlook webhook: invalid payload");
      return;
    }

    // Each notification is checked against the clientState stored on the
    // account its subscriptionId names (auth writes it at subscription time).
    // One env value could never match a per-subscription random secret, so
    // every notification was rejected (2026-10-09). No stored value, no
    // account or a mismatch drops the whole delivery, in every environment.
    const notifications: any[] = body.value;
    const accounts = await prisma.channelAccount.findMany({
      where: { channel: "OUTLOOK", isActive: true },
    });
    const accountFor = (subscriptionId: unknown) =>
      typeof subscriptionId === "string" && subscriptionId
        ? accounts.find((a) => (a.platformMeta as any)?.subscriptionId === subscriptionId)
        : undefined;
    const verified: Array<{ notification: any; account: (typeof accounts)[number] }> = [];
    for (const n of notifications) {
      const account = accountFor(n?.subscriptionId);
      const stored = (account?.platformMeta as any)?.clientState;
      if (!account) {
        console.warn(`No Outlook channel account found for subscription: ${n?.subscriptionId}`);
        return;
      }
      if (typeof stored !== "string" || !timingSafeEqualStr(stored, n?.clientState)) {
        console.error(`[WEBHOOK] Rejected Outlook webhook: Outlook clientState ${typeof stored === "string" && stored ? "token mismatch" : "not stored"}`);
        return;
      }
      verified.push({ notification: n, account });
    }

    // Per notification, so a batch from two mailboxes never lands on one.
    // Each names a message; the message itself is read from Graph (2026-10-14):
    // the route used to queue the Graph path as the sender and a placeholder
    // as the text. Drafts, the account's own mail and mail no person wrote
    // (bounces, reports, auto-replies, bulk) are dropped here, logged.
    for (const { notification, account } of verified) {
      if (notification?.changeType !== "created") continue;
      const graphId = String(notification?.resourceData?.id ?? "");
      if (!graphId) continue;
      const rawCreds = account.credentials;
      let credentials: any = {};
      try {
        credentials = typeof rawCreds === "string" ? decryptCredentials(rawCreds) : (rawCreds ?? {});
      } catch (err: any) {
        console.error(`[WEBHOOK] Outlook ${account.id}: credentials unreadable: ${err?.message}`);
        continue;
      }
      const got = await fetchOutlookMessage(credentials, graphId, String(account.externalId ?? ""));
      if (!got.ok) {
        console.log(`[WEBHOOK] Outlook ${account.id}: message ${graphId} not taken: ${got.reason}`);
        continue;
      }
      const msg = got.message;
      await incomingMessageQueue.add(
        "process",
        {
          tenantId: account.tenantId,
          channel: "OUTLOOK",
          channelAccountId: account.id,
          normalizedMessage: {
            externalMessageId: msg.messageId,
            senderId: msg.senderId,
            senderDisplayName: msg.senderDisplayName,
            timestamp: new Date().toISOString(),
            contentType: "text",
            body: msg.body,
            subject: msg.subject,
            messageType: "email",
            // The ids a reply needs (Message.metadata.email), as for Gmail.
            metadata: { email: msg.email },
          },
        },
        { attempts: 3, backoff: { type: "exponential", delay: 1000 } }
      );
    }
  } catch (err) {
    console.error("Outlook webhook error:", err);
  }
});

// ─── Slack Webhook (POST) - Events API ─────────────────────────

router.post("/slack", async (req: Request, res: Response) => {
  const body = req.body;

  // Slack URL verification challenge
  if (body?.type === "url_verification") {
    console.log("[WEBHOOK] Slack URL verification");
    res.status(200).json({ challenge: body.challenge });
    return;
  }

  // MANDATORY Slack signature verification (fail-closed). Slack signs
  // `v0:timestamp:rawBody` with SLACK_SIGNING_SECRET (HMAC-SHA256) and sends
  // it in x-slack-signature. The old code only verified when the secret was
  // set AND all headers were present, so an unset secret OR an omitted
  // signature header bypassed verification entirely - identical to the C-2
  // Meta bypass. Now: unset secret rejects in production; a missing timestamp,
  // signature, or raw body rejects; a stale timestamp or HMAC mismatch rejects.
  // Every drop returns BEFORE the message is enqueued.
  const slackSigningSecret = process.env.SLACK_SIGNING_SECRET;
  const timestamp = req.headers["x-slack-request-timestamp"] as string | undefined;
  const slackSignature = req.headers["x-slack-signature"] as string | undefined;
  const rawBody = (req as any).rawBody as Buffer | undefined;

  if (!slackSigningSecret) {
    if (IS_PRODUCTION) {
      console.error("[WEBHOOK] Rejected Slack webhook: SLACK_SIGNING_SECRET not configured");
      res.sendStatus(403);
      return;
    }
    console.warn("[WEBHOOK] SLACK_SIGNING_SECRET not set; allowing Slack webhook in non-production only");
  } else {
    if (!timestamp || !slackSignature || !rawBody) {
      console.error("[WEBHOOK] Rejected Slack webhook: missing signature material");
      res.sendStatus(403);
      return;
    }
    const ts = parseInt(timestamp, 10);
    const fiveMinutesAgo = Math.floor(Date.now() / 1000) - 300;
    if (!Number.isFinite(ts) || ts < fiveMinutesAgo) {
      console.warn("[WEBHOOK] Rejected Slack webhook: stale/invalid timestamp (possible replay)");
      res.sendStatus(403);
      return;
    }
    const sigBasestring = `v0:${timestamp}:${rawBody.toString()}`;
    const mySignature = "v0=" + crypto.createHmac("sha256", slackSigningSecret).update(sigBasestring).digest("hex");
    if (!timingSafeEqualStr(mySignature, slackSignature)) {
      console.error("[WEBHOOK] Rejected Slack webhook: signature mismatch");
      res.sendStatus(403);
      return;
    }
  }

  res.sendStatus(200);

  try {
    console.log(`[WEBHOOK] Slack event: type=${body?.event?.type}, team=${body?.team_id}`);

    if (!slackInboundAdapter.canHandle(body)) {
      return;
    }

    const teamId = slackInboundAdapter.resolveChannelAccountExternalId(body);
    if (!teamId) {
      console.warn("Slack webhook: no team_id found");
      return;
    }

    const channelAccount = await prisma.channelAccount.findFirst({
      where: { externalId: teamId, channel: "SLACK", isActive: true },
    });

    if (!channelAccount) {
      console.warn(`No Slack channel account found for team: ${teamId}`);
      return;
    }

    const tenantId = channelAccount.tenantId;
    const channelAccountId = channelAccount.id;

    // Skip messages from the bot itself
    const botUserId = (channelAccount.platformMeta as any)?.botUserId;
    if (body.event?.user === botUserId) return;

    const messages = slackInboundAdapter.extractMessages(body);
    for (const msg of messages) {
      // For threaded messages, encode the thread info in the sender ID for routing
      const slackChannel = body.event?.channel || "";
      const threadTs = body.event?.thread_ts || "";
      const recipientId = threadTs ? `${slackChannel}:${threadTs}` : slackChannel;

      await incomingMessageQueue.add(
        "process",
        {
          tenantId,
          channel: "SLACK",
          channelAccountId,
          normalizedMessage: {
            externalMessageId: msg.externalMessageId,
            senderId: msg.senderId,
            senderDisplayName: msg.senderDisplayName,
            timestamp: msg.timestamp.toISOString(),
            contentType: msg.content.type,
            body: msg.content.text || "",
            messageType: "text",
            metadata: {
              slackChannel,
              threadTs,
              recipientId,
            },
          },
        },
        { attempts: 3, backoff: { type: "exponential", delay: 1000 } }
      );
    }
  } catch (err) {
    console.error("Slack webhook error:", err);
  }
});

export default router;
