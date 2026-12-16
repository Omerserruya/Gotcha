import { productCardsPayload } from "./product-cards-template";
import crypto from "crypto";
import axios from "axios";
import type {
  InboundAdapter,
  OutboundAdapter,
  NormalizedInboundMessage,
  NormalizedStatusUpdate,
  NormalizedCommentEvent,
  NormalizedOutboundEcho,
  ChannelCredentials,
  IgContextRef,
} from "./types";
import { metaGraphBaseUrl } from "../lib/meta-graph-version";
import { metaMessagingType, type OutboundSendOptions } from "./types";
import { metaMessageContents, attachmentMessageId } from "./meta-attachments";

const FB_API_URL = metaGraphBaseUrl(process.env.FACEBOOK_API_URL);
// Unversioned: graph.instagram.com (Instagram Login) rejects version-prefixed paths.
const IG_API_URL = process.env.INSTAGRAM_API_URL || "https://graph.instagram.com";

// Instagram-Login accounts hold an IG-user token that only works against
// graph.instagram.com; legacy Facebook-Login accounts use a Page token against
// graph.facebook.com. The `igLogin` flag on stored credentials selects the host.
function igBase(credentials: ChannelCredentials): string {
  return credentials.igLogin ? IG_API_URL : FB_API_URL;
}

// ─── Inbound Adapter ─────────────────────────────────────────

