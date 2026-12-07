/**
 * Sending the business's video of a product (2026-12-02, videos per product; the AI service picks the video, this
 * worker owns the uploads volume and the send).
 *
 *   cache    the file is downloaded once from the AI service (which reads it from Drive, read-only) onto the uploads
 *            volume as /api/uploads/<uuid>.<ext>, and reused. The AI service keeps the record and the per-tenant cap;
 *            before a download it names what to evict, least recently sent first.
 *   message  one OUTBOUND row, messageType "video", mediaUrl the stored upload: the inbox plays it and the widget gets
 *            a signed link to it.
 *   send     WhatsApp, Instagram, Messenger: as a native video when the channel takes its size and type (WhatsApp
 *            16 MB mp4/3gpp), else a text with a signed link valid 7 days. The website and Shopify chats read the row.
 *            Other channels get no video. No transcoding, ever.
 * Any failure is logged and the turn goes on: a video never blocks or fails the reply.
 */
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { Readable, Transform } from "stream";
import { pipeline } from "stream/promises";
import { signMediaUrl, signedMediaPath, storedUploadName } from "@chatcenter/shared/src/lib/media-url";

export interface VideoRef {
  fileId: string; name: string; size: number | null; mimeType: string; md5: string | null;
  /** The product the business confirmed for it, if any (v2: a video need not be about a product). */
  productId: string | null; productTitle: string | null;
  /** The business's link to send after the video (its card), if any. */
  link?: string | null;
  /** The conversation's language, for the fixed lines. */
  locale?: "he" | "en" | null;
}

/**
 * The fixed customer lines around a video (2026-12-06; the Hebrew approved by Omer, keys video.followup_link and
 * video.too_large_link). English has no approved wording yet: the link goes alone.
 */
export const VIDEO_LINES: Record<"video.followup_link" | "video.too_large_link", { he: string; en: string }> = {
  "video.followup_link": { he: "לפרטים נוספים: {link}", en: "{link}" },
  "video.too_large_link": { he: "הסרטון כבד מדי לשליחה כאן, אפשר לצפות בו בקישור: {link}", en: "{link}" },
};
export function videoLine(key: keyof typeof VIDEO_LINES, locale: string | null | undefined, link: string): string {
  const l = VIDEO_LINES[key][locale === "en" ? "en" : "he"];
  return l.replace("{link}", link);
}

/** What a channel takes as a native video. Others: a link (provider channels) or the row alone (the site chats). */
export const CHANNEL_VIDEO_LIMITS: Record<string, { maxBytes: number; types: string[] }> = {
  WHATSAPP: { maxBytes: 16 * 1024 ** 2, types: ["video/mp4", "video/3gpp"] },
  INSTAGRAM: { maxBytes: 25 * 1024 ** 2, types: ["video/mp4", "video/quicktime"] },
  MESSENGER: { maxBytes: 25 * 1024 ** 2, types: ["video/mp4"] },
  WEBCHAT: { maxBytes: 50 * 1024 ** 2, types: ["video/mp4", "video/webm"] },
  SHOPIFY_LIVE_CHAT: { maxBytes: 50 * 1024 ** 2, types: ["video/mp4", "video/webm"] },
};
const PROVIDER = new Set(["WHATSAPP", "INSTAGRAM", "MESSENGER"]);
const SITE_CHAT = new Set(["WEBCHAT", "SHOPIFY_LIVE_CHAT"]);
export const VIDEO_MAX_BYTES = 100 * 1024 ** 2;
export const VIDEO_LINK_TTL_SECONDS = 7 * 24 * 3600;
const SEND_TTL_SECONDS = 15 * 60;

/** "native" when the channel takes this file as a video, "link" otherwise. Pure. */
export function videoDelivery(channel: string, size: number | null, mimeType: string): "native" | "link" {
  const lim = CHANNEL_VIDEO_LIMITS[String(channel ?? "").toUpperCase()];
  if (!lim || size == null) return "link";
  return size <= lim.maxBytes && lim.types.includes(String(mimeType ?? "").toLowerCase()) ? "native" : "link";
}

const EXT: Record<string, string> = { "video/mp4": "mp4", "video/3gpp": "3gp", "video/quicktime": "mov", "video/webm": "webm", "video/x-matroska": "mkv" };

