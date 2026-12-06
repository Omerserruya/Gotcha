/**
 * The customer's images of this turn, for the model to see (2026-11-27, Omer's batch item D: a mixer photo to identify
 * the model and fit a surface, a product photo to see a defect).
 *
 * An inbound attachment is stored by the incoming worker as "/api/uploads/<uuid>.<ext>" on the uploads volume, which
 * only the conversation service serves. The ai service signs a short-lived link for that message (the same signature
 * the conversation service's public media route checks), reads the bytes over the internal network and hands them to
 * the model inline. An Instagram or Messenger CDN link is read the same way (providerCdn); any other https link goes to
 * the model as it is. The bytes decide the type (sniffImage). Never throws: an image that could not be read is reported
 * with its reason (turnImages().failed) and the turn goes on without it.
 */
import { signMediaUrl, signedMediaPath, storedUploadName } from "@chatcenter/shared/src/lib/media-url";

export const MAX_TURN_IMAGES = 3;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const IMAGE_FETCH_MS = 4000;

export interface TurnMediaRow { id: string; messageType?: string | null; mediaUrl?: string | null; mimeType?: string | null }
export interface ImageDeps { fetch?: typeof fetch; conversationUrl?: string }

const IMAGE_EXT = /\.(?:jpe?g|png|gif|webp|heic|heif)$/i;

export function isImageRow(m: TurnMediaRow): boolean {
  if (!m?.mediaUrl) return false;
  const t = String(m.messageType ?? "").toLowerCase();
  if (t === "image" || t === "sticker") return true;
  if (String(m.mimeType ?? "").toLowerCase().startsWith("image/")) return true;
  return t !== "video" && t !== "audio" && t !== "document" && IMAGE_EXT.test(String(m.mediaUrl).split("?")[0]);
}

export type ImagePart = { type: "image_url"; image_url: { url: string; detail: "low" | "auto" } };
/** Why an image did not reach the model: logged and traced, never silent (2026-11-30, Alea). */
export type ImageMiss = "no_signature" | "status" | "not_image" | "unsupported_format" | "too_large" | "empty" | "fetch_failed" | "not_fetchable";
export interface TurnImages { parts: ImagePart[]; attached: string[]; failed: Array<{ id: string; reason: ImageMiss; detail?: string }> }

/** The image parts (OpenAI chat "image_url" parts) for these messages, oldest first, at most MAX_TURN_IMAGES. */
export async function turnImageParts(tenantId: string, rows: TurnMediaRow[], deps: ImageDeps = {}): Promise<ImagePart[]> {
  return (await turnImages(tenantId, rows, deps)).parts;
}

/** The same, with which messages were attached and why each other one was not. */
export async function turnImages(tenantId: string, rows: TurnMediaRow[], deps: ImageDeps = {}): Promise<TurnImages> {
  const out: TurnImages = { parts: [], attached: [], failed: [] };
  for (const m of (rows ?? []).filter(isImageRow).slice(-MAX_TURN_IMAGES)) {
    const got = await imageUrlFor(tenantId, m, deps).catch((e: any): Miss => ({ reason: "fetch_failed", detail: String(e?.name ?? e?.message ?? "").slice(0, 40) }));
    if ("url" in got) { out.parts.push({ type: "image_url", image_url: { url: got.url, detail: "auto" } }); out.attached.push(m.id); }
    else out.failed.push({ id: m.id, reason: got.reason, ...(got.detail ? { detail: got.detail } : {}) });
  }
  return out;
}

type Miss = { reason: ImageMiss; detail?: string };

/**
 * The provider CDNs Instagram and Messenger attachments are served from. Read by this service like an upload (2026-11-30:
 * a link the model's provider fetched itself could have expired, and the model was blind); any other https link goes
 * to the model as it is, as before. Only these hosts, so a stored link never makes this service fetch anywhere else.
 */
const PROVIDER_CDN = /(?:^|\.)(?:fbcdn\.net|cdninstagram\.com|fbsbx\.com)$/i;
export function providerCdn(url: unknown): boolean {
  try { const u = new URL(String(url ?? "")); return u.protocol === "https:" && PROVIDER_CDN.test(u.hostname); } catch { return false; }
}

/** What the bytes are, whatever the header says (WhatsApp and the CDNs send octet-stream at times). */
export function sniffImage(buf: Buffer): "image/jpeg" | "image/png" | "image/gif" | "image/webp" | "image/heic" | null {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (buf.length >= 6 && /^GIF8[79]a$/.test(buf.subarray(0, 6).toString("latin1"))) return "image/gif";
  if (buf.length >= 12 && buf.subarray(0, 4).toString("latin1") === "RIFF" && buf.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  if (buf.length >= 12 && buf.subarray(4, 8).toString("latin1") === "ftyp" && /^(?:heic|heix|hevc|hevx|heim|heis|mif1|msf1)$/.test(buf.subarray(8, 12).toString("latin1"))) return "image/heic";
  return null;
}
/** The formats the model reads; HEIC is not one of them and there is no converter here, so it is reported, not sent. */
const MODEL_READS = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);

async function imageUrlFor(tenantId: string, m: TurnMediaRow, deps: ImageDeps): Promise<{ url: string } | Miss> {
  const stored = storedUploadName(m.mediaUrl);
  let target: string;
  if (stored) {
    const signed = signMediaUrl({ messageId: m.id, tenantId, ttlSeconds: 120 });
    if (!signed?.sig) return { reason: "no_signature" };
    const base = (deps.conversationUrl ?? process.env.CONVERSATION_SERVICE_URL ?? "http://conversation:4002").replace(/\/$/, "");
    target = `${base}${signedMediaPath(m.id, signed)}`;
  } else if (providerCdn(m.mediaUrl)) {
    target = String(m.mediaUrl);
  } else {
    return /^https:\/\//i.test(String(m.mediaUrl ?? "")) ? { url: String(m.mediaUrl) } : { reason: "not_fetchable" };
  }
  const res = await (deps.fetch ?? fetch)(target, { signal: AbortSignal.timeout(IMAGE_FETCH_MS) });
  // A CDN link that was redirected off the provider's hosts is not read (the allow-list holds after redirects too).
  if (!stored && (res as any).url && !providerCdn((res as any).url)) return { reason: "not_fetchable", detail: "redirected" };
  if (!res.ok) return { reason: "status", detail: String(res.status) };
  const declared = Number(res.headers.get("content-length") ?? 0);
  if (declared > MAX_IMAGE_BYTES) return { reason: "too_large", detail: String(declared) };
  const header = String(res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  const buf = Buffer.from(await res.arrayBuffer());
  if (!buf.length) return { reason: "empty" };
  if (buf.length > MAX_IMAGE_BYTES) return { reason: "too_large", detail: String(buf.length) };
  const type = sniffImage(buf) ?? (header.startsWith("image/") ? header : null);
  if (!type) return { reason: "not_image", detail: header.slice(0, 40) };
  if (!MODEL_READS.has(type)) return { reason: "unsupported_format", detail: type };
  return { url: `data:${type};base64,${buf.toString("base64")}` };
}
