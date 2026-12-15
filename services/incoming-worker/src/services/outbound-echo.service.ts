import { Job } from "bullmq";
import { prisma, OutboundEchoJob, publishEvent, decryptCredentials, isInboundExcluded, assignSoleMemberOnHandoff, recordHandover } from "@chatcenter/shared";
import type { MediaFacts } from "../workers/incoming.worker";
import { awaitInboundNear, personWroteBefore, AUTO_ECHO_SOURCE, AUTO_ECHO_WAIT_MS, AUTO_ECHO_WAIT_EXISTING_MS } from "./auto-echo.service";

/**
 * Business-app echo ingestion (WhatsApp Coexistence).
 *
 * When a number runs in Coexistence, the owner can answer a customer straight
 * from the WhatsApp Business app on their phone. Meta mirrors that message to
 * our webhook as `smb_message_echoes`. This handler puts it in the GOTCHA
 * thread so the inbox shows the WHOLE conversation and not the half of it that
 * happened to go through us.
 *
 * Two things make this different from an inbound message, and both matter:
 *
 * 1. **It is OUTBOUND.** The echo's `to` is the customer. Feeding it through
 *    the inbound path would make the business a "customer", answer its own
 *    message with the bot, and run identity-link against our own copy.
 *
 * 2. **A human just spoke.** Someone picked up the phone and typed. That is
 *    exactly the signal a takeover carries, so the conversation leaves the AI
 *    the same way `escalate_to_human` leaves it - except no handoff message is
 *    sent to the customer, because the human has ALREADY replied. Announcing
 *    "connecting you with a representative" after the representative already
 *    answered is worse than saying nothing.
 */
/** The Meta app ids that are GOTCHA itself: an echo sent by one of them is our own send. */
export function ourMetaAppIds(env: NodeJS.ProcessEnv = process.env): Set<string> {
  return new Set([env.META_APP_ID, env.INSTAGRAM_APP_ID, env.FACEBOOK_APP_ID].map((v) => String(v ?? "").trim()).filter(Boolean));
}

/** How far back a send of ours that has not stored its mid yet can explain an Instagram echo. */
export const OWN_SEND_WINDOW_MS = 2 * 60_000;

/**
 * Instagram mirrors EVERY message the business account sends, ours included (2026-12-15). An echo is ours when its
 * app is ours, or when this conversation has an outbound row of ours from the last two minutes with the same text and
 * no mid yet (the send had not returned when the echo was read). The mid itself is checked before this.
 */
export async function isOwnInstagramSend(
  echo: { appId?: string; body: string; timestamp: string },
  conversationId: string | null,
  db: any = prisma,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  if (echo.appId && ourMetaAppIds(env).has(echo.appId)) return true;
  if (!conversationId) return false;
  const at = new Date(echo.timestamp).getTime();
  const row = await db.message.findFirst({
    where: {
      conversationId,
      direction: "OUTBOUND",
      externalMessageId: null,
      body: echo.body,
      createdAt: { gte: new Date((Number.isFinite(at) ? at : Date.now()) - OWN_SEND_WINDOW_MS) },
    },
    select: { id: true },
  });
  return !!row;
}