export interface DeliveryDeps {
  ai: {
    reserve: (tenantId: string, fileId: string) => Promise<{ cached: { upload: string } | null; evict?: string[] } | null>;
    content: (tenantId: string, fileId: string) => Promise<Readable>;
    report: (tenantId: string, change: { added?: any; touched?: string; evicted?: string[] }) => Promise<void>;
  };
  uploadsDir: string;
  createMessage: (data: Record<string, any>) => Promise<{ id: string; createdAt: Date }>;
  updateMessage: (id: string, data: Record<string, any>) => Promise<void>;
  publish: (message: any) => Promise<void>;
  adapter: { sendMediaMessage?: (...a: any[]) => Promise<string | null>; sendTextMessage: (...a: any[]) => Promise<string | null> } | null;
  publicBaseUrl: string | null;
}

/** A cached upload on disk for this file, downloading it (and evicting what the AI service named) when needed. */
export async function ensureCached(tenantId: string, v: VideoRef, deps: DeliveryDeps): Promise<string | null> {
  const plan = await deps.ai.reserve(tenantId, v.fileId);
  if (!plan) return null;
  if (plan.cached && storedUploadName(`/api/uploads/${plan.cached.upload}`) && fs.existsSync(path.join(deps.uploadsDir, plan.cached.upload))) {
    await deps.ai.report(tenantId, { touched: plan.cached.upload }).catch(() => undefined);
    return plan.cached.upload;
  }
  const evicted: string[] = [];
  for (const name of [...(plan.evict ?? []), ...(plan.cached ? [plan.cached.upload] : [])]) {
    if (!storedUploadName(`/api/uploads/${name}`)) continue;
    await fs.promises.unlink(path.join(deps.uploadsDir, name)).catch(() => undefined);
    evicted.push(name);
  }
  const name = `${crypto.randomUUID()}.${EXT[String(v.mimeType).toLowerCase()] ?? "mp4"}`;
  const tmp = path.join(deps.uploadsDir, `.${name}.part`);
  let bytes = 0;
  try {
    const src = await deps.ai.content(tenantId, v.fileId);
    const cap = new Transform({
      transform(chunk, _e, cb) { bytes += chunk.length; if (bytes > VIDEO_MAX_BYTES) cb(new Error("video over the size cap")); else cb(null, chunk); },
    });
    await pipeline(src, cap, fs.createWriteStream(tmp, { mode: 0o644 }));
    await fs.promises.rename(tmp, path.join(deps.uploadsDir, name));
  } catch (e) {
    await fs.promises.unlink(tmp).catch(() => undefined);
    if (evicted.length) await deps.ai.report(tenantId, { evicted }).catch(() => undefined);
    throw e;
  }
  await deps.ai.report(tenantId, { added: { fileId: v.fileId, md5: v.md5, upload: name, bytes }, evicted }).catch(() => undefined);
  return name;
}

/**
 * The video goes to the customer: the row, and the channel send. Returns what happened ("native", "link", "row" for
 * the site chats, "skipped"), never throws.
 */
