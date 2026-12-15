import { Job } from "bullmq";
import axios from "axios";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { handleApprovalButtonReply } from "../services/whatsapp-approval-inbound.service";
// Deep import: the v3 pure helpers, because this file's tests mock the barrel.
import { v3QueueEnabled, v3InflightKey, markInboundInflight, clearInboundInflight } from "@chatcenter/shared/src/lib/v3-turn";
import { inflightMembers, isSplitContinuation } from "@chatcenter/shared/src/channels/meta-attachments";
import { prisma, createWorker, type AutomationEventJob, IncomingMessageJob, IncomingCommentJob, OutboundEchoJob, WebhookTriggerJob, HistoricalImportChunkJob, analyticsQueue, outgoingMessageQueue, publishEvent, decryptCredentials, metaGraphBaseUrl, suggestBySameName, isInboundExcluded, probeUploadsDir, describeUploadsProbe, classifyMediaFailure, reportOperationalFailure, ERROR_CODES, type MediaFailureReason, type InboundReferral } from "@chatcenter/shared";
import { safeUploadExtension } from "@chatcenter/shared/src/lib/upload-safety";
import { attachConversationAccount, conversationAccountScope } from "@chatcenter/shared/src/lib/channel-account-reattach";
import { processCommentTrigger } from "../services/comment-trigger.service";
import { claimInboundMessage, releaseInboundClaim, findOrCreateOpenConversation } from "../services/inbound-dedupe";
// A subpath, not the package root: this worker's tests mock "@chatcenter/shared" whole.
import { emitInboundMessage } from "@chatcenter/shared/src/lib/notifications/inbound-push";
import { logHiddenSkip } from "@chatcenter/shared/src/lib/relevance-hidden";
import { BOT_CLOSE_REOPEN_DAYS } from "@chatcenter/shared/src/lib/bot-idle";

const FB_API_URL = metaGraphBaseUrl(process.env.FACEBOOK_API_URL);
// Intentionally OUTSIDE central Meta versioning: graph.instagram.com
// (Instagram Login) rejects version-prefixed paths. See meta-graph-version.ts.
const IG_API_URL = process.env.INSTAGRAM_API_URL || "https://graph.instagram.com";
const WA_API_URL = metaGraphBaseUrl(process.env.WHATSAPP_API_URL);
import { avatarNeedsWork, isMetaCdnUrl, isStoredAvatar, metaLinkExpired, recentlyChecked, resolveStoredAvatar } from "../services/customer-avatar";
import { savedContent, recordContent, requestContentMatch, type ContentDeps } from "../services/instagram-content.service";
const UPLOADS_DIR = process.env.UPLOADS_DIR || path.resolve(process.cwd(), "uploads");
const UPLOADS_BASE_URL = process.env.UPLOADS_BASE_URL || "/api/uploads";

// Prove at boot that media can actually be stored.
//
// This used to be a bare `fs.mkdirSync`, which succeeds against a directory
// that already exists and tells you nothing about whether you may WRITE to it.
// The uploads volume was root-owned while this process runs as `node`, so every
// attachment failed later at writeFileSync, was swallowed by the resolver's
// catch, and surfaced to the agent as "media unavailable" with no cause
// recorded anywhere. A real customer lost every image and voice note they sent.
const uploadsProbe = probeUploadsDir(UPLOADS_DIR);
if (!uploadsProbe.ok) {
  console.error(describeUploadsProbe(uploadsProbe, "incoming-worker"));
  reportOperationalFailure({
    errorCode: ERROR_CODES.media_storage_unwritable,
    domain: "media",
    service: "incoming-worker",
    context: { dir: uploadsProbe.dir, reason: uploadsProbe.reason ?? "unknown" },
  });
} else {
  console.log(describeUploadsProbe(uploadsProbe, "incoming-worker"));
}

async function fetchMetaProfile(senderId: string, accessToken: string, channel: string, pageId?: string, igLogin?: boolean): Promise<{ name: string | null; username: string | null; avatarUrl: string | null }> {
  let name: string | null = null;
  // Instagram's handle, kept apart from the name (2026-10-11): it is how the
  // customer is shown when they have no name, and it was being dropped.
  let username: string | null = null;
  let avatarUrl: string | null = null;

  // Try direct profile lookup first
  try {
    // Instagram IGSID uses "profile_pic", Messenger uses "picture.type(large)"
    const fields = channel === "INSTAGRAM"
      ? "name,username,profile_pic"
      : "first_name,last_name,name,picture.type(large)";
    // Instagram-Login accounts hold an IG-user token that only works against
    // graph.instagram.com; everything else (Messenger, legacy IG page tokens)
    // uses graph.facebook.com.
    const base = channel === "INSTAGRAM" && igLogin ? IG_API_URL : FB_API_URL;
    const res = await axios.get(`${base}/${senderId}`, {
      params: { fields, access_token: accessToken },
    });
    if (channel === "INSTAGRAM") {
      username = typeof res.data.username === "string" && res.data.username ? res.data.username : null;
      name = res.data.name || (username ? `@${username}` : null);
      avatarUrl = res.data.profile_pic || null;
    } else {
      const { first_name, last_name, name: fullName, picture } = res.data;
      if (first_name || last_name) name = [first_name, last_name].filter(Boolean).join(" ");
      else if (fullName) name = fullName;
      avatarUrl = picture?.data?.url || null;
    }
  } catch (err: any) {
    console.warn(`[PROFILE] Direct lookup failed for ${senderId}:`, err.response?.data?.error?.message || err.message);
  }

  // Fallback for Messenger: use Conversations API to get participant name
  if (!name && channel === "MESSENGER" && pageId) {
    try {
      const res = await axios.get(`${FB_API_URL}/${pageId}/conversations`, {
        params: {
          platform: "messenger",
          user_id: senderId,
          fields: "participants",
          access_token: accessToken,
        },
      });
      const participants = res.data?.data?.[0]?.participants?.data || [];
      const sender = participants.find((p: any) => p.id === senderId);
      if (sender?.name) {
        console.log(`[PROFILE] Messenger name via conversations API: ${sender.name}`);
        name = sender.name;
      }
    } catch (convErr: any) {
      console.warn(`[PROFILE] Conversations API fallback failed:`, convErr.response?.data?.error?.message || convErr.message);
    }
  }

  return { name, username, avatarUrl };
}

/**
 * Flatten Meta's referral into the conversation's columns.
 *
 * `fromAdCampaign` is set from the presence of the referral itself, so the
 * boolean is true even when Meta sends a sparse object with only a source id -
 * "came from an ad" is answerable long before "which ad".
 */
function referralFields(referral: InboundReferral | undefined) {
  if (!referral) return {};
  return {
    fromAdCampaign: true,
    referralSourceType: referral.sourceType ?? null,
    referralSourceId: referral.sourceId ?? null,
    referralSourceUrl: referral.sourceUrl ?? null,
    referralHeadline: referral.headline ?? null,
    referralBody: referral.body ?? null,
    referralCtwaClid: referral.ctwaClid ?? null,
    referralAt: new Date(),
  };
}

/**
 * Resolve a WhatsApp media ID to a local file URL.
 * 1. GET /{media_id} → { url } (temporary CDN URL)
 * 2. Download the file from CDN with auth header
 * 3. Save to local uploads directory
 * 4. Return local URL path
 */