export async function processOutboundEcho(job: Job<OutboundEchoJob>): Promise<void> {
  const { tenantId, channel, channelAccountId, echo } = job.data;

  const tenant = await prisma.tenant.findUnique({
    where: { id: tenantId },
    select: { status: true },
  });
  if (!tenant || tenant.status !== "ACTIVE") {
    console.log(`[incoming-worker] Skipping echo for non-active tenant ${tenantId} (status: ${tenant?.status})`);
    return;
  }

  // The same exclusion the inbound path honours, applied to the echo.
  //
  // Without this an excluded number is only half excluded: the customer's
  // messages are dropped, but the owner's own replies from the app still open
  // a conversation for them - which is the private thread appearing in the
  // shared inbox, one side of it, with no incoming context. Worse than not
  // filtering at all.
  if (await isInboundExcluded({ tenantId, channel, customerExternalId: echo.customerExternalId, channelAccountId })) {
    console.log(`[incoming-worker] dropping business-app echo to an excluded number (tenant ${tenantId})`);
    return;
  }

  // Idempotency. Meta redelivers on any non-2xx and BullMQ retries on throw,
  // so without this a flaky minute would post the owner's message three times.
  // The same check absorbs an echo of a message GOTCHA itself sent, whose row
  // already carries this wamid.
  const existing = await prisma.message.findFirst({
    where: { externalMessageId: echo.externalMessageId },
    select: { id: true },
  });
  if (existing) return;

  const channelAccount = channelAccountId
    ? await prisma.channelAccount.findUnique({ where: { id: channelAccountId } })
    : null;

  // Same lookup rule as the inbound path: a CLOSED conversation stays closed.
  // The owner writing to an old customer from their phone opens a new thread
  // rather than resurrecting one with stale routing and escalation state.
  // With two numbers on the channel, the echo belongs to the number it was sent from.
  const { conversationAccountScope } = await import("@chatcenter/shared/src/lib/channel-account-reattach");
  const accountScope = await conversationAccountScope(prisma as any, { tenantId, channel, channelAccountId });
  let conversation = await prisma.conversation.findFirst({
    where: {
      tenantId,
      channel,
      customerExternalId: echo.customerExternalId,
      ...accountScope,
      status: { not: "CLOSED" },
    },
    orderBy: { createdAt: "desc" },
  });

  // Instagram: our own send, mirrored back. Never a person, never a takeover.
  if (channel === "INSTAGRAM" && (await isOwnInstagramSend(echo, conversation?.id ?? null))) return;

  // An automatic message from the app (its away or greeting message), not the
  // owner typing: it lands within seconds of the customer's inbound, before any
  // person on the business side wrote (auto-echo.service, prod Alea 2026-11-23).
  // Meta can deliver the echo BEFORE the inbound, so an echo nobody has written
  // around yet waits (bounded) for it. An automatic echo is kept in the thread
  // and takes nothing over: the AI answers the customer as usual.
  const echoAt = new Date(echo.timestamp);
  let autoReason: "near_inbound" | null = null;
  if (!conversation || !(await personWroteBefore(conversation, echoAt))) {
    const inbound = await awaitInboundNear(
      { tenantId, channel, customerExternalId: echo.customerExternalId, accountScope },
      echoAt,
      { maxWaitMs: conversation ? AUTO_ECHO_WAIT_EXISTING_MS : AUTO_ECHO_WAIT_MS },
    );
    if (inbound) {
      // The inbound's own conversation: it may have been opened while the echo waited.
      const own = inbound.conversationId && inbound.conversationId !== conversation?.id
        ? await prisma.conversation.findFirst({ where: { id: inbound.conversationId, tenantId } })
        : conversation;
      if (own && own.status !== "CLOSED") conversation = own;
      if (conversation && !(await personWroteBefore(conversation, echoAt))) autoReason = "near_inbound";
    }
  }
  const automatic = autoReason !== null;
  // A redelivery may have landed while this one waited.
  if (await prisma.message.findFirst({ where: { externalMessageId: echo.externalMessageId }, select: { id: true } })) return;

  // The business can also START a conversation from the app, with someone we
  // have never heard from. That thread is human-owned from its first message:
  // there was no inbound to route, and the AI has no business picking it up
  // mid-way when the customer answers.
  let createdConversation = false;
  if (!conversation) {
    const { resolveContactByChannelId } = await import("@chatcenter/shared");
    const savedContact = await resolveContactByChannelId(tenantId, channel, echo.customerExternalId);
    conversation = await prisma.conversation.create({
      data: {
        tenantId,
        channel,
        channelAccountId: channelAccountId || undefined,
        customerExternalId: echo.customerExternalId,
        customerName: savedContact?.displayName || null,
        customerAvatarUrl: savedContact?.avatarUrl || undefined,
        status: "OPEN",
        isHandedOver: true,
        handledBy: "human",
      },
    });
    createdConversation = true;
  }

  // WhatsApp hands us a media ID, not a URL - the same resolution the inbound
  // path does, so an image the owner sent from their phone is viewable in the
  // inbox instead of showing as a bare "[Image]".
  let resolvedMediaUrl: string | undefined;
  let resolvedFileName: string | undefined;
  let mediaError: string | undefined;
  // metadata.media, as on the inbound path (2026-10-09).
  let media: MediaFacts | undefined;
  // WhatsApp hands a media id; an Instagram echo's attachment stays as its text line for now.
  if (echo.mediaUrl && channelAccount && channel === "WHATSAPP") {
    let worker: typeof import("../workers/incoming.worker") | undefined;
    try {
      worker = await import("../workers/incoming.worker");
      const creds = channelAccount.credentials;
      const decrypted = typeof creds === "string" ? decryptCredentials(creds) : (creds as any);
      if (decrypted?.accessToken) {
        const resolved = await worker.resolveWhatsAppMedia(echo.mediaUrl, decrypted.accessToken, echo.messageType, {
          fileName: echo.fileName,
          mimeType: echo.mimeType,
        });
        if (resolved) {
          resolvedMediaUrl = resolved.localUrl;
          resolvedFileName = resolved.displayName;
          media = resolved.media;
        } else {
          mediaError = "download_failed";
        }
      } else {
        mediaError = "no_channel_token";
      }
    } catch (err: any) {
      mediaError = "download_failed";
      console.warn("[incoming-worker] echo media resolution failed:", err?.message);
    }
    media ??= worker?.mediaFacts({ declaredMime: echo.mimeType, senderFileName: echo.fileName });
  }

  // DELIVERED, not SENT: the app already put this on the wire. We will never
  // get a `statuses` webhook for it, so leaving it PENDING/SENT would strand
  // the row in a state nothing can advance.
  const message = await prisma.message.create({
    data: {
      tenantId,
      conversationId: conversation.id,
      channel,
      externalMessageId: echo.externalMessageId,
      direction: "OUTBOUND",
      body: echo.body,
      messageType: echo.messageType,
      senderName: channelAccount?.displayName || (channel === "INSTAGRAM" ? "Instagram app" : "WhatsApp Business App"),
      status: "DELIVERED",
      createdAt: new Date(echo.timestamp),
      mediaUrl: resolvedMediaUrl,
      fileName: resolvedFileName,
      metadata: {
        // "whatsapp_business_app" is read everywhere as "a person on the business side wrote from their app" (the
        // engine's bot lines, the inbox's person replies): Instagram keeps that value and says its app beside it.
        source: automatic ? AUTO_ECHO_SOURCE : "whatsapp_business_app",
        ...(channel === "INSTAGRAM" ? { app: "instagram" } : {}),
        echo: true,
        ...(automatic ? { autoReason } : {}),
        ...(echo.businessExternalId ? { businessExternalId: echo.businessExternalId } : {}),
        ...(mediaError ? { mediaError } : {}),
        ...(media ? { media } : {}),
        // A reaction or a delete whose message is not stored (message-event.service): what it named, for the inbox.
        ...((echo as any).messageEvent ? { messageEvent: (echo as any).messageEvent } : {}),
      },
    },
  });

  // The takeover. `isHandedOver` is the one latch every AI entry point reads
  // (ai-bot.service returns early on it, the incoming worker skips bot
  // processing on it), so setting it here is what actually stops the AI - not
  // a flag the bot is free to ignore.
  const aiWasDriving = !conversation.isHandedOver && !conversation.assignedAgentId;

  await prisma.conversation.update({ where: { id: conversation.id }, data: { lastMessageAt: new Date() } });
  if (automatic) {
    await publishEvent({ event: "message:new", tenantId, data: { message, conversationId: conversation.id, channel } });
    console.log(`[incoming-worker] business-app echo conv=${conversation.id} msg=${message.id} automatic (${autoReason}): no takeover`);
    return;
  }
  // Through recordHandover (reason human_replied), so handled_by and the
  // history row agree (Omer, 2026-11-24: any business-side person writing
  // moves the conversation to a person). Also when someone was assigned but
  // handled_by still said ai_agent: the column must say who drives it.
  if (conversation.handledBy !== "human" || !conversation.isHandedOver) {
    await recordHandover({
      tenantId,
      conversationId: conversation.id,
      to: "human",
      reason: "human_replied",
      data: aiWasDriving
        ? {
            isHandedOver: true,
            // OPEN, not WAITING. WAITING means "queued for a human to pick
            // up"; here the human already answered, and marking it WAITING
            // would put an already-handled chat back in the needs-attention
            // queue.
            status: "OPEN" as const,
            // A parked flow cursor is a live claim on the customer's NEXT
            // message. Left set, the flow resumes and talks over the person
            // who just took the conversation.
            chatbotFlowId: null,
            chatbotNodeId: null,
          }
        : { isHandedOver: true },
    });
  }

  // The owner took it from the phone: in a workspace of one, it is theirs
  // (sole-member.ts). A conversation the echo created is a takeover too.
  const soleMember = aiWasDriving || createdConversation ? await assignSoleMemberOnHandoff(tenantId, conversation.id) : null;

  // Explain the takeover on the inbox timeline. Without the divider the thread
  // shows an outbound message from nobody and an AI that silently stopped.
  // WhatsApp only: its label names the WhatsApp Business app. An Instagram answer is handled like a reply from our
  // inbox, which adds no divider: the person's message and the hand-over are the record (2026-12-15).
  if (aiWasDriving && !createdConversation && channel === "WHATSAPP") {
    await prisma.message.create({
      data: {
        tenantId,
        conversationId: conversation.id,
        channel,
        direction: "INBOUND",
        body: "",
        messageType: "system",
        senderName: "System",
        status: "DELIVERED",
        metadata: { systemEvent: "whatsapp_app_takeover" },
      },
    });
  }

  await publishEvent({
    event: "message:new",
    tenantId,
    data: { message, conversationId: conversation.id, channel },
  });
  await publishEvent({
    event: "conversation:updated",
    tenantId,
    data: {
      ...conversation,
      channel,
      ...(aiWasDriving ? { isHandedOver: true, handledBy: "human", status: "OPEN" } : {}),
      ...(soleMember ? { assignedAgentId: soleMember } : {}),
    },
  });

  console.log(
    `[incoming-worker] business-app echo conv=${conversation.id} msg=${message.id} ` +
      `takeover=${aiWasDriving} newConversation=${createdConversation}`,
  );
}