export const instagramInboundAdapter: InboundAdapter = {
  channel: "INSTAGRAM",

  canHandle(body: any): boolean {
    return body?.object === "instagram";
  },

  extractMessages(body: any): NormalizedInboundMessage[] {
    const messages: NormalizedInboundMessage[] = [];
    for (const entry of body.entry || []) {
      // Instagram delivers DMs in two shapes depending on the product:
      //   - Facebook-Login IG Messaging:  entry[].messaging[]
      //   - Instagram-Login (graph.instagram.com): entry[].changes[] with
      //     field === "messages" and the event under change.value
      // The event body (sender/recipient/message/postback) is identical; only
      // the envelope and timestamp units (changes = seconds) differ.
      const events = [
        ...(entry.messaging || []),
        ...((entry.changes || [])
          .filter((c: any) => c.field === "messages" && c.value)
          .map((c: any) => c.value)),
      ];
      for (const event of events) {
        // An echo is the business's own message (extractOutboundEchoes), never the customer's.
        if (event.message?.is_echo) continue;

        const senderId = event.sender?.id;
        if (!senderId) continue;

        // messaging[] timestamps are epoch-ms numbers; changes[] value.timestamp
        // is an epoch-seconds string. Normalize both to a Date.
        const ts = typeof event.timestamp === "string"
          ? new Date(Number(event.timestamp) * 1000)
          : new Date(event.timestamp);

        if (event.message) {
          // One row per attachment (B0.2, 2026-12-14): see meta-attachments.ts.
          const contents = metaMessageContents(event.message, extractInstagramContent, instagramAttachmentContent);
          contents.forEach((content, i) => messages.push({
            externalMessageId: attachmentMessageId(event.message.mid, i),
            channel: "INSTAGRAM",
            senderId,
            timestamp: ts,
            content,
            // Meta's other channels put the quoted message on `reply_to.mid`.
            replyToExternalId: event.message.reply_to?.mid ? String(event.message.reply_to.mid) : undefined,
          }));
        } else if (event.postback) {
          messages.push({
            externalMessageId: `ig_postback_${event.timestamp}_${senderId}`,
            channel: "INSTAGRAM",
            senderId,
            timestamp: ts,
            content: {
              type: "interactive",
              interactiveReply: {
                type: "postback",
                payload: event.postback.payload || "",
                title: event.postback.title || "",
              },
            },
          });
        }
      }
    }
    return messages;
  },

  extractStatusUpdates(body: any): NormalizedStatusUpdate[] {
    const updates: NormalizedStatusUpdate[] = [];
    for (const entry of body.entry || []) {
      for (const event of entry.messaging || []) {
        if (event.delivery) {
          for (const mid of event.delivery.mids || []) {
            updates.push({ externalMessageId: mid, status: "delivered" });
          }
        }
      }
    }
    return updates;
  },

  resolveChannelAccountExternalId(body: any): string | null {
    // For DMs (entry.messaging[]): recipient.id is the IG Business Account ID,
    // which matches the externalId we store in DB.
    // For comment events (entry.changes[].field === "comments"): entry.id IS
    // the IG Business Account ID itself - Meta delivers comments keyed by the
    // IG account, not the linked FB Page. Fall back to entry.id when no
    // messaging[] is present.
    for (const entry of body.entry || []) {
      // On an echo the business is the SENDER (its message to the customer, 2026-12-15).
      for (const event of entry.messaging || []) {
        const id = event.message?.is_echo ? event.sender?.id : event.recipient?.id;
        if (id) return String(id);
      }
      // Instagram-Login DMs arrive as changes[] with field "messages"; the
      // business account is value.recipient.id (value.sender.id on an echo).
      for (const ch of entry.changes || []) {
        if (ch.field !== "messages" || !ch.value) continue;
        const id = ch.value.message?.is_echo ? ch.value.sender?.id : ch.value.recipient?.id;
        if (id) return String(id);
      }
      const hasComments = (entry.changes || []).some(
        (c: any) => c.field === "comments",
      );
      if (hasComments && entry.id) return String(entry.id);
    }
    return null;
  },

  /**
   * The business's own messages, mirrored back by Meta (is_echo, 2026-12-15, Omer): an answer from the Instagram app
   * on the owner's phone takes the conversation over like a reply from our inbox (outbound-echo.service). Our own API
   * sends are echoed too; the worker tells them apart (mid, app id, and the send it is waiting for).
   */
  extractOutboundEchoes(body: any): NormalizedOutboundEcho[] {
    const out: NormalizedOutboundEcho[] = [];
    for (const entry of body.entry || []) {
      const events = [
        ...(entry.messaging || []),
        ...((entry.changes || []).filter((c: any) => c.field === "messages" && c.value).map((c: any) => c.value)),
      ];
      for (const event of events) {
        const m = event.message;
        if (!m?.is_echo || !m.mid || !event.recipient?.id) continue;
        const ts = typeof event.timestamp === "string" ? new Date(Number(event.timestamp) * 1000) : new Date(event.timestamp);
        const contents = metaMessageContents(m, extractInstagramContent, instagramAttachmentContent);
        contents.forEach((content, i) => out.push({
          externalMessageId: attachmentMessageId(m.mid, i),
          channel: "INSTAGRAM",
          customerExternalId: String(event.recipient.id),
          businessExternalId: event.sender?.id ? String(event.sender.id) : undefined,
          timestamp: ts,
          content,
          ...(m.app_id ? { appId: String(m.app_id) } : {}),
        }));
      }
    }
    return out;
  },

  extractCommentEvents(body: any): NormalizedCommentEvent[] {
    // IG comment payload shape (live example from Meta):
    //   entry[].changes[] = [{ field: "comments", value: { id, text, from: {id, username}, media: {id, ...}, parent_id? } }]
    const out: NormalizedCommentEvent[] = [];
    for (const entry of body.entry || []) {
      const ts = typeof entry.time === "number" ? entry.time * 1000 : Date.now();
      for (const change of entry.changes || []) {
        if (change.field !== "comments") continue;
        const v = change.value || {};
        if (!v.id) continue;
        // Echo guard: skip comments authored BY the IG business account itself
        // (e.g. our own private reply landing as a public comment notification).
        if (v.from?.id && entry.id && String(v.from.id) === String(entry.id)) continue;
        out.push({
          channel: "INSTAGRAM",
          commentId: String(v.id),
          postId: String(v.media?.id || ""),
          postPermalink: v.media?.permalink || undefined,
          text: String(v.text || ""),
          fromUserId: String(v.from?.id || ""),
          fromUsername: v.from?.username || undefined,
          timestamp: new Date(ts),
          parentCommentId: v.parent_id ? String(v.parent_id) : undefined,
        });
      }
    }
    return out;
  },

  verifySignature(appSecret: string, rawBody: Buffer, signature: string): boolean {
    const expectedSig = crypto.createHmac("sha256", appSecret).update(rawBody).digest("hex");
    try {
      return crypto.timingSafeEqual(Buffer.from(`sha256=${expectedSig}`), Buffer.from(signature));
    } catch {
      return false;
    }
  },

  getSignatureHeader(): string {
    return "x-hub-signature-256";
  },
};