export async function deliverProductVideo(input: { tenantId: string; conversationId: string; channel: string; credentials: any; accountId: string; recipientId: string; video: VideoRef; caption: string }, deps: DeliveryDeps): Promise<"native" | "link" | "row" | "skipped"> {
  const { tenantId, conversationId, channel, video } = input;
  const ch = String(channel ?? "").toUpperCase();
  if (!PROVIDER.has(ch) && !SITE_CHAT.has(ch)) return "skipped";
  try {
    const upload = await ensureCached(tenantId, video, deps);
    if (!upload) return "skipped";
    const how = videoDelivery(ch, video.size, video.mimeType);
    // A provider sends from a link we sign, so it needs the public origin; without one a provider channel gets nothing.
    const base = (deps.publicBaseUrl ?? "").trim().replace(/\/+$/, "");
    if (PROVIDER.has(ch) && !/^https?:\/\/[^\s/]+/i.test(base)) { console.warn(`[AI-Bot] video ${video.fileId}: no public origin to send it from`); return "skipped"; }
    const sentAs = SITE_CHAT.has(ch) ? (how === "native" ? "row" : "link") : how;
    const row = await deps.createMessage({
      tenantId, conversationId, channel, direction: "OUTBOUND", body: input.caption, messageType: "video",
      mediaUrl: `/api/uploads/${upload}`, senderName: "AI Bot", status: "SENT",
      metadata: { source: "ai_bot", video: { ...video, sentAs } },
    });
    let accepted = SITE_CHAT.has(ch);
    if (PROVIDER.has(ch) && deps.adapter) {
      let ext: string | null = null;
      try {
        if (how === "native" && deps.adapter.sendMediaMessage) {
          const url = `${base}${signedMediaPath(row.id, signMediaUrl({ messageId: row.id, tenantId, ttlSeconds: SEND_TTL_SECONDS }))}`;
          ext = await deps.adapter.sendMediaMessage(input.credentials, input.accountId, input.recipientId, url, "video", video.name, input.caption || undefined);
        } else {
          // Too large (or a type) for the channel: the fixed line with a link valid 7 days.
          const url = `${base}${signedMediaPath(row.id, signMediaUrl({ messageId: row.id, tenantId, ttlSeconds: VIDEO_LINK_TTL_SECONDS }))}`;
          ext = await deps.adapter.sendTextMessage(input.credentials, input.accountId, input.recipientId, videoLine("video.too_large_link", video.locale, url));
        }
        await deps.updateMessage(row.id, { externalMessageId: ext, status: ext ? "SENT" : "FAILED" });
        accepted = !!ext;
      } catch (e: any) {
        await deps.updateMessage(row.id, { status: "FAILED", errorMessage: String(e?.message ?? e).slice(0, 300) }).catch(() => undefined);
        console.error(`[AI-Bot] video send failed conv=${conversationId} file=${video.fileId}: ${String(e?.message ?? e).slice(0, 200)}`);
      }
    }
    await deps.publish({ ...row, messageType: "video" }).catch(() => undefined);
    // The business's link after the video, only once the video went (the provider took it, or the site chat row).
    if (accepted && video.link) await sendFollowupLink(input, deps).catch((e: any) => console.error(`[AI-Bot] video link line failed conv=${conversationId}: ${String(e?.message ?? e).slice(0, 200)}`));
    console.log(`[AI-Bot] video conv=${conversationId} product=${video.productId ?? "-"} file=${video.fileId} as=${sentAs}${video.link ? " +link" : ""}`);
    return sentAs as any;
  } catch (e: any) {
    console.error(`[AI-Bot] video skipped conv=${conversationId} file=${video.fileId}: ${String(e?.message ?? e).slice(0, 200)}`);
    return "skipped";
  }
}

/** The fixed "more details" line with the business's link: its own OUTBOUND text row, sent on a provider channel. */
async function sendFollowupLink(input: { tenantId: string; conversationId: string; channel: string; credentials: any; accountId: string; recipientId: string; video: VideoRef }, deps: DeliveryDeps): Promise<void> {
  const ch = String(input.channel ?? "").toUpperCase();
  const body = videoLine("video.followup_link", input.video.locale, String(input.video.link));
  const row = await deps.createMessage({
    tenantId: input.tenantId, conversationId: input.conversationId, channel: input.channel, direction: "OUTBOUND", body, messageType: "text",
    senderName: "AI Bot", status: "SENT", metadata: { source: "ai_bot", videoLink: { fileId: input.video.fileId } },
  });
  if (PROVIDER.has(ch) && deps.adapter) {
    const ext = await deps.adapter.sendTextMessage(input.credentials, input.accountId, input.recipientId, body).catch(() => null);
    await deps.updateMessage(row.id, { externalMessageId: ext, status: ext ? "SENT" : "FAILED" }).catch(() => undefined);
  }
  await deps.publish(row).catch(() => undefined);
}

/** The AI service calls (X-Internal-Key), over axios. */
export function aiVideoClient(baseUrl: string, key: string, axios: any): DeliveryDeps["ai"] {
  const headers = { "X-Internal-Key": key, "Content-Type": "application/json" };
  return {
    reserve: async (tenantId, fileId) => {
      const r = await axios.post(`${baseUrl}/api/internal/videos/reserve`, { tenantId, fileId }, { headers, timeout: 10_000, validateStatus: () => true });
      return r.status === 200 ? r.data : null;
    },
    content: async (tenantId, fileId) => {
      const r = await axios.get(`${baseUrl}/api/internal/videos/content`, { params: { tenantId, fileId }, headers, responseType: "stream", timeout: 120_000, validateStatus: () => true });
      if (r.status !== 200) { r.data?.destroy?.(); throw new Error(`video content ${r.status}`); }
      return r.data as Readable;
    },
    report: async (tenantId, change) => { await axios.post(`${baseUrl}/api/internal/videos/cache`, { tenantId, ...change }, { headers, timeout: 10_000, validateStatus: () => true }); },
  };
}
