/**
 * A customer's Instagram / Messenger profile picture, kept on OUR uploads volume (2026-12-06).
 *
 * Meta's profile_pic / picture URLs are signed CDN links that expire (their `oe` parameter is the end, in hex unix
 * seconds). They were stored as they came, and only while the field was empty, so once one expired the inbox showed a
 * broken image forever: on prod 60 of 126 had already expired. Now the picture is copied once, as media is, to
 * "/api/uploads/<uuid>.<ext>"; a field that still holds a Meta CDN link is refreshed (copied while the link is still
 * good, else read again from the profile and copied). A stored upload is never replaced here.
 *
 * WhatsApp has no profile picture on the Cloud API; the old lookup is gone.
 *
 * Bounded: https Meta hosts only, images only (jpeg, png, webp, gif), at most 2 MB, 5 s. Never throws.
 */
import fs from "fs";
import path from "path";
import crypto from "crypto";
import axios from "axios";

export const AVATAR_MAX_BYTES = 2 * 1024 * 1024;
export const AVATAR_TIMEOUT_MS = 5000;
/** How often a customer whose profile gives no picture is asked again. */
export const AVATAR_RECHECK_MS = 24 * 60 * 60 * 1000;
const UPLOAD_URL = /^\/api\/uploads\/[0-9a-f-]{36}\.[a-z0-9]{1,8}$/i;
const META_HOSTS = /(^|\.)(fbcdn\.net|fbsbx\.com|cdninstagram\.com|facebook\.com|instagram\.com)$/i;
const IMAGE_EXT: Record<string, string> = { "image/jpeg": ".jpg", "image/jpg": ".jpg", "image/png": ".png", "image/webp": ".webp", "image/gif": ".gif" };

/** Ours: a stored upload. Pure. */
export function isStoredAvatar(url: string | null | undefined): boolean {
  return !!url && UPLOAD_URL.test(url);
}

/** A Meta CDN link (the kind that expires). Pure. */
export function isMetaCdnUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  try {
    const u = new URL(url);
    return u.protocol === "https:" && META_HOSTS.test(u.hostname);
  } catch { return false; }
}

/** Has this Meta link expired (or will within a minute)? No `oe`: unknown, treated as expired. Pure. */
export function metaLinkExpired(url: string, now: number = Date.now()): boolean {
  try {
    const oe = new URL(url).searchParams.get("oe");
    if (!oe || !/^[0-9a-f]{1,12}$/i.test(oe)) return true;
    return parseInt(oe, 16) * 1000 <= now + 60_000;
  } catch { return true; }
}

/** Does this field need work: empty, or a Meta link not yet copied? Pure. */
export function avatarNeedsWork(url: string | null | undefined): boolean {
  return !isStoredAvatar(url);
}

/** Was the profile asked recently enough to skip it (a customer with no picture is not asked on every message)? Pure. */
export function recentlyChecked(metadata: unknown, now: number = Date.now()): boolean {
  const at = metadata && typeof metadata === "object" ? (metadata as any).avatarCheckedAt : null;
  const t = typeof at === "string" ? Date.parse(at) : NaN;
  return Number.isFinite(t) && now - t < AVATAR_RECHECK_MS;
}

export interface AvatarDeps {
  uploadsDir: string;
  get?: (url: string) => Promise<{ data: Buffer; contentType: string }>;
}

async function download(url: string): Promise<{ data: Buffer; contentType: string }> {
  const r = await axios.get(url, {
    responseType: "arraybuffer",
    timeout: AVATAR_TIMEOUT_MS,
    maxRedirects: 3,
    maxContentLength: AVATAR_MAX_BYTES,
    validateStatus: (s) => s >= 200 && s < 300,
  });
  return { data: Buffer.from(r.data), contentType: String(r.headers["content-type"] ?? "") };
}

/** Copies a Meta profile picture to the uploads volume; the stored URL, or null. Never throws. */
export async function storeAvatar(url: string | null | undefined, deps: AvatarDeps): Promise<string | null> {
  if (!url || !isMetaCdnUrl(url)) return null;
  try {
    const { data, contentType } = await (deps.get ?? download)(url);
    const ext = IMAGE_EXT[contentType.split(";")[0]!.trim().toLowerCase()];
    if (!ext || !data.length || data.length > AVATAR_MAX_BYTES) return null;
    const name = `${crypto.randomUUID()}${ext}`;
    const tmp = path.join(deps.uploadsDir, `.${name}.part`);
    await fs.promises.writeFile(tmp, data);
    await fs.promises.rename(tmp, path.join(deps.uploadsDir, name));
    return `/api/uploads/${name}`;
  } catch (err: any) {
    console.warn(`[avatar] not stored: ${err?.code ?? err?.message ?? err}`);
    return null;
  }
}

/**
 * The stored avatar for a customer, from what the fields hold now and (only when needed) a fresh profile read.
 * - a field already holds a stored upload: that one, no network;
 * - a field holds a Meta link still good: copied from it;
 * - otherwise the profile is read (fetchProfileUrl) and its picture copied.
 * Null when there is nothing to store.
 */
export async function resolveStoredAvatar(
  current: Array<string | null | undefined>,
  fetchProfileUrl: () => Promise<string | null>,
  deps: AvatarDeps,
  now: number = Date.now(),
): Promise<string | null> {
  const stored = current.find((u) => isStoredAvatar(u));
  if (stored) return stored;
  for (const u of current) {
    if (u && isMetaCdnUrl(u) && !metaLinkExpired(u, now)) {
      const s = await storeAvatar(u, deps);
      if (s) return s;
    }
  }
  const fresh = await fetchProfileUrl().catch(() => null);
  return storeAvatar(fresh, deps);
}
