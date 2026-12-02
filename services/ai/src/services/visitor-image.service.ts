/**
 * A chat visitor's image, website or Shopify widget (2026-12-02, Omer: customers could not send images in the
 * embedded chat; neither widget had a way, and no route took one).
 *
 *   upload   the widget's route checks the session, reads ONE file (at most VISITOR_IMAGE_MAX_BYTES), and hands it to
 *            the conversation service, which owns the uploads volume: the type is read from the bytes (JPEG, PNG,
 *            WebP, GIF), the metadata removed (GPS, camera, owner; the orientation kept), a random name given. The
 *            stored path is remembered for THIS conversation for a day.
 *   send     the widget's message route takes { mediaUrl, messageType: "image" } only for a path remembered for the
 *            same conversation: a visitor never injects an outside link or another conversation's file.
 *   read     the visitor gets a short-lived signed path for the message (shared visitorMediaUrl), never the stored one.
 *
 * The cap is the model's own image cap (v3 images.ts MAX_IMAGE_BYTES), so every image accepted is one the bot reads.
 */
import type { Request } from "express";
import { getRedis, getInternalServiceKey } from "@chatcenter/shared";
import { MAX_IMAGE_BYTES } from "./reply-engine/v3/images";

export const VISITOR_IMAGE_MAX_BYTES = MAX_IMAGE_BYTES;
export const VISITOR_IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"] as const;
export const VISITOR_IMAGE_TTL_SECONDS = 24 * 3600;
/** What the widget config says, so the widget shows the button only where the server takes the image. */
export const visitorImagesFeature = () => ({ maxBytes: VISITOR_IMAGE_MAX_BYTES, types: [...VISITOR_IMAGE_TYPES] });

/** The stored path an upload answers with: "/api/uploads/<uuid>.<ext>". */
const STORED = /^\/api\/uploads\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:jpg|png|webp|gif)$/;

/** One file from a multipart body (never more than max + 1 bytes held), and the session fields the website widget sends beside it. */
export async function readUpload(req: Request, max = VISITOR_IMAGE_MAX_BYTES): Promise<{ file: Buffer | null; truncated: boolean; fields: Record<string, string> }> {
  const busboy = (await import("busboy")).default;
  const bb = busboy({ headers: req.headers, limits: { fileSize: max, files: 1, fields: 6, fieldSize: 512 } });
  let file: Buffer | null = null;
  let truncated = false;
  const fields: Record<string, string> = {};
  await new Promise<void>((resolve, reject) => {
    bb.on("file", (_name: string, stream: any) => {
      const chunks: Buffer[] = [];
      stream.on("data", (c: Buffer) => chunks.push(c));
      stream.on("limit", () => { truncated = true; });
      stream.on("end", () => { file = Buffer.concat(chunks); });
    });
    bb.on("field", (name: string, val: string) => { if (/^(?:sessionId|sessionToken)$/.test(name)) fields[name] = val; });
    bb.on("finish", resolve);
    bb.on("error", reject);
    req.pipe(bb);
  });
  return { file, truncated, fields };
}

export type StoreResult =
  | { ok: true; url: string; mimeType: string; byteSize: number }
  | { ok: false; status: number; error: string; max?: number };

type FetchLike = (url: string, init?: any) => Promise<{ ok: boolean; status: number; json: () => Promise<any> }>;

/** The bytes to the conversation service (it checks, strips and stores them). */
export async function storeVisitorImage(bytes: Buffer, f: FetchLike = fetch as any): Promise<StoreResult> {
  const base = (process.env.CONVERSATION_SERVICE_URL || "http://conversation:4002").replace(/\/$/, "");
  const res = await f(`${base}/internal/uploads/visitor-image`, {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream", "X-Internal-Key": getInternalServiceKey() },
    body: bytes,
    signal: AbortSignal.timeout(15_000),
  });
  const body: any = await res.json().catch(() => null);
  if (res.ok && typeof body?.url === "string" && STORED.test(body.url)) return { ok: true, url: body.url, mimeType: String(body.mimeType ?? ""), byteSize: Number(body.byteSize ?? 0) };
  if (res.status === 413) return { ok: false, status: 413, error: "too_large", max: VISITOR_IMAGE_MAX_BYTES };
  if (res.status === 415) return { ok: false, status: 415, error: "unsupported_type" };
  return { ok: false, status: 503, error: "try_again" };
}

const key = (conversationId: string, url: string) => `widget-img:${conversationId}:${url.slice("/api/uploads/".length)}`;

/** This conversation uploaded this path (for a day). */
export async function rememberVisitorImage(conversationId: string, stored: { url: string; mimeType: string; byteSize: number }): Promise<void> {
  await getRedis().set(key(conversationId, stored.url), JSON.stringify({ mimeType: stored.mimeType, byteSize: stored.byteSize }), "EX", VISITOR_IMAGE_TTL_SECONDS);
}

/** The upload's facts when this conversation uploaded this path, else null (an outside link, another chat's file). */
export async function visitorImageFor(conversationId: string, mediaUrl: unknown): Promise<{ mimeType: string; byteSize: number } | null> {
  if (typeof mediaUrl !== "string" || !STORED.test(mediaUrl)) return null;
  const raw = await getRedis().get(key(conversationId, mediaUrl)).catch(() => null);
  if (!raw) return null;
  try { const v = JSON.parse(raw); return { mimeType: String(v.mimeType ?? ""), byteSize: Number(v.byteSize ?? 0) }; } catch { return null; }
}

/** The body an image row keeps: her caption, or the placeholder every channel uses for an image with none. */
export const IMAGE_PLACEHOLDER = "[Image]";
/** What the visitor sees as its text: the placeholder is not text. */
export const visitorBody = (body: string | null | undefined, hasMedia: boolean) => (hasMedia && String(body ?? "").trim() === IMAGE_PLACEHOLDER ? "" : String(body ?? ""));