export async function resolveWhatsAppMedia(
  mediaId: string,
  accessToken: string,
  messageType: string,
  // What the SENDER called the file, and what the channel said it was. Both
  // are optional because only documents carry a filename, but when they exist
  // they beat anything we can infer: `application/octet-stream` is a very
  // common content-type on the download and tells us nothing.
  opts?: { fileName?: string; mimeType?: string },
): Promise<{ localUrl: string; fileName: string; displayName: string; media: MediaFacts } | null> {
  try {
    // Step 1: Get the CDN download URL
    const metaRes = await axios.get(`${WA_API_URL}/${mediaId}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    const cdnUrl = metaRes.data?.url;
    if (!cdnUrl) return null;

    // Step 2: Download the file
    const fileRes = await axios.get(cdnUrl, {
      headers: { Authorization: `Bearer ${accessToken}` },
      responseType: "arraybuffer",
    });

    // Determine file extension. Order matters: the sender's own filename is
    // the most reliable, then the MIME the channel declared, then the
    // download's content-type, then the message kind.
    const contentType = String(fileRes.headers["content-type"] ?? "");
    const senderExt = opts?.fileName ? path.extname(opts.fileName) : "";
    const declaredExt = extensionFromMimeOrEmpty(opts?.mimeType);
    // Only an allowlisted extension is ever written: the sender's name could
    // say ".html" and the file would be served as a page (2026-10-09).
    const ext = safeUploadExtension(senderExt, declaredExt, getExtensionFromMime(contentType, messageType));

    // Stored under a UUID (never the sender's name - that is attacker-supplied
    // text and this path is written straight to disk), but the sender's name
    // is carried back separately for the download link to use.
    const fileName = `${crypto.randomUUID()}${ext}`;
    const filePath = path.join(UPLOADS_DIR, fileName);

    // Step 3: Save to disk
    fs.writeFileSync(filePath, fileRes.data);

    return {
      localUrl: `${UPLOADS_BASE_URL}/${fileName}`,
      fileName,
      // No sender name: a readable one, never the stored uuid (2026-10-10).
      displayName: sanitizeDisplayName(opts?.fileName) || defaultMediaName(messageType, ext, new Date()),
      media: mediaFacts({
        declaredMime: opts?.mimeType,
        downloadedMime: contentType,
        byteSize: byteLengthOf(fileRes.data),
        senderFileName: opts?.fileName,
      }),
    };
  } catch (err: any) {
    // Which half failed matters, and the two have completely different fixes:
    // Meta expiring a media id is nothing an operator can act on, while an
    // unwritable volume is a one-line chown. Collapsing both into
    // "download_failed" is what sent a real investigation to the wrong place.
    const reason = classifyMediaFailure(err);
    if (reason !== "download_failed") {
      console.error(
        `[incoming-worker] media ${mediaId} could not be STORED (${reason}): ${err.message}`,
      );
      reportOperationalFailure({
        errorCode: ERROR_CODES.media_storage_unwritable,
        domain: "media",
        service: "incoming-worker",
        cause: err,
        context: { dir: UPLOADS_DIR, reason },
      });
    } else {
      console.error(`[incoming-worker] Failed to resolve WhatsApp media ${mediaId}:`, err.message);
    }
    lastMediaFailure = reason;
    return null;
  }
}

/**
 * What we know about an attachment, kept at `metadata.media` (2026-10-09) so
 * the inbox can say "PDF, 2.1 MB" without fetching the file. Never a provider
 * URL or token: only these three facts.
 */
export interface MediaFacts {
  mimeType: string | null;
  byteSize: number | null;
  originalName: string | null;
}

/**
 * The channel's declared MIME wins over the download's content-type, which is
 * often a generic application/octet-stream. Parameters are dropped.
 */
export function mediaFacts(input: {
  declaredMime?: string | null;
  downloadedMime?: string | null;
  byteSize?: number | null;
  senderFileName?: string | null;
}): MediaFacts {
  const baseMime = (raw?: string | null) => raw?.split(";")[0]?.trim().toLowerCase() || null;
  return {
    mimeType: baseMime(input.declaredMime) ?? baseMime(input.downloadedMime),
    byteSize: typeof input.byteSize === "number" && Number.isFinite(input.byteSize) ? input.byteSize : null,
    originalName: sanitizeDisplayName(input.senderFileName ?? undefined) || null,
  };
}

/**
 * A readable name for an attachment the sender did not name (2026-10-10):
 * "<kind>-<YYYY-MM-DD>.<ext>", e.g. "image-2026-10-10.jpg", "voice-2026-10-10.ogg".
 * The stored file keeps its uuid; this is only what people see.
 */
export function defaultMediaName(messageType: string, ext: string | null | undefined, at: Date): string {
  const kind: Record<string, string> = { image: "image", sticker: "sticker", audio: "voice", video: "video", document: "file" };
  const day = (Number.isNaN(at.getTime()) ? new Date() : at).toISOString().slice(0, 10);
  const e = typeof ext === "string" && /^\.[a-z0-9]{1,8}$/i.test(ext) ? ext.toLowerCase() : "";
  return `${kind[messageType] ?? "file"}-${day}${e}`;
}

/** The extension a MIME maps to, or "" when unknown (never ".bin"). */
function extFromMime(mime: string | null | undefined): string {
  const e = getExtensionFromMime(String(mime ?? "").split(";")[0].trim().toLowerCase(), "__none__");
  return e === ".bin" ? "" : e;
}

/** The hosts Meta serves Messenger and Instagram media from. */
const META_MEDIA_HOSTS = /(^|\.)(fbcdn\.net|fbsbx\.com|cdninstagram\.com|facebook\.com|instagram\.com)$/i;

/**
 * What Meta's CDN says about a Messenger/Instagram attachment we do not
 * download: one HEAD for its type and size (2026-10-10). Best effort and
 * bounded: https Meta hosts only, 4s, never throws.
 */
export async function headMetaMedia(url: string): Promise<{ mime: string | null; size: number | null }> {
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" || !META_MEDIA_HOSTS.test(u.hostname)) return { mime: null, size: null };
    const r = await axios.head(url, { timeout: 4000, maxRedirects: 3, validateStatus: (s) => s >= 200 && s < 300 });
    const len = Number(r.headers["content-length"]);
    return { mime: (r.headers["content-type"] as string) || null, size: Number.isFinite(len) && len >= 0 ? len : null };
  } catch {
    return { mime: null, size: null };
  }
}

/**
 * The most we keep of one Messenger/Instagram attachment, by kind (B0.1, 2026-12-14). Above it the CDN link stays
 * (as before) and the facts say how big it was.
 */
export const META_MEDIA_CAPS: Record<string, number> = {
  image: 10 * 1024 * 1024,
  sticker: 2 * 1024 * 1024,
  audio: 16 * 1024 * 1024,
  video: 25 * 1024 * 1024,
  document: 25 * 1024 * 1024,
};
export const META_MEDIA_FETCH_MS = 15_000;

/**
 * A Messenger/Instagram attachment saved into uploads when it arrives (B0.1, 2026-12-14, Instagram plan).
 *
 * Meta's CDN links expire within days (a story's within 24h), so an image or a voice note that was only linked was
 * gone from the inbox and from the AI's history after a while. WhatsApp media was always downloaded; these were only
 * HEADed. Now: https Meta hosts only, one HEAD for the type and size, the body only under the kind's cap, written
 * under a uuid with an allowlisted extension. Never throws: on any failure it returns the reason, and the caller keeps
 * the CDN link, exactly as before.
 */
export async function downloadMetaMedia(
  url: string,
  messageType: string,
  opts: { fileName?: string; mimeType?: string; at?: Date } = {},
  deps: { head?: typeof headMetaMedia; get?: (url: string, max: number) => Promise<{ data: Buffer; contentType: string }>; write?: (file: string, data: Buffer) => void } = {},
): Promise<{ ok: true; localUrl: string; displayName: string; media: MediaFacts } | { ok: false; reason: "not_meta" | "too_large" | "download_failed" | "storage_failed"; media: MediaFacts }> {
  const head = await (deps.head ?? headMetaMedia)(url);
  const facts = mediaFacts({ declaredMime: opts.mimeType, downloadedMime: head.mime, byteSize: head.size, senderFileName: opts.fileName });
  let host = "";
  try { const u = new URL(url); host = u.protocol === "https:" ? u.hostname : ""; } catch { /* not a URL */ }
  if (!host || !META_MEDIA_HOSTS.test(host)) return { ok: false, reason: "not_meta", media: facts };
  const cap = META_MEDIA_CAPS[messageType] ?? META_MEDIA_CAPS.document;
  if (head.size !== null && head.size > cap) return { ok: false, reason: "too_large", media: facts };
  let got: { data: Buffer; contentType: string };
  try {
    got = await (deps.get ?? (async (u: string, max: number) => {
      const r = await axios.get(u, { responseType: "arraybuffer", timeout: META_MEDIA_FETCH_MS, maxRedirects: 3, maxContentLength: max, maxBodyLength: max, validateStatus: (st) => st >= 200 && st < 300 });
      return { data: Buffer.from(r.data), contentType: String(r.headers["content-type"] ?? "") };
    }))(url, cap);
  } catch (err: any) {
    return { ok: false, reason: /maxContentLength/i.test(String(err?.message ?? "")) ? "too_large" : "download_failed", media: facts };
  }
  if (!got.data?.length) return { ok: false, reason: "download_failed", media: facts };
  if (got.data.length > cap) return { ok: false, reason: "too_large", media: facts };
  const senderExt = opts.fileName ? path.extname(opts.fileName) : "";
  const ext = safeUploadExtension(senderExt, extensionFromMimeOrEmpty(opts.mimeType ?? head.mime ?? undefined), getExtensionFromMime(String(got.contentType).split(";")[0].trim().toLowerCase(), messageType));
  const fileName = `${crypto.randomUUID()}${ext}`;
  try {
    (deps.write ?? ((f: string, d: Buffer) => fs.writeFileSync(f, d)))(path.join(UPLOADS_DIR, fileName), got.data);
  } catch (err: any) {
    const reason = classifyMediaFailure(err);
    console.error(`[incoming-worker] Meta media could not be STORED (${reason}): ${err?.message}`);
    reportOperationalFailure({ errorCode: ERROR_CODES.media_storage_unwritable, domain: "media", service: "incoming-worker", cause: err, context: { dir: UPLOADS_DIR, reason } });
    return { ok: false, reason: "storage_failed", media: facts };
  }
  const media = mediaFacts({ declaredMime: opts.mimeType, downloadedMime: got.contentType || head.mime, byteSize: got.data.length, senderFileName: opts.fileName });
  return {
    ok: true,
    localUrl: `${UPLOADS_BASE_URL}/${fileName}`,
    displayName: sanitizeDisplayName(opts.fileName) || defaultMediaName(messageType, ext, opts.at ?? new Date()),
    media,
  };
}

/** metadata.igContext as stored on the message: our own link in place of Meta's (frontend contract F1.1). */
export interface StoredIgContext {
  kind: "story_reply" | "story_mention" | "post_share" | "reel_share";
  mediaId?: string;
  mediaType?: "image" | "video";
  /** Our uploads link, when the media was saved. */
  mediaUrl?: string;
  caption?: string;
  permalink?: string;
  /** Meta's link no longer gave the media (a story past its 24 h, a deleted post). */
  expired?: boolean;
}

/**
 * The story, post or reel an Instagram DM refers to, saved now (B1.2, 2026-12-14): a story's link lives about 24 h,
 * so the customer's "do you have this?" on the brand's story had nothing to point at by the next day. Meta's link is
 * not kept on the row; our own is. Never throws.
 */
export async function storeIgContext(
  ref: unknown,
  at: Date,
  deps: Parameters<typeof downloadMetaMedia>[3] & { content?: ContentDeps } = {},
  owner?: { tenantId: string; channelAccountId: string | null },
): Promise<StoredIgContext | null> {
  const r = ref && typeof ref === "object" ? (ref as Record<string, unknown>) : null;
  const kinds = ["story_reply", "story_mention", "post_share", "reel_share"] as const;
  const kind = kinds.find((k) => k === r?.kind);
  if (!r || !kind) return null;
  const out: StoredIgContext = { kind };
  if (typeof r.mediaId === "string" && r.mediaId) out.mediaId = r.mediaId.slice(0, 64);
  if (typeof r.caption === "string" && r.caption) out.caption = r.caption.slice(0, 300);
  // Saved already by an earlier DM about the same item (B1.5, on demand): its file, no download, even once Meta's link
  // has expired.
  const earlier = owner && out.mediaId ? await savedContent(owner.tenantId, out.mediaId, deps.content) : null;
  if (earlier) {
    out.mediaUrl = earlier.mediaUrl;
    if (earlier.mediaType === "image" || earlier.mediaType === "video") out.mediaType = earlier.mediaType;
    else out.mediaType = /\.(mp4|mov|webm|3gp)$/i.test(earlier.mediaUrl) ? "video" : "image";
    out.caption ??= earlier.caption ?? undefined;
    // Self-healing: a match that never ran (a lost request) runs now; one that ran is skipped or cached in services/ai.
    void requestContentMatch(owner!.tenantId, earlier.id, deps.content);
    return out;
  }
  const url = typeof r.url === "string" ? r.url : "";
  let downloadError: string | null = url ? null : "no_url";
  if (url) {
    const saved = await downloadMetaMedia(url, "video", { at }, deps).catch(() => null);
    const mime = String(saved?.media?.mimeType ?? "");
    if (mime.startsWith("video/")) out.mediaType = "video";
    else if (mime.startsWith("image/")) out.mediaType = "image";
    if (saved?.ok) {
      out.mediaUrl = saved.localUrl;
      out.mediaType ??= /\.(mp4|mov|webm|3gp)$/i.test(saved.localUrl) ? "video" : "image";
    } else {
      downloadError = saved?.reason ?? "download_failed";
      if (saved?.reason === "download_failed") out.expired = true;
    }
  }
  // Recorded for the next customer and for the owner's page; matched to products in services/ai, in the background.
  if (owner && out.mediaId) {
    const contentId = await recordContent(owner, { kind, mediaId: out.mediaId, mediaType: out.mediaType, mediaUrl: out.mediaUrl, caption: out.caption, downloadError }, at, deps.content);
    if (contentId && out.mediaUrl) void requestContentMatch(owner.tenantId, contentId, deps.content);
  }
  return out;
}

function byteLengthOf(data: unknown): number | null {
  if (data && typeof (data as { byteLength?: unknown }).byteLength === "number") {
    return (data as { byteLength: number }).byteLength;
  }
  return typeof data === "string" ? Buffer.byteLength(data) : null;
}

/**
 * Why the most recent media resolution failed.
 *
 * A module-level value rather than a return type, deliberately: the resolver is
 * called from two services and returns `null` on failure in both, and widening
 * that contract would mean touching every caller to carry a reason most of them
 * do nothing with. The one caller that DOES care reads it immediately after the
 * call, on the same tick.
 */
let lastMediaFailure: MediaFailureReason = "download_failed";

export function takeLastMediaFailure(): MediaFailureReason {
  const reason = lastMediaFailure;
  lastMediaFailure = "download_failed";
  return reason;
}

/**
 * The sender's filename, made safe to render and to put in a download
 * attribute. It never touches the filesystem - the stored name is always a
 * UUID - so this only has to defend the UI: strip path separators so nothing
 * reads as a directory, drop control characters, and cap the length.
 */
function sanitizeDisplayName(name?: string): string {
  if (!name) return "";
  return name
    .replace(/[\\/]/g, "_")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .slice(0, 180);
}

/**
 * Extension for a declared MIME type, or "" when we have no opinion. Distinct
 * from `getExtensionFromMime`, which always answers (falling back to ".bin")
 * and so can never be used as one link in a preference chain.
 */
function extensionFromMimeOrEmpty(mimeType?: string): string {
  const mime = mimeType?.split(";")[0]?.trim().toLowerCase();
  if (!mime) return "";
  const ext = getExtensionFromMime(mime, "__none__");
  return ext === ".bin" ? "" : ext;
}

function getExtensionFromMime(contentType: string, messageType: string): string {
  const mimeMap: Record<string, string> = {
    "image/jpeg": ".jpg", "image/png": ".png", "image/gif": ".gif", "image/webp": ".webp",
    "video/mp4": ".mp4", "video/webm": ".webm", "video/quicktime": ".mov",
    "audio/ogg": ".ogg", "audio/mpeg": ".mp3", "audio/aac": ".aac", "audio/mp4": ".m4a", "audio/x-m4a": ".m4a", "audio/wav": ".wav",
    "application/pdf": ".pdf",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
    "application/zip": ".zip",
  };
  if (mimeMap[contentType]) return mimeMap[contentType];
  // Fallback based on message type
  switch (messageType) {
    case "image": return ".jpg";
    // WhatsApp stickers are always webp (2026-10-09).
    case "sticker": return ".webp";
    case "video": return ".mp4";
    case "audio": return ".ogg";
    case "document": return ".pdf";
    default: return ".bin";
  }
}

async function processIncomingMessage(job: Job<IncomingMessageJob>): Promise<void> {
  const { tenantId, channel, channelAccountId, normalizedMessage } = job.data;

  // Block message processing for non-active tenants
  const tenant = await prisma.tenant.findUnique({
    where: { id: tenantId },
    select: { status: true },
  });
  if (!tenant || tenant.status !== "ACTIVE") {
    console.log(`[incoming-worker] Skipping message for non-active tenant ${tenantId} (status: ${tenant?.status})`);
    return;
  }

  const {
    externalMessageId,
    senderId,
    senderDisplayName,
    body,
    messageType,
    interactiveReply,
    replyToExternalId,
    mediaUrl: rawMediaUrl,
    fileName: senderFileName,
    mimeType: senderMimeType,
    metadata: producerMetadata,
    referral,
  } = normalizedMessage;

  // Idempotency check
  const existing = await prisma.message.findFirst({
    where: { externalMessageId },
  });
  if (existing) return;

  // Numbers the owner keeps on their own phone. Checked BEFORE any Contact,
  // Conversation or Message row exists, because that is the only point where
  // dropping the message actually means anything - one step later and the
  // thread is created, an agent is notified, and a bot may already have
  // answered a conversation that was never meant to reach the team.
  //
  // Coexistence is why this exists: a number live in both the Business app and
  // the Cloud API delivers EVERYTHING to us, private threads included.
  if (await isInboundExcluded({ tenantId, channel, customerExternalId: senderId, channelAccountId })) {
    console.log(`[incoming-worker] dropping message from excluded sender on ${channel} (tenant ${tenantId})`);
    return;
  }

  // A manager tapping Approve/Reject on WhatsApp is NOT a customer message.
  // Intercept before any contact/conversation is created - otherwise a staff
  // phone number becomes a customer and gets handed to the bot.
  if (interactiveReply?.payload) {
    const approval = await handleApprovalButtonReply(interactiveReply.payload, senderId);
    if (approval.handled) return;
  }

  // Find or create conversation using channel-aware lookup.
  // A closed conversation stays closed - the next inbound from the same
  // customer starts a brand-new conversation. Reopening leaks stale state
  // (assignment, handoff, chatbot flow, escalation clock) and causes the
  // customer to hit whatever the previous session's terminal state was
  // instead of being routed fresh.
  // One exception (2026-11-19): a conversation the BOT closed (idle, or the
  // customer ended it) is reopened by the customer's next message inside
  // BOT_CLOSE_REOPEN_DAYS. It carried none of that state when it closed (the
  // bot closes only what nobody holds), and its close message says "write here
  // again any time". A conversation a person closed stays closed, as before.
  //
  // With two numbers of one channel on the tenant, the number is part of the
  // key: a customer writing to number B gets B's conversation, and the inbox
  // answers from B (prod GOTCHA 2026-11-16: Matan's new number landed in the
  // sales number's thread and the reply went out from the sales number).
  const accountScope = await conversationAccountScope(prisma as any, { tenantId, channel, channelAccountId });
  let conversation = await prisma.conversation.findFirst({
    where: {
      tenantId,
      channel,
      customerExternalId: senderId,
      ...accountScope,
      status: { not: "CLOSED" },
    },
    orderBy: { createdAt: "desc" },
  });

  // Fall back to the saved Contact's display name + avatar so replies don't
  // surface as raw phone numbers when the channel webhook omits the profile.
  // Use the resolver so merged-away contacts route to their surviving
  // target (personId) instead of presenting as a fresh row. Without this,
  // a merged WhatsApp contact would miss the direct lookup and downstream
  // code would see null, losing displayName/avatar continuity.
  //
  // GET-or-create, not a second lookup. This was a read, and the read is still
  // the first thing it does - `ensureContactForInbound` calls the same resolver
  // and only creates when it returns null, so merged-away senders still route
  // to their surviving target and never produce a new row.
  //
  // The customer never had to type an identifier for us to have one: the
  // channel they are talking through IS a contact method. Before this, contacts
  // existed only for senders who happened to type an email or phone into the
  // message body - 89 conversations, 2 contacts.
  //
  // Safe here specifically because both of the things that must NOT become
  // customers are already intercepted ABOVE this line: excluded senders return
  // early, and an approval button reply is handled under a comment reading
  // "before any contact/conversation is created - otherwise a staff phone
  // number becomes a customer and gets handed to the bot".
  const { ensureContactForInbound } = await import("../services/ensure-contact.service");
  const savedContact = await ensureContactForInbound({
    tenantId,
    channel,
    externalId: senderId,
    displayName: senderDisplayName,
  });

  // For Messenger/Instagram, the display name and the profile picture from the Graph API.
  // The picture is kept as OUR stored copy (2026-12-06; services/customer-avatar): Meta's links expire, and one
  // stored as it came broke in the inbox once it did. A field holding a Meta link is refreshed; a customer whose
  // profile gives no picture is asked again at most once a day. WhatsApp's Cloud API has no profile picture.
  let displayName = senderDisplayName || savedContact?.displayName || null;
  const contactAvatar: string | null = savedContact?.avatarUrl || null;
  const conversationAvatar: string | null = conversation?.customerAvatarUrl || null;
  let avatarUrl: string | null = [contactAvatar, conversationAvatar].find((u) => isStoredAvatar(u)) ?? null;
  let avatarChecked = false;
  let profileUsername: string | null = null;
  const metaChannel = channel === "MESSENGER" || channel === "INSTAGRAM";
  const avatarWork = metaChannel
    && (avatarNeedsWork(contactAvatar) || avatarNeedsWork(conversationAvatar))
    && (!!avatarUrl || !recentlyChecked(savedContact?.metadata));
  if (metaChannel && channelAccountId && (!displayName || avatarWork)) {
    const channelAccount = await prisma.channelAccount.findUnique({ where: { id: channelAccountId } });
    const creds = channelAccount?.credentials;
    const decrypted = typeof creds === "string" ? decryptCredentials(creds) : (creds as any);
    const accessToken = decrypted?.accessToken;
    const pageId = decrypted?.pageId || channelAccount?.externalId;
    if (accessToken) {
      let profile: Awaited<ReturnType<typeof fetchMetaProfile>> | null = null;
      const readProfile = async () => (profile ??= await fetchMetaProfile(senderId, accessToken, channel, pageId, decrypted?.igLogin));
      if (!displayName) displayName = (await readProfile()).name;
      if (avatarWork) {
        avatarUrl = await resolveStoredAvatar([contactAvatar, conversationAvatar], async () => (await readProfile()).avatarUrl, { uploadsDir: UPLOADS_DIR });
        avatarChecked = true;
      }
      if (profile) profileUsername = (profile as { username: string | null }).username;
    }
  }
  /** What a field should become: our stored copy where it has none; null for a dead Meta link nothing replaced. */
  const avatarUpdate = (current: string | null | undefined): string | null | undefined => {
    if (isStoredAvatar(current)) return undefined;
    if (avatarUrl) return avatarUrl;
    if (avatarChecked && current && isMetaCdnUrl(current) && metaLinkExpired(current)) return null;
    return undefined;
  };

  // This inbound opened the conversation (its first message): its label gets the longer wait.
  let openedNow = false;
  if (!conversation) {
    // The owner wrote to this customer from the phone in the last 24 hours:
    // the new conversation is theirs, not the bot's (services/owner-recent).
    // Read only when a conversation is about to be created, so it costs one
    // query per new conversation and nothing per message.
    const { ownerWroteRecently } = await import("../services/owner-recent.service");
    const ownerOwns = await ownerWroteRecently({ tenantId, channel, customerExternalId: senderId, accountScope }).catch((err) => {
      console.warn("[incoming-worker] owner-recent check failed, the conversation starts as usual:", err?.message);
      return false;
    });
    // Race-safe: a concurrent message from the same customer may have created
    // it since the read above; then that one is used (services/inbound-dedupe.ts).
    const opened = await findOrCreateOpenConversation<NonNullable<typeof conversation>>({
      tenantId,
      channel,
      customerExternalId: senderId,
      accountScope,
      // The owner's own conversation starts new; otherwise the one the bot closed is carried on.
      reopenBotClosedDays: ownerOwns ? null : BOT_CLOSE_REOPEN_DAYS,
      create: {
        tenantId,
        channel,
        channelAccountId: channelAccountId || undefined,
        customerExternalId: senderId,
        customerName: displayName,
        customerAvatarUrl: avatarUrl || undefined,
        status: "OPEN",
        // The same latch a phone echo sets (outbound-echo.service): every AI
        // entry point reads it. It stays until someone hands the conversation back.
        ...(ownerOwns ? { isHandedOver: true, handledBy: "human" } : {}),
        ...referralFields(referral),
      },
    });
    conversation = opened.conversation;
    openedNow = !!opened.created;
    // Inside this branch TypeScript has narrowed `conversation` to null, so
    // NonNullable<typeof conversation> is never: the id is read through the row shape.
    const openedId = (opened.conversation as { id: string }).id;
    if (opened.reopened) {
      console.log(`[incoming-worker] conv=${openedId} reopened: the bot had closed it and the customer wrote again`);
      publishEvent({ event: "conversation:updated", tenantId, data: { id: openedId, status: "OPEN" } }).catch(() => {});
    }
    if (opened.created && ownerOwns) {
      console.log(`[incoming-worker] owner wrote from the phone within 24h: conv=${openedId} starts human-owned`);
      // In a workspace of one, the owner's (sole-member.ts).
      const { assignSoleMemberOnHandoff } = await import("@chatcenter/shared");
      const soleMember = await assignSoleMemberOnHandoff(tenantId, openedId);
      // The same row object as `conversation` (opened.conversation), so later reads see it.
      if (soleMember) (opened.conversation as { assignedAgentId?: string | null }).assignedAgentId = soleMember;
      // The customer wrote, not the owner: tell the owner it is theirs (conversation.assigned).
      if (soleMember) {
        const { emitAssigned } = await import("../services/notifications-emit");
        emitAssigned({ tenantId, conversationId: openedId, userId: soleMember, customerName: displayName || senderId, channel });
      }
      // The timeline says why the AI is not answering (the phone-takeover divider).
      await prisma.message.create({
        data: {
          tenantId,
          conversationId: openedId,
          channel,
          direction: "INBOUND",
          body: "",
          messageType: "system",
          senderName: "System",
          status: "DELIVERED",
          metadata: { systemEvent: "whatsapp_app_takeover", reason: "owner_wrote_recently" },
        },
      }).catch((err: any) => console.warn("[incoming-worker] takeover divider failed:", err?.message));
    }
  } else {
    const updates: any = {};
    if (displayName && !conversation.customerName) updates.customerName = displayName;
    const convAvatar = avatarUpdate(conversation.customerAvatarUrl);
    if (convAvatar !== undefined) updates.customerAvatarUrl = convAvatar;
    // A referral on an EXISTING conversation means the customer came back
    // through a (possibly different) ad. The newest one wins: "which ad
    // brought them here" is a question about the current visit.
    if (referral) Object.assign(updates, referralFields(referral));
    if (Object.keys(updates).length > 0) {
      await prisma.conversation.update({ where: { id: conversation.id }, data: updates });
    }
    // A conversation whose account was deleted (SET NULL on a number's
    // removal) takes the account this message arrived on: it is the number
    // the customer is writing to now, so the inbox can answer from it
    // (prod GOTCHA 2026-11-14). Guarded on NULL; never moves an attached one.
    if (!conversation.channelAccountId && channelAccountId) {
      const attached = await attachConversationAccount(prisma as any, {
        tenantId, conversationId: conversation.id, channelAccountId,
      }).catch((err: any) => {
        console.warn("[incoming-worker] re-attaching a detached conversation failed:", err?.message);
        return false;
      });
      if (attached) {
        (conversation as any).channelAccountId = channelAccountId;
        console.log(`[incoming-worker] detached conv=${conversation.id} re-attached to account=${channelAccountId}`);
      }
    }
  }

  // Also update Contact avatarUrl if we got one. Target the resolved
  // contact's id so a merged-away row doesn't receive the write (and so
  // avatars keep updating on the surviving target).
  //
  // The name too (2026-10-11): Instagram and Messenger send no name with the
  // message, so the contact was created nameless and the profile's name only
  // ever reached the conversation; the Customers list showed the raw IGSID.
  // Written only while the contact has none, so a name set by hand stays, and
  // the Instagram handle is kept beside it.
  if (savedContact) {
    const data: Record<string, unknown> = {};
    const contactAvatarNext = avatarUpdate(savedContact.avatarUrl);
    if (contactAvatarNext !== undefined) data.avatarUrl = contactAvatarNext;
    if (displayName && !savedContact.displayName) data.displayName = displayName;
    const meta = (savedContact.metadata && typeof savedContact.metadata === "object" ? savedContact.metadata : {}) as Record<string, unknown>;
    let nextMeta: Record<string, unknown> | null = null;
    if (profileUsername && meta.instagramUsername !== profileUsername) nextMeta = { ...meta, instagramUsername: profileUsername };
    if (avatarChecked && !avatarUrl) nextMeta = { ...(nextMeta ?? meta), avatarCheckedAt: new Date().toISOString() };
    if (nextMeta) data.metadata = nextMeta;
    if (Object.keys(data).length > 0) {
      await prisma.contact.update({ where: { id: savedContact.id }, data });
    }
    // A contact that just got its first name may be someone already known on
    // another channel: suggested to a person, never linked on a name alone
    // (shared lib/identity-links). Best-effort.
    if (typeof data.displayName === "string") {
      await suggestBySameName({ tenantId, contactId: savedContact.id, displayName: data.displayName, channel })
        .catch((err) => console.warn("[incoming-worker] same-name suggestion failed:", (err as Error)?.message));
    }
  }

  // Resolve media URL (download WhatsApp media, pass through Messenger/Instagram URLs)
  let resolvedMediaUrl: string | undefined;
  let resolvedFileName: string | undefined;
  // Set when the attachment was announced but could not be fetched. Persisted
  // on the message so the inbox can say the file did not arrive, instead of
  // rendering a bare "[Document]" that looks like the customer sent the word.
  let mediaError: string | undefined;
  // metadata.media (2026-10-09). On a failed download it still records what
  // was declared, so the inbox can name the file that did not arrive.
  let media: MediaFacts | undefined;
  if (rawMediaUrl) {
    if (channel === "WHATSAPP") {
      // WhatsApp gives us a media ID, not a URL - resolve and download it
      const channelAccount = await prisma.channelAccount.findUnique({ where: { id: channelAccountId } });
      const creds = channelAccount?.credentials;
      const decrypted = typeof creds === "string" ? decryptCredentials(creds) : (creds as any);
      if (decrypted?.accessToken) {
        const resolved = await resolveWhatsAppMedia(rawMediaUrl, decrypted.accessToken, messageType, {
          fileName: senderFileName,
          mimeType: senderMimeType,
        });
        if (resolved) {
          resolvedMediaUrl = resolved.localUrl;
          // The name the AGENT sees. The file on disk keeps its UUID.
          resolvedFileName = resolved.displayName;
          media = resolved.media;
        } else {
          // Meta expires media after a few days and the id is the only handle
          // on it, so a download failure here is permanent for that file. A
          // STORAGE failure is not permanent at all - it is an operator fix -
          // and the two must not be recorded as the same thing.
          mediaError = takeLastMediaFailure();
          console.warn(`[incoming-worker] media ${rawMediaUrl} (${messageType}) unavailable (${mediaError}) for conv of ${senderId}`);
        }
      } else {
        mediaError = "no_channel_token";
      }
      media ??= mediaFacts({ declaredMime: senderMimeType, senderFileName });
    } else {
      // Messenger/Instagram: saved into uploads now, before Meta's link expires (B0.1, 2026-12-14). On any failure the
      // CDN link stays, as before, with the CDN's own facts (one HEAD).
      const saved = await downloadMetaMedia(rawMediaUrl, messageType, { fileName: senderFileName, mimeType: senderMimeType, at: new Date(normalizedMessage.timestamp ?? Date.now()) });
      media = saved.media;
      if (saved.ok) {
        resolvedMediaUrl = saved.localUrl;
        resolvedFileName = saved.displayName;
      } else {
        resolvedMediaUrl = rawMediaUrl;
        resolvedFileName = senderFileName;
        if (saved.reason !== "not_meta") console.warn(`[incoming-worker] ${channel} ${messageType} kept as a CDN link (${saved.reason})`);
      }
    }
    // No sender name: a readable default, for the facts and the bubble alike.
    if (media && !media.originalName) {
      const storedExt = resolvedMediaUrl?.startsWith(UPLOADS_BASE_URL) ? path.extname(resolvedMediaUrl) : "";
      const name = defaultMediaName(messageType, storedExt || extFromMime(media.mimeType), new Date(normalizedMessage.timestamp ?? Date.now()));
      media = { ...media, originalName: name };
      if (!sanitizeDisplayName(senderFileName ?? undefined)) resolvedFileName = name;
    }
  }

  // What an Instagram DM refers to (B1.2): its media saved now; an image becomes the row's media too, so the AI's
  // turn sees the story or post the customer is talking about (reply-engine v3 images).
  const igContext = channel === "INSTAGRAM" && (producerMetadata as any)?.igContext
    ? await storeIgContext((producerMetadata as any).igContext, new Date(normalizedMessage.timestamp ?? Date.now()), {}, { tenantId, channelAccountId: channelAccountId ?? null })
    : null;
  if (igContext?.mediaUrl && igContext.mediaType === "image" && !resolvedMediaUrl) resolvedMediaUrl = igContext.mediaUrl;

  // Create message record with channel metadata
  // ── Quoted reply ──
  //
  // Scoped to THIS conversation, not the whole tenant. `externalMessageId` is
  // globally unique at the provider so a tenant-wide lookup would find the same
  // row, but scoping it means a corrupt or spoofed id can never attach a reply
  // to another customer's message - and it is the query the index is built for.
  //
  // A miss is normal and not an error: customers quote messages from before
  // GOTCHA was connected, and messages that were deleted. The external id is
  // kept either way so the bubble can still say a reply happened.
  let replyToMessageId: string | undefined;
  if (replyToExternalId) {
    const quoted = await prisma.message.findFirst({
      where: { tenantId, conversationId: conversation.id, externalMessageId: replyToExternalId },
      select: { id: true },
    });
    replyToMessageId = quoted?.id;
  }

  // A reaction or a delete whose message is not stored here (it predates GOTCHA): dispatch() applied what it could and
  // sent the rest on. Its row is the thin line in the thread, and nothing answers it (support gap 5, 2026-12-08: it
  // reached message_received automations and the AI as "[reaction message]").
  const unappliedEvent = normalizedMessage?.messageEvent ?? null;
  const message = await prisma.message.create({
    data: {
      tenantId,
      conversationId: conversation.id,
      channel,
      externalMessageId,
      direction: "INBOUND",
      replyToExternalId,
      replyToMessageId,
      body,
      messageType,
      senderName: displayName || senderDisplayName,
      status: "DELIVERED",
      // Producer-supplied metadata (already sanitized at the edge) merges
      // under the interactive reply so a channel can attach its own
      // context - e.g. the Shopify storefront page a visitor asked from.
      metadata:
        interactiveReply || producerMetadata || mediaError || media || unappliedEvent
          ? {
              ...(producerMetadata ?? {}),
              // Our own link in place of Meta's expiring one (never stored).
              ...(igContext ? { igContext } : (producerMetadata as any)?.igContext ? { igContext: undefined } : {}),
              // A reaction or a delete naming a message not stored here (the thin line): what it names, as on echoes.
              ...(unappliedEvent ? { messageEvent: unappliedEvent } : {}),
              ...(interactiveReply ? { interactiveReply } : {}),
              // Why the attachment is not here. The bubble reads this to
              // explain itself rather than showing an empty "[Document]".
              ...(mediaError ? { mediaError } : {}),
              ...(media ? { media } : {}),
            }
          : undefined,
      mediaUrl: resolvedMediaUrl,
      fileName: resolvedFileName,
    },
  });

  // "Continue on WhatsApp" from the website widget: the first message carries
  // a code; link the two conversations before anything answers, so the bot
  // already has the website chat as context. Never costs the message.
  if (channel === "WHATSAPP") {
    try {
      const { linkWebsiteHandoff } = await import("../services/whatsapp-handoff-link.service");
      const linked = await linkWebsiteHandoff({
        tenantId,
        channelAccountId,
        whatsappConversationId: conversation.id,
        whatsappContact: savedContact ? { id: savedContact.id, personId: (savedContact as any).personId ?? null } : null,
        body,
        // The divider is dated just before this message (one thread, 2026-11-22).
        whatsappMessageAt: message.createdAt,
        // "Leave your number" (W2): the template's button carries the code, and a template sent to
        // this number waits for its first message.
        buttonPayload: interactiveReply?.payload ?? null,
        senderId,
      });
      if (linked.linked) console.log(linked.websiteConversationId
        ? `[incoming] website chat ${linked.websiteConversationId} continued on WhatsApp ${conversation.id} (identity ${linked.identity})`
        : `[incoming] WhatsApp ${conversation.id} started from the website's WhatsApp widget`);
    } catch (err: any) {
      console.warn("[incoming] website handoff link failed (message kept):", err?.message);
    }
  }

  // The relevance label BEFORE anything acts (2026-11-22): a conversation
  // labelled personal, notice, marketing, auto_reply or internal, or marked
  // personal by a person, gets no automation, no push, no routing and no AI.
  // A first inbound is labelled now (at most 3 s); a timeout or an error goes
  // on as before (services/relevance-inline.service.ts).
  const { relevanceBeforeDispatch } = await import("../services/relevance-inline.service");
  const labelling = relevanceBeforeDispatch(tenantId, conversation as any, { newConversation: openedNow });
  // Reply engine v3 queue path, existing conversation: the label does not hold up the turn. A new
  // conversation waits for it in full, as today (services/v3-relevance.ts).
  const relevance = v3QueueEnabled(tenantId)
    ? await (await import("../services/v3-relevance")).dispatchRelevance(conversation.id, labelling, { queuePath: true, newConversation: !!openedNow })
    : await labelling;
  const hidden = relevance.hidden;

  // Contact.lastInteractionAt - the column the customer list sorts and filters
  // on, which until now had exactly ONE writer: the merge carry-forward at
  // identity.ts:172, computing max(existing, existing). Nothing ever
  // initialised it, so merging two nulls yielded null and the column was
  // permanently empty - taking inactiveDays, lastInteractionBefore/After and
  // lastSeenAfter down with it.
  //
  // Written HERE, after the message is persisted, because there is nothing to
  // extend: the inbound path only READS the contact (resolveContactByChannelId
  // at the top of this function), the one contact.update on this path is
  // conditional on an avatar arriving, and Message has no relation to Contact
  // to fold a nested write into. This is an added round trip, honestly named.
  //
  // Three properties, each deliberate:
  //   updateMany, not update - a row merged away or deleted mid-flight no-ops
  //     instead of throwing P2025.
  //   not awaited, error caught - an inbound message that arrives and is NOT
  //     STORED because a sort-order timestamp threw is a catastrophic trade.
  //     Nothing here may fail the message.
  //   guarded on savedContact - most senders have no Contact row at all
  //     (contacts are created only when a message contains an email or phone),
  //     so this costs nothing for the majority.
  //
  // lastSeenAt is deliberately NOT set. On every other model in this codebase
  // it means "when a system last observed this row" - on CustomerProfile it is
  // stamped with new Date() on every pipeline pass. Making Contact.lastSeenAt
  // mean customer activity would give one name two meanings to buy a sort
  // order. Sort on lastInteractionAt instead.
  if (savedContact) {
    void prisma.contact
      .updateMany({ where: { id: savedContact.id, tenantId }, data: { lastInteractionAt: new Date() } })
      .catch((err: any) =>
        console.warn("[incoming] lastInteractionAt update failed:", err?.message ?? err),
      );
  }

  // First-inbound language detection - populates Conversation.detectedLocale
  // once per thread. Drives suggested-reply language so drafts match the
  // customer regardless of the agent's system-language setting. Idempotent
  // and fire-and-forget; subsequent inbounds short-circuit at the read.
  void (async () => {
    try {
      // A placeholder ("[unsupported message]") is not the customer's language.
      if ((producerMetadata as any)?.unsupported) return;
      const { recordDetectedLocaleIfMissing } = await import("../services/locale-detect.service");
      await recordDetectedLocaleIfMissing({
        conversationId: conversation.id,
        text: body || "",
      });
    } catch (err) {
      console.warn("[incoming] locale-detect hook threw:", (err as { message?: string })?.message ?? err);
    }
  })();

  // Universal identity-link hook - fires on every persisted INBOUND so the
  // same email/phone bridging works for AI bot, FlowCanvas, AND human-handled
  // chats (co-pilot mode). The conversation service owns idempotency, so a
  // duplicate fire from the flow-executor's Collect-Input call is a no-op.
  if (hidden) logHiddenSkip("identity_link", conversation.id);
  else console.log(`[incoming] identity-link hook firing for msg=${message.id} chars=${(body || "").length}`);
  if (!hidden) void (async () => {
    try {
      const { tryLinkIdentifierFromInbound } = await import("../services/identity-link.service");
      await tryLinkIdentifierFromInbound({
        tenantId,
        conversationId: conversation.id,
        text: body || "",
        messageId: message.id,
        reason: "inbound message",
      });
    } catch (err: any) {
      console.warn("[incoming] identity-link hook failed:", err?.message);
    }
  })();

  // The 2-minute relevance job is enqueued by relevanceBeforeDispatch above (every inbound, as since 2026-11-17).

  // Update conversation timestamp
  await prisma.conversation.update({
    where: { id: conversation.id },
    data: { lastMessageAt: new Date() },
  });

  // Publish real-time events with channel info
  await publishEvent({
    event: "message:new",
    tenantId,
    data: { message, conversationId: conversation.id, channel },
  });
  await publishEvent({
    event: "conversation:updated",
    tenantId,
    data: { ...conversation, channel },
  });

  // Track analytics
  await analyticsQueue.add("message-received", {
    tenantId,
    event: "message_received",
    data: { conversationId: conversation.id, messageId: message.id, channel },
    timestamp: new Date().toISOString(),
  });

  // The assignee's phone hears every customer message in a conversation a
  // person owns (mobile push, 2026-11-03). Before the opt-out intercept on
  // purpose: a "STOP" is still the customer writing to them. Never while the
  // bot handles it - the same test as the bot branch below (no assignee, or
  // handledBy is the bot's) - and fire-and-forget like the analytics above.
  if (hidden) logHiddenSkip("inbound_push", conversation.id);
  let announced = hidden || unappliedEvent ? true : emitInboundMessage({
    tenantId,
    conversation: conversation as any,
    messageId: message.id,
    body,
    messageType,
    channel,
    customerName: conversation.customerName || displayName || senderDisplayName || null,
  });
  // The same message once routing has run and NO bot answers it (no AI
  // employee, no flow, routing ended with a person or the team): a brand-new
  // conversation is not person-owned yet at the emit above, so without this its
  // FIRST message never reached a phone (prod GOTCHA App Review, 2026-11-16).
  // Once per message; never while a bot or a parked flow holds it.
  const announceConvId = conversation.id;
  const announceFallback = conversation;
  const announceNoBotAnswers = async () => {
    if (announced) return;
    // A hidden conversation: no team push (the assignee push above is skipped the same way).
    const fresh = (await prisma.conversation.findFirst({ where: { id: announceConvId, tenantId } }).catch(() => null)) ?? announceFallback;
    announced = emitInboundMessage({
      tenantId,
      conversation: fresh as any,
      messageId: message.id,
      body,
      messageType,
      channel,
      customerName: (fresh as any).customerName || displayName || senderDisplayName || null,
      noBotAnswers: true,
    });
  };

  // A "הסר" / "STOP" reply opts the customer out of marketing on this channel
  // (marketing works by opt-out: the customer's one control, so it is checked
  // before anything can answer, whoever owns the conversation). Its
  // confirmation is the only reply this message gets.
  {
    const { interceptOptOutReply } = await import("../services/marketing-optout.service");
    const handled = await interceptOptOutReply({
      tenantId, contactId: savedContact?.id ?? "", channel, conversationId: conversation.id,
      channelAccountId, recipientExternalId: senderId, messageId: message.id, messageType, body,
      // Hidden: the opt-out is still recorded, the confirmation is not sent.
      silent: hidden,
    });
    if (handled) return;
  }

  // A message WhatsApp could not deliver (no content, only a placeholder body):
  // never the AI's input. The customer is asked once to resend it as text,
  // while no person owns the conversation. See undeliverable-message.service.
  if (hidden) logHiddenSkip("undeliverable_ask", conversation.id);
  else {
    const { handleUndeliverable } = await import("../services/undeliverable-message.service");
    const handled = await handleUndeliverable({
      tenantId, conversationId: conversation.id, channel, channelAccountId,
      recipientExternalId: senderId, metadata: producerMetadata,
      detectedLocale: (conversation as any).detectedLocale ?? null,
      humanOwned: !!(conversation.assignedAgentId || conversation.isHandedOver || (conversation as any).handledBy === "human"),
      conversation: { ...(conversation as any), tenantId, channel },
    });
    if (handled) return;
  }

  // No automatic "unsupported media" reply (2026-10-09). The only type that
  // triggered it was a shared location, which is not unsupported: it reaches
  // the AI as "[Shared location: ...]" with its details in metadata. Anything
  // the AI or a person cannot use is theirs to answer, in the workspace's
  // language, never a fixed English line.

  // A hidden conversation (relevance-hidden.ts): no automation, no flow, no
  // routing or auto-assignment, no AI. The message is stored and shown in the
  // inbox's "not relevant" view; that is all.
  if (hidden) {
    logHiddenSkip("responders", conversation.id);
    return;
  }
  // The thin line (unappliedEvent above): stored and shown, never answered: no automation, routing, flow or AI.
  if (unappliedEvent) {
    console.log(`[incoming] conv=${conversation.id}: a ${unappliedEvent.kind} on a message not stored here, kept as a line, nothing answers it`);
    return;
  }

  // Process bot if no agent assigned
  if (!conversation.assignedAgentId && !conversation.isHandedOver) {
    try {
      // Automations (Studio > Automations) first. A run parked on this
      // conversation takes the reply; otherwise live message automations fire.
      // One responder per inbound: when one of them answered, nothing else
      // (AI employee, playbook) answers this message too. They never run while
      // a person owns the conversation (this whole block is skipped then).
      // The second and later rows of one split Instagram/Messenger DM (a text and its photos): a run or a playbook
      // flow parked here already took the first row as its answer, so the rest are stored and shown, never read as
      // the answer to its NEXT question (Backend-Team 2026-12-14).
      const parkedFlow = !!(conversation as any).automationRunId || (!!(conversation as any).chatbotNodeId && (conversation as any).handledBy === "flow");
      if (parkedFlow && (channel === "INSTAGRAM" || channel === "MESSENGER") && isSplitContinuation(externalMessageId)) {
        console.log(`[incoming] conv=${conversation.id}: an extra attachment of one DM while a flow waits, stored only`);
        return;
      }
      const { automationsForInbound, automationAnsweredBefore } = await import("../services/automation-runner.service");
      const answeredByAutomation = await automationsForInbound({
        tenantId,
        conversation: conversation as any,
        messageId: message.id,
        message: body,
        channel: channel.toLowerCase(),
        replyPayload: interactiveReply?.payload ?? null,
        contactId: savedContact?.id ?? null,
        storyMention: ((producerMetadata as any)?.storyMention as { url: string | null } | undefined) ?? null,
      });
      if (answeredByAutomation) return;
      // An automation may have moved ownership while it ran (hand to AI,
      // assign); the branches below read the current row.
      conversation = (await prisma.conversation.findFirst({ where: { id: conversation.id, tenantId } })) ?? conversation;
      if (conversation.assignedAgentId || conversation.isHandedOver) {
        // An automation gave it to a person or the team: they hear this message.
        await announceNoBotAnswers();
        return;
      }

      // Department / role picker override (deterministic safety net).
      // When the customer taps a department-picker button ("מכירה" / "שירות"),
      // route by ROLE to an ACTIVE matching employee + set the department,
      // regardless of how the flow canvas wired the button edges. This prevents
      // a mis-wired quick-reply node (e.g. both buttons pointing at the same
      // route_target) from handing a sales lead to the support employee. Only
      // fires on recognized picker payloads; ordinary quick-replies / text fall
      // through to the normal routing path below unchanged.
      //
      // AND only when no flow is mid-execution. A parked `chatbotNodeId` means
      // an authored flow is waiting on exactly this reply, and that flow is
      // authoritative - the picker is a fallback for conversations nothing is
      // driving, not a competing routing engine. `applyDepartmentPickerReply`
      // re-checks this itself; the condition is repeated here so the common
      // case does not even reach it.
      if (interactiveReply?.payload && !(conversation as any).chatbotNodeId) {
        const { applyDepartmentPickerReply } = await import("../services/department-routing.service");
        const picked = await applyDepartmentPickerReply({
          tenantId,
          conversationId: conversation.id,
          payload: interactiveReply.payload,
          activeFlowCursor: (conversation as any).chatbotNodeId ?? null,
        });
        if (picked.handled && picked.assignedAiAgentId) {
          const { processAIBot } = await import("../services/ai-bot.service");
          const took = await processAIBot(tenantId, conversation.id, body, picked.assignedAiAgentId, null, message.id);
          if (!took) await announceNoBotAnswers();
          return;
        }
      }

      // The playbook routes the conversation's first message - or, while it
      // is still unowned, the first one after replies that were not an answer
      // (an automation's, or the system's: an opt-out confirmation, the
      // unsupported-media notice). See first-unanswered.service.
      const { isFirstUnanswered } = await import("../services/first-unanswered.service");
      const firstUnanswered = await isFirstUnanswered(tenantId, conversation as any, automationAnsweredBefore);
      if (firstUnanswered && !conversation.departmentId) {
        // New conversation - route via playbook rules
        const { routeConversation } = await import("../services/routing.service");
        const routing = await routeConversation(tenantId, conversation.id, body, channel);

        if (routing.handledByAI) {
          // AI agent or chatbot flow handled it inside routeConversation
          return;
        }
        if (routing.departmentId) {
          // Routed to department, conversation is WAITING for human
          await announceNoBotAnswers();
          return;
        }
        // No rule matched - conversation stays in inbox for manual pickup
      } else if (
        (conversation as any).handledBy === "ai_agent" ||
        (conversation as any).handledBy === "awaiting_approval"
      ) {
        // Ongoing AI conversation - continue processing with AI bot.
        // We keep the bot driving even while a HITL approval is still
        // pending: the AI service surfaces the pending approval to the
        // model and drops integration_* tools for that turn so the bot
        // can chat freely without re-firing the gated action and creating
        // duplicate ApprovalRequest rows. Dedupe in the dispatcher is the
        // belt-and-suspenders second line of defense.
        const { processAIBot } = await import("../services/ai-bot.service");
        const took = await processAIBot(tenantId, conversation.id, body, null, null, message.id);
        // The AI did not take it (its routing automation was turned off, the
        // employee is gone): the message waits for a person, who hears it.
        if (!took) await announceNoBotAnswers();
        return;
      } else if ((conversation as any).chatbotNodeId) {
        // Main FlowCanvas paused at Collect Input / Quick Reply.
        // First gate: 24h comment→DM bridge. If the bridge expired, Meta
        // blocks further DMs - close the conversation, drop chatbot state,
        // do NOT send anything back. The inbound is dropped on the floor.
        const expiresAt = (conversation as any).flowExpiresAt as Date | null;
        if (expiresAt && expiresAt.getTime() < Date.now()) {
          console.log(
            `[incoming] flow_expired conversation=${conversation.id} expired_at=${expiresAt.toISOString()}`,
          );
          await prisma.conversation.update({
            where: { id: conversation.id },
            data: {
              status: "CLOSED" as any,
              chatbotNodeId: null,
              chatbotFlowId: null,
              flowExpiresAt: null,
              closedAt: new Date(),
            },
          });
          return;
        }
        // Within window - resume the graph walker. Clear the bridge marker:
        // once the user replied, the conversation is a normal DM and isn't
        // governed by the comment-DM expiry anymore.
        if (expiresAt) {
          await prisma.conversation.update({
            where: { id: conversation.id },
            data: { flowExpiresAt: null },
          });
        }
        const { executeMainFlow, executeSubFlow } = await import("../services/flow-executor.service");
        // A sub-flow parked here resumes in THAT flow. Resuming the main
        // canvas with a node id it does not have restarted it from its entry.
        if ((conversation as any).chatbotFlowId) {
          await executeSubFlow({
            tenantId,
            conversationId: conversation.id,
            message: body,
            channel: channel.toLowerCase(),
            flowId: (conversation as any).chatbotFlowId,
            resumeNodeId: (conversation as any).chatbotNodeId,
            replyPayload: interactiveReply?.payload ?? null,
          });
          return;
        }
        await executeMainFlow({
          tenantId,
          conversationId: conversation.id,
          message: body,
          channel: channel.toLowerCase(),
          resumeNodeId: (conversation as any).chatbotNodeId,
          // `body` is the button's TITLE for an interactive reply (the webhook
          // sets it from `interactiveReply.title`), while a quick-reply edge is
          // keyed on the reply's PAYLOAD. Passing the payload is what lets the
          // resume pick the branch the customer actually tapped.
          replyPayload: interactiveReply?.payload ?? null,
        });
        return;
      }
      // Nothing answers this message (no rule matched, routing ended with a
      // person, or a later message in a conversation nobody has taken).
      await announceNoBotAnswers();
    } catch (err) {
      console.error("Bot processing error:", err);
    }
  }
}

