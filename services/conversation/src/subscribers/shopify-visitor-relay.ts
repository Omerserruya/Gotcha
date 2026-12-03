/**
 * Shopify Live Chat - realtime relay to storefront visitors.
 *
 * Reuses the transport the inbox already runs on rather than standing up
 * a second one: the same `message:new` event that lights up an agent's
 * screen is projected into the visitor's single conversation room.
 *
 * Two things make that safe:
 *   1. A visitor socket joins exactly ONE room (`visitor:<conversationId>`)
 *      and never a tenant-wide room - see lib/socket.ts.
 *   2. Everything leaving here goes through the shared visitor projection,
 *      the same function the polling endpoint uses, so the streaming and
 *      polling views cannot drift apart on what is safe to expose.
 */

import {
  prisma,
  readShopifyLiveChatConfig,
  projectVisitorMessage,
  visitorQuickReplies,
  type ServiceEvent,
  visitorSenderName,
  visitorAuthor,
} from "@chatcenter/shared";
// Deep import: the pure rule, because this service's tests mock the barrel.
import { visitorMediaUrl } from "@chatcenter/shared/src/lib/media-url";
import { getIO } from "../lib/socket";
// Deep import: the pure rule, because this service's tests mock the barrel.
import { projectWooCommerce } from "@chatcenter/shared/src/lib/woo-commerce-cards";
import { BOT_CLOSE_REASONS } from "@chatcenter/shared/src/lib/bot-idle";

/**
 * Channel config is read once per channel and cached briefly. A relay
 * that hit the database on every message would turn a busy storefront
 * into a query storm for data that changes when a merchant edits their
 * branding.
 */
interface ChannelCacheEntry {
  assistantName: string;
  shopDomain: string;
  expiresAt: number;
}
const CHANNEL_TTL_MS = 60_000;
const channelCache = new Map<string, ChannelCacheEntry | null>();

/** Test-only: drop the channel cache. */
export function __resetVisitorRelayCache(): void {
  channelCache.clear();
}

export async function relayToVisitor(event: ServiceEvent): Promise<void> {
  if (event.event !== "message:new") return;
  const message = event.data?.message;
  const conversationId = event.data?.conversationId;
  if (!message?.id || !conversationId) return;
  const isWebchat = event.data?.channel === "WEBCHAT" || message.channel === "WEBCHAT";
  if (!isWebchat && event.data?.channel !== "SHOPIFY_LIVE_CHAT" && message.channel !== "SHOPIFY_LIVE_CHAT") {
    return;
  }

  // No listener, no work. This is the common case for a storefront where
  // nobody currently has the widget open.
  let room;
  try {
    room = getIO().to(`visitor:${conversationId}`);
    const sockets = await getIO().in(`visitor:${conversationId}`).fetchSockets();
    if (sockets.length === 0) return;
  } catch {
    return;
  }

  // The website widget's code snippet (web chat): the same shape its polling
  // endpoint returns, so the widget treats a pushed message and a polled one
  // alike. System events carry no text for a visitor.
  if (isWebchat) {
    if ((message.messageType ?? "text") === "system") return;
    // Product cards (W9): projected exactly as the poll projects them, only
    // when they are this widget's and the store is still the connected one.
    let commerce = null as ReturnType<typeof projectWooCommerce>;
    if ((message.metadata as any)?.commerce) {
      const [conv, store] = await Promise.all([
        prisma.conversation.findFirst({ where: { id: conversationId, tenantId: event.tenantId }, select: { channelAccountId: true } }),
        prisma.tenantIntegration.findFirst({
          where: { tenantId: event.tenantId, status: "CONNECTED" as any, integration: { slug: "woocommerce" } },
          select: { config: true },
        }),
      ]);
      const storeUrl = typeof (store?.config as any)?.storeUrl === "string" ? (store!.config as any).storeUrl as string : null;
      commerce = projectWooCommerce(message.metadata, { storeUrl, channelAccountId: conv?.channelAccountId ?? "" });
    }
    // A reply from the inbox carries its writer's email: their own name, as
    // the poll gives it, so a pushed reply and a polled one say the same.
    const sender = String(message.senderName ?? "");
    const staff = sender.includes("@")
      ? await prisma.user.findFirst({ where: { tenantId: event.tenantId, email: sender }, select: { name: true } })
      : null;
    room.emit("visitor:message", {
      conversationId,
      message: {
        id: message.id,
        direction: message.direction,
        body: message.mediaUrl && String(message.body ?? "").trim() === "[Image]" ? "" : message.body ?? "",
        // A person's first name only, never their email (visitorSenderName).
        senderName: visitorSenderName(message.senderName),
        ...visitorAuthor({ direction: message.direction, senderName: message.senderName }, staff?.name),
        createdAt: message.createdAt ?? new Date().toISOString(),
        commerce,
        // An image, both ways (2026-12-02): its type, and a short-lived signed link the visitor can open.
        messageType: message.messageType ?? "text",
        ...(message.mediaUrl ? { mediaUrl: visitorMediaUrl({ id: message.id, mediaUrl: message.mediaUrl }, event.tenantId) ?? undefined } : {}),
        // Options to tap after the bot's narrowing question, as the poll gives them (shared visitorQuickReplies).
        ...visitorQuickReplies(String(message.direction ?? ""), message.metadata),
      },
    });
    return;
  }

  const conversation = await prisma.conversation.findFirst({
    where: { id: conversationId, tenantId: event.tenantId },
    select: { channelAccountId: true },
  });
  if (!conversation?.channelAccountId) return;

  const channel = await loadChannelMeta(event.tenantId, conversation.channelAccountId);
  if (!channel) return;

  const view = projectVisitorMessage(
    {
      id: message.id,
      direction: message.direction,
      body: message.body ?? "",
      messageType: message.messageType ?? "text",
      senderName: message.senderName ?? null,
      metadata: message.metadata,
      mediaUrl: message.mediaUrl ?? null,
      createdAt: message.createdAt ?? new Date().toISOString(),
    },
    {
      assistantName: channel.assistantName,
      shopDomain: channel.shopDomain,
      channelAccountId: conversation.channelAccountId,
      tenantId: event.tenantId,
    },
  );
  if (!view) return;

  room.emit("visitor:message", { conversationId, message: view });
}

