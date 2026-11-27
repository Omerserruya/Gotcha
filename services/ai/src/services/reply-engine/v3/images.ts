/**
 * The customer's images of this turn, for the model to see (2026-11-27, Omer's batch item D: a mixer photo to identify
 * the model and fit a surface, a product photo to see a defect).
 *
 * An inbound attachment is stored by the incoming worker as "/api/uploads/<uuid>.<ext>" on the uploads volume, which
 * only the conversation service serves. The ai service signs a short-lived link for that message (the same signature
 * the conversation service's public media route checks), reads the bytes over the internal network and hands them to
 * the model inline. An https link (a provider CDN) goes to the model as it is: the model's provider fetches it, never
 * this service. Anything else is skipped. Never throws: a missing image is a turn without it.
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

/** The image parts (OpenAI chat "image_url" parts) for the turn's messages, oldest first, at most MAX_TURN_IMAGES. */
export async function turnImageParts(tenantId: string, rows: TurnMediaRow[], deps: ImageDeps = {}): Promise<Array<{ type: "image_url"; image_url: { url: string; detail: "low" | "auto" } }>> {
  const out: Array<{ type: "image_url"; image_url: { url: string; detail: "low" | "auto" } }> = [];
  for (const m of (rows ?? []).filter(isImageRow).slice(-MAX_TURN_IMAGES)) {
    const url = await imageUrlFor(tenantId, m, deps).catch(() => null);
    if (url) out.push({ type: "image_url", image_url: { url, detail: "auto" } });
  }
  return out;
}

async function imageUrlFor(tenantId: string, m: TurnMediaRow, deps: ImageDeps): Promise<string | null> {
  const stored = storedUploadName(m.mediaUrl);
  if (!stored) return /^https:\/\//i.test(String(m.mediaUrl ?? "")) ? String(m.mediaUrl) : null;
  const signed = signMediaUrl({ messageId: m.id, tenantId, ttlSeconds: 120 });
  if (!signed?.sig) return null;
  const base = (deps.conversationUrl ?? process.env.CONVERSATION_SERVICE_URL ?? "http://conversation:4002").replace(/\/$/, "");
  const res = await (deps.fetch ?? fetch)(`${base}${signedMediaPath(m.id, signed)}`, { signal: AbortSignal.timeout(IMAGE_FETCH_MS) });
  if (!res.ok) return null;
  const type = String(res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (!type.startsWith("image/")) return null;
  const declared = Number(res.headers.get("content-length") ?? 0);
  if (declared > MAX_IMAGE_BYTES) return null;
  const buf = Buffer.from(await res.arrayBuffer());
  if (!buf.length || buf.length > MAX_IMAGE_BYTES) return null;
  return `data:${type};base64,${buf.toString("base64")}`;
}