/**
 * Generic inbound-webhook handler. The webhook service authenticates the call,
 * resolves the WebhookTrigger by its URL token, and enqueues this job carrying
 * the raw JSON body. Here we run the linked workflow context-free: no
 * conversation, no customer - the payload is injected as flow variables under
 * `body` (n8n style), readable as `{{body.<field>}}` in downstream nodes.
 */
async function processWebhookTrigger(job: Job<WebhookTriggerJob>): Promise<void> {
  const { tenantId, workflowId, triggerId, payload, targetMode } = job.data;

  // Mirror the message path's tenant gate - don't run flows for suspended /
  // inactive tenants.
  const tenant = await prisma.tenant.findUnique({
    where: { id: tenantId },
    select: { status: true },
  });
  if (!tenant || tenant.status !== "ACTIVE") {
    console.log(`[incoming-worker] Skipping webhook trigger for non-active tenant ${tenantId} (status: ${tenant?.status})`);
    return;
  }

  // An automation with a webhook trigger: same walk, plus a run in its log.
  // The job id is the event: BullMQ's own retries of this job run it once.
  if (targetMode !== "connected") {
    const flow = await prisma.chatbotFlow.findFirst({ where: { id: workflowId, tenantId }, select: { triggerType: true } });
    if (flow?.triggerType) {
      const { runContextFree } = await import("../services/automation-runner.service");
      const r = await runContextFree({ tenantId, flowId: workflowId, triggerType: "webhook", eventKey: `hook:${job.id}`, payload });
      console.log(`[incoming-worker] webhook-trigger automation=${workflowId} run=${r?.id ?? "duplicate"} status=${r?.status ?? "-"}`);
      return;
    }
  }

  const { executeWebhookFlow } = await import("../services/flow-executor.service");
  const mode = targetMode === "connected" ? "connected" : "flow";
  const result = await executeWebhookFlow({ tenantId, workflowId, payload, targetMode: mode });
  console.log(
    `[incoming-worker] webhook-trigger flow=${workflowId} trigger=${triggerId} mode=${mode} ` +
      `executed=${result.executed} halted=${result.halted} reason=${result.reason ?? "-"} steps=${result.trace.length}`,
  );
}