async function loadChannelMeta(
  tenantId: string,
  channelAccountId: string,
): Promise<ChannelCacheEntry | null> {
  const cached = channelCache.get(channelAccountId);
  if (cached && cached.expiresAt > Date.now()) return cached;

  const row = await prisma.channelAccount.findFirst({
    where: { id: channelAccountId, tenantId, channel: "SHOPIFY_LIVE_CHAT" as any },
    select: { platformMeta: true },
  });
  if (!row) {
    channelCache.set(channelAccountId, null);
    return null;
  }
  const config = readShopifyLiveChatConfig(row.platformMeta);
  const entry: ChannelCacheEntry = {
    assistantName: config.welcome.assistantName,
    shopDomain: config.shopDomain ?? "",
    expiresAt: Date.now() + CHANNEL_TTL_MS,
  };
  channelCache.set(channelAccountId, entry);
  return entry;
}

/**
 * Conversation-level state the widget reacts to (handed to a human,
 * closed). Carries no content, so there is nothing to project.
 */
export function relayConversationState(event: ServiceEvent): void {
  if (event.event !== "conversation:updated" && event.event !== "conversation:closed") return;
  // The web chat's visitor room too (2026-11-28, Teva: after the bot's hand-over the web chat never heard it and kept
  // its typing dots); the same state, no content.
  if (event.data?.channel !== "SHOPIFY_LIVE_CHAT" && event.data?.channel !== "WEBCHAT") return;
  // The bot's own close (silence, or the visitor ended it) is not the end for the visitor: their next
  // message reopens it, and its close message says so. Only a person's close ends the chat in the widget.
  if (event.event === "conversation:closed" && BOT_CLOSE_REASONS.includes(String(event.data?.closeReason ?? ""))) return;
  const conversationId = event.data?.id ?? event.data?.conversationId;
  if (!conversationId) return;
  try {
    getIO().to(`visitor:${conversationId}`).emit("visitor:conversation", {
      conversationId,
      status: event.data?.status ?? null,
      isHandedOver: event.data?.isHandedOver ?? null,
    });
  } catch {
    /* socket not ready */
  }
}