function extractInstagramContent(message: any): NormalizedInboundMessage["content"] {
  // Quick reply
  if (message.quick_reply) {
    return {
      type: "interactive",
      text: message.text || "",
      interactiveReply: {
        type: "quick_reply",
        payload: message.quick_reply.payload || "",
        title: message.text || "",
      },
    };
  }

  // Text message. A reply to the brand's story carries the story (B1.1, 2026-12-14): `reply_to.story {id, url}`.
  if (message.text) {
    const story = message.reply_to?.story;
    const igContext = story && (story.url || story.id) ? igRef("story_reply", { mediaId: story.id, url: story.url }) : undefined;
    return { type: "text", text: message.text, ...(igContext ? { igContext } : {}) };
  }

  // Attachments: the first one here; metaMessageContents reads every one through instagramAttachmentContent.
  if (message.attachments?.length) return instagramAttachmentContent(message.attachments[0]);

  return { type: "text", text: "[Unknown message]" };
}

/** A caption or title as text the model reads inside a placeholder: one line, no brackets or quotes, at most 300. */
function cleanCaption(raw: unknown): string {
  return String(raw ?? "").replace(/\s+/g, " ").replace(/[\[\]"]/g, "").trim().slice(0, 300);
}

/** The igContext of a DM, with only the fields the payload gave (https links only). */
function igRef(kind: IgContextRef["kind"], f: { mediaId?: unknown; url?: unknown; caption?: string }): IgContextRef {
  const url = typeof f.url === "string" && /^https:\/\//i.test(f.url) ? f.url : undefined;
  const mediaId = f.mediaId != null && String(f.mediaId).trim() ? String(f.mediaId).trim().slice(0, 64) : undefined;
  return { kind, ...(mediaId ? { mediaId } : {}), ...(url ? { url } : {}), ...(f.caption ? { caption: f.caption } : {}) };
}

/** One Instagram attachment as message content. */
function instagramAttachmentContent(attachment: any): NormalizedInboundMessage["content"] {
  {
    switch (attachment?.type) {
      case "image":
        return { type: "image", mediaUrl: attachment.payload?.url, caption: "[Image]" };
      case "video":
        return { type: "video", mediaUrl: attachment.payload?.url, caption: "[Video]" };
      case "audio":
        // Instagram audio attachments are voice clips in practice - there is
        // no "attach an mp3" affordance in the DM composer.
        return { type: "audio", mediaUrl: attachment.payload?.url, text: "[Voice message]", voice: true };
      case "file":
        return {
          type: "document",
          mediaUrl: attachment.payload?.url,
          caption: attachment.name || "[Document]",
          fileName: attachment.name,
        };
      // A post the customer shared: its link and caption when Meta gives them (B1.1). The caption goes inside the
      // placeholder, like a reel's, so it is read as the post's words, never as the customer's.
      // "ig_post" is how Meta sends a shared post now (2026-12-15, dev: {ig_post_media_id, url}, no caption): before
      // this case it became "[ig_post attachment]" with no picture, and nothing matched it.
      case "share":
      case "ig_post": {
        const caption = cleanCaption(attachment.payload?.title);
        return {
          type: "text",
          text: caption ? `[Shared post: "${caption}"]` : "[Shared post]",
          igContext: igRef("post_share", { mediaId: attachment.payload?.ig_post_media_id ?? attachment.payload?.id ?? attachment.payload?.media_id, url: attachment.payload?.url, caption }),
        };
      }
      // A reel the customer shared (2026-11-29, prod One Of A Kind: "[ig_reel attachment]", asked about twice): its own
      // caption, when it has one, inside the placeholder, so it is read as the reel's words, never as the customer's.
      case "ig_reel":
      case "reel": {
        const caption = cleanCaption(attachment.payload?.title);
        return {
          type: "text",
          text: caption ? `[Shared reel: "${caption}"]` : "[Shared reel]",
          igContext: igRef("reel_share", { mediaId: attachment.payload?.reel_video_id, url: attachment.payload?.url, caption }),
        };
      }
      case "story_mention":
        return {
          type: "text",
          text: "[Story mention]",
          storyMention: { url: attachment.payload?.url ?? null },
          igContext: igRef("story_mention", { url: attachment.payload?.url }),
        };
      default:
        return { type: "text", text: `[${attachment?.type} attachment]` };
    }
  }
}

// ─── Outbound Adapter ────────────────────────────────────────

export const instagramOutboundAdapter: OutboundAdapter = {
  channel: "INSTAGRAM",

  async sendTypingIndicator(credentials, _accountExternalId, recipientId): Promise<boolean> {
    try {
      await axios.post(
        `${igBase(credentials)}/me/messages`,
        { recipient: { id: recipientId }, sender_action: "typing_on" },
        { headers: { Authorization: `Bearer ${credentials.accessToken}`, "Content-Type": "application/json" }, timeout: 3000 },
      );
      return true;
    } catch (err: any) {
      console.warn("[instagram] typing indicator failed:", err?.response?.data?.error?.code ?? err?.message);
      return false;
    }
  },

  async sendTextMessage(
    credentials: ChannelCredentials,
    _accountExternalId: string,
    recipientId: string,
    text: string,
    _replyToExternalId?: string,
    _emailThread?: unknown,
    send?: OutboundSendOptions,
  ): Promise<string | null> {
    try {
      const response = await axios.post(
        `${igBase(credentials)}/me/messages`,
        {
          recipient: { id: recipientId },
          message: { text },
          ...metaMessagingType(send, null),
        },
        { headers: { Authorization: `Bearer ${credentials.accessToken}`, "Content-Type": "application/json" } }
      );
      return response.data?.message_id || null;
    } catch (err: any) {
      console.error("Instagram send error:", err.response?.data || err.message);
      return null;
    }
  },

  async sendInteractiveMessage(
    credentials: ChannelCredentials,
    _accountExternalId: string,
    recipientId: string,
    bodyText: string,
    buttons: Array<{ id: string; title: string }>
  ): Promise<string | null> {
    try {
      // Instagram supports quick_replies similar to Messenger
      const response = await axios.post(
        `${igBase(credentials)}/me/messages`,
        {
          recipient: { id: recipientId },
          message: {
            text: bodyText,
            quick_replies: buttons.slice(0, 13).map((b) => ({
              content_type: "text",
              title: b.title,
              payload: b.id,
            })),
          },
        },
        { headers: { Authorization: `Bearer ${credentials.accessToken}`, "Content-Type": "application/json" } }
      );
      return response.data?.message_id || null;
    } catch (err: any) {
      console.error("Instagram interactive send error:", err.response?.data || err.message);
      return null;
    }
  },

  async sendProductCards(credentials, _accountExternalId, recipientId, cards) {
    const payload = productCardsPayload(cards);
    if (!payload) return null;
    try {
      const response = await axios.post(
        `${igBase(credentials)}/me/messages`,
        { recipient: { id: recipientId }, message: { attachment: { type: "template", payload } } },
        { headers: { Authorization: `Bearer ${credentials.accessToken}`, "Content-Type": "application/json" } },
      );
      return response.data?.message_id || null;
    } catch (err: any) {
      console.error("Instagram product cards send error:", err.response?.data || err.message);
      return null;
    }
  },

  async sendButtonsWithLinks(
    credentials: ChannelCredentials,
    _accountExternalId: string,
    recipientId: string,
    bodyText: string,
    buttons: Array<{ id: string; title: string; type: "reply" | "url"; url?: string }>,
  ): Promise<string | null> {
    // A button template: up to three, a link (web_url) or an answer (postback, its payload the button id).
    const response = await axios.post(
      `${igBase(credentials)}/me/messages`,
      {
        recipient: { id: recipientId },
        message: {
          attachment: {
            type: "template",
            payload: {
              template_type: "button",
              text: bodyText.slice(0, 640),
              buttons: buttons.slice(0, 3).map((b) => (b.type === "url" && b.url
                ? { type: "web_url", url: b.url, title: b.title.slice(0, 20) }
                : { type: "postback", title: b.title.slice(0, 20), payload: b.id })),
            },
          },
        },
      },
      { headers: { Authorization: `Bearer ${credentials.accessToken}`, "Content-Type": "application/json" } }
    );
    return response.data?.message_id || null;
  },

  async sendMediaMessage(
    credentials: ChannelCredentials,
    _accountExternalId: string,
    recipientId: string,
    mediaUrl: string,
    mediaType: "image" | "video" | "document",
    _fileName?: string,
    _caption?: string,
    send?: OutboundSendOptions,
  ): Promise<string | null> {
    try {
      const attachmentType = mediaType === "document" ? "file" : mediaType;
      const response = await axios.post(
        `${igBase(credentials)}/me/messages`,
        {
          recipient: { id: recipientId },
          ...metaMessagingType(send, null),
          message: {
            attachment: {
              type: attachmentType,
              payload: { url: mediaUrl },
            },
          },
        },
        { headers: { Authorization: `Bearer ${credentials.accessToken}`, "Content-Type": "application/json" } }
      );
      return response.data?.message_id || null;
    } catch (err: any) {
      console.error(`Instagram ${mediaType} send error:`, err.response?.data || err.message);
      return null;
    }
  },

  async sendPrivateReplyTemplate(
    credentials: ChannelCredentials,
    _accountExternalId: string,
    commentId: string,
    card: { title: string; subtitle?: string } | { text: string },
    buttons: Array<{ type: "postback"; id: string; title: string } | { type: "web_url"; url: string; title: string }>,
  ): Promise<{ messageId: string | null; recipientPsid: string | null } | null> {
    const asButtons = buttons.slice(0, 3).map((b) => (b.type === "web_url"
      ? { type: "web_url", url: b.url, title: b.title.slice(0, 20) }
      : { type: "postback", title: b.title.slice(0, 20), payload: b.id }));
    // A longer text: a button template (text up to 640 characters), 2026-12-01.
    const payload = "text" in card
      ? { template_type: "button", text: card.text.slice(0, 640), buttons: asButtons }
      : { template_type: "generic", elements: [{ title: card.title.slice(0, 80), ...(card.subtitle ? { subtitle: card.subtitle.slice(0, 80) } : {}), buttons: asButtons }] };
    // The generic template Meta accepts on an Instagram private reply (probed on prod 2026-12-01): title and subtitle
    // at most 80 characters each, up to three buttons, a button title at most 20.
    try {
      const response = await axios.post(
        `${igBase(credentials)}/me/messages`,
        {
          recipient: { comment_id: commentId },
          message: { attachment: { type: "template", payload } },
        },
        { headers: { Authorization: `Bearer ${credentials.accessToken}`, "Content-Type": "application/json" } },
      );
      return { messageId: response.data?.message_id || null, recipientPsid: response.data?.recipient_id || null };
    } catch (err: any) {
      console.error("Instagram private-reply template error:", err.response?.data || err.message);
      return null;
    }
  },

  async sendPrivateReply(
    credentials: ChannelCredentials,
    _accountExternalId: string,
    commentId: string,
    text: string,
    quickReplies?: Array<{ id: string; title: string }>,
  ): Promise<{ messageId: string | null; recipientPsid: string | null } | null> {
    // Private Reply on IG Messaging API. The recipient form is exactly
    // `{ comment_id }` - Meta resolves the actual IGSID server-side and
    // returns it in `recipient_id` so the caller can switch to regular DM
    // for any subsequent message in this flow run. 7-day window from comment
    // timestamp is enforced by Meta; outside it this call returns 4xx.
    // IG private replies accept the same `quick_replies` payload as a
    // standard DM - let callers attach buttons on the very first reply.
    try {
      const message: Record<string, any> = { text };
      if (quickReplies && quickReplies.length > 0) {
        message.quick_replies = quickReplies.slice(0, 13).map((b) => ({
          content_type: "text",
          title: b.title,
          payload: b.id,
        }));
      }
      const response = await axios.post(
        `${igBase(credentials)}/me/messages`,
        {
          recipient: { comment_id: commentId },
          message,
        },
        { headers: { Authorization: `Bearer ${credentials.accessToken}`, "Content-Type": "application/json" } },
      );
      return {
        messageId: response.data?.message_id || null,
        recipientPsid: response.data?.recipient_id || null,
      };
    } catch (err: any) {
      console.error("Instagram private-reply error:", err.response?.data || err.message);
      return null;
    }
  },

  async sendCommentReply(
    credentials: ChannelCredentials,
    _accountExternalId: string,
    commentId: string,
    text: string,
  ): Promise<string | null> {
    // Public reply on IG: POST /{ig-comment-id}/replies with `message`.
    // Auth needs `instagram_basic` + `instagram_manage_comments`. Subject to
    // Meta's comment moderation rules (length, banned terms). Returns the new
    // comment's id, which is useful for downstream moderation operations but
    // not required by the walker.
    try {
      const response = await axios.post(
        `${igBase(credentials)}/${commentId}/replies`,
        { message: text },
        { headers: { Authorization: `Bearer ${credentials.accessToken}`, "Content-Type": "application/json" } },
      );
      return response.data?.id || null;
    } catch (err: any) {
      console.error("Instagram comment-reply error:", err.response?.data || err.message);
      return null;
    }
  },
};