/** Automation events that do not come with an inbound message (tag added). */
async function processAutomationEvent(job: Job<AutomationEventJob>): Promise<void> {
  const ev = job.data;
  const tenant = await prisma.tenant.findUnique({ where: { id: ev.tenantId }, select: { status: true } });
  if (!tenant || tenant.status !== "ACTIVE") return;
  if (ev.type === "tag_added" && ev.contactId && ev.tag) {
    const { runTagAdded } = await import("../services/automation-runner.service");
    const r = await runTagAdded({ tenantId: ev.tenantId, contactId: ev.contactId, tag: ev.tag, eventKey: ev.eventKey });
    console.log(`[incoming-worker] automation-event tag_added contact=${ev.contactId} runs=${r.runs.length}`);
  }
  if ((ev.type === "call_missed" || ev.type === "call_answered") && typeof ev.payload?.sessionId === "string") {
    const { onCallEvent } = await import("../services/call-automation.service");
    const r = await onCallEvent({ tenantId: ev.tenantId, type: ev.type, sessionId: ev.payload.sessionId });
    console.log(`[incoming-worker] automation-event ${ev.type} session=${ev.payload.sessionId} outcome=${r.outcome}`);
  }
}

/** A reaction or a revoke, applied to the message it names; false when that message is not stored (or the apply failed). */
async function applyEvent(tenantId: string, event: NonNullable<IncomingMessageJob["normalizedMessage"]["messageEvent"]>, direction: "INBOUND" | "OUTBOUND", at: string | undefined): Promise<boolean> {
  const { applyMessageEvent } = await import("../services/message-event.service");
  const when = at && !Number.isNaN(Date.parse(at)) ? new Date(at).toISOString() : new Date().toISOString();
  return applyMessageEvent({ tenantId, event, direction, at: when }).catch((err: any) => {
    console.warn(`[message-event] ${event.kind} tenant=${tenantId} not applied: ${String(err?.message ?? err).slice(0, 160)}`);
    return false;
  });
}

// Dispatcher: same queue, multiple job names. Keeps DM, comment-trigger, and
// webhook-trigger processing in one worker process - same Redis connection,
// same DLQ, same concurrency budget - but each job kind has its own handler.
// Exported for unit tests that exercise the job-name routing without standing
// up a real BullMQ worker.
export async function dispatch(job: Job<IncomingMessageJob | IncomingCommentJob | WebhookTriggerJob | OutboundEchoJob | HistoricalImportChunkJob>): Promise<void> {
  // A manager's Approve / Reject on GOTCHA's own WhatsApp number (2026-11-02):
  // no workspace channel received it, so it is only ever an approval reply.
  if (job.name === "platform-approval-reply") {
    const { payload, senderId } = (job.data ?? {}) as { payload?: string; senderId?: string };
    if (payload && senderId) await handleApprovalButtonReply(payload, senderId, { viaPlatform: true });
    return;
  }
  if (job.name === "process-comment") {
    await processCommentTrigger(job as Job<IncomingCommentJob>);
    return;
  }
  // A person approved a comment judge proposal (P4 phase 2): acted on once, never retried (a resend would be worse).
  if (job.name === "comment-judge-approve") {
    const { resumeJudgedComment } = await import("../services/comment-trigger.service");
    const d = (job.data ?? {}) as { tenantId?: string; runId?: string; nodeId?: string; by?: string };
    if (d.tenantId && d.runId && d.nodeId) await resumeJudgedComment({ tenantId: d.tenantId, runId: d.runId, nodeId: d.nodeId, by: String(d.by ?? "") });
    return;
  }
  if (job.name === "process-echo") {
    // A reaction or a delete from the Business App names an earlier message: applied to it, no row (support gap 5).
    const ev = (job.data as OutboundEchoJob)?.echo?.messageEvent;
    if (ev && (await applyEvent((job.data as OutboundEchoJob).tenantId, ev, "OUTBOUND", (job.data as OutboundEchoJob).echo.timestamp))) return;
    // A message the BUSINESS sent from the WhatsApp Business app. OUTBOUND,
    // and it takes the conversation away from the AI - never the inbound path.
    const { processOutboundEcho } = await import("../services/outbound-echo.service");
    await processOutboundEcho(job as Job<OutboundEchoJob>);
    return;
  }
  if (job.name === "webhook-trigger") {
    await processWebhookTrigger(job as Job<WebhookTriggerJob>);
    return;
  }
  if (job.name === "cart-event") {
    const { onCartEvent } = await import("../services/cart.service");
    await onCartEvent((job as any).data);
    return;
  }
  if (job.name === "cart-check") {
    const { onCartCheck } = await import("../services/cart.service");
    const r = await onCartCheck((job as any).data);
    console.log(`[incoming-worker] cart-check checkout=${(job as any).data?.checkoutId} outcome=${r.outcome}`);
    return;
  }
  if (job.name === "order-event") {
    const { onOrderEvent } = await import("../services/order.service");
    const r = await onOrderEvent((job as any).data);
    console.log(`[incoming-worker] order-event order=${(job as any).data?.orderId} status=${(job as any).data?.status} outcome=${r.outcome}`);
    return;
  }
  if (job.name === "automation-event") {
    await processAutomationEvent(job as unknown as Job<AutomationEventJob>);
    return;
  }
  if (job.name === "process-history") {
    // A batch of the business's PAST conversations. Data import only: the
    // handler writes rows and never reaches the bot, the router or a flow.
    // This early return is what guarantees history can never fall through to
    // `processIncomingMessage` below.
    const { processHistoricalChunk } = await import("../services/historical-import.service");
    await processHistoricalChunk(job as Job<HistoricalImportChunkJob>);
    return;
  }
  // Default ("process") - DM / message path. Claimed first: a second delivery
  // of the same message is dropped here, before any contact, conversation,
  // notification or AI turn (services/inbound-dedupe.ts).
  const data = job.data as IncomingMessageJob;
  // A reaction or a delete names an earlier message: applied to it, and nothing else happens (no row, no unread, no
  // AI, no automation; support gap 5). Not stored here: today's row below, so nothing is lost.
  const ev = data.normalizedMessage?.messageEvent;
  if (ev && (await applyEvent(data.tenantId, ev, "INBOUND", data.normalizedMessage.timestamp))) return;
  const claimArgs = { tenantId: data.tenantId, channel: data.channel, externalMessageId: data.normalizedMessage?.externalMessageId };
  const claim = await claimInboundMessage(claimArgs);
  if (claim === "duplicate") {
    console.log(`[incoming-worker] duplicate delivery dropped channel=${data.channel} tenant=${data.tenantId} mid=...${String(claimArgs.externalMessageId).slice(-12)}`);
    return;
  }
  // Reply engine v3 queue path: the inbound is "in flight" until it reaches the turn queue or is dropped, so
  // a turn about to start waits for it (lib/v3-turn markInboundInflight). Never blocks the inbound.
  const inflight = v3QueueEnabled(data.tenantId) && data.normalizedMessage?.senderId && data.normalizedMessage?.externalMessageId
    ? { key: v3InflightKey(data.tenantId, data.channelAccountId, data.normalizedMessage.senderId), member: String(data.normalizedMessage.externalMessageId) }
    : null;
  if (inflight) await markInboundInflight(inflight.key, inflight.member).catch(() => undefined);
  // The rest of one provider message split into rows (an Instagram/Messenger DM with photos): in flight from now, so
  // a turn started by this row waits for them (Backend-Team 2026-12-14: a "?"-ended text did not coalesce, and a turn
  // that already called a tool would answer the photos in a second reply). Each row's own job clears its own member;
  // the queue is FIFO, so a sibling is never done before this row starts, and the TTL covers a crashed job.
  const siblings = inflight ? inflightMembers(data.normalizedMessage).slice(1) : [];
  for (const id of siblings) await markInboundInflight(inflight!.key, id).catch(() => undefined);
  try {
    await processIncomingMessage(job as Job<IncomingMessageJob>);
  } catch (err) {
    if (claim === "claimed") await releaseInboundClaim(claimArgs);
    throw err;
  } finally {
    if (inflight) await clearInboundInflight(inflight.key, inflight.member).catch(() => undefined);
  }
}

let worker: any;
export function startIncomingWorker() {
  worker = createWorker<IncomingMessageJob | IncomingCommentJob | WebhookTriggerJob | OutboundEchoJob | HistoricalImportChunkJob>("incoming-messages", dispatch, 3);
  console.log("[incoming-worker] Incoming message worker started (handles: process, process-comment, process-echo, webhook-trigger, process-history)");
  return worker;
}
