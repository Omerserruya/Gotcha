/**
 * Videos per product (2026-12-02, Omer, first customer The Amazonas): the business keeps its videos in ONE Google
 * Drive folder, each file named as the product is named on its site. When a customer asks about one product that has
 * a video, the bot sends it as a real video.
 *
 *   folder    picked by the business; its id lives on the Google Drive knowledge integration (config.videoFolderId).
 *             Read-only, through the integration's existing drive.readonly grant. One folder, not recursive.
 *   manifest  the folder's video files, each matched to ONE catalogue product by name (config.videos). Refreshed when
 *             the folder is saved and on the hourly knowledge sync tick.
 *   match     the file name without its extension, normalised (case, punctuation, dashes, spaces), equal to exactly ONE
 *             product title in the store's index, or to one side of a dash in the title ("Hebrew – English"). Zero or
 *             two or more: no video, never a guess. An unmatched file shows the closest title, so the owner can rename.
 *   cache     the incoming worker keeps sent files on the uploads volume (it owns that volume) and reports here; the
 *             manifest holds where each cached file is and the tenant's cache size (cap: VIDEO_CACHE_CAP_BYTES).
 */
import { prisma } from "@chatcenter/shared";
// Types only at load: google-drive.service pulls the file parser (pdf-parse), which the reply engine must not load on
// every turn's import; the Drive listing is imported when a video folder is read.
import type { DriveIntegration, DriveVideo } from "./google-drive.service";

export interface VideoCacheEntry { fileId: string; md5: string | null; upload: string; bytes: number; lastSentAt: string }
export interface VideoFile {
  fileId: string;
  name: string;
  mimeType: string;
  size: number | null;
  md5: string | null;
  productId: string | null;
  productTitle: string | null;
  /** Unmatched: the closest catalogue title, for the owner to rename the file to. */
  suggestion?: string | null;
  /** Unmatched: why ("none" or "several"). */
  why?: "none" | "several";
}
export interface VideoManifest {
  folderId: string;
  syncedAt: string;
  files: VideoFile[];
  cache: VideoCacheEntry[];
  cacheBytes: number;
  error?: string | null;
}

/** Per-tenant cap on cached video bytes on the uploads volume (prod disk is shared). */
export const VIDEO_CACHE_CAP_BYTES = (() => { const n = Number(process.env.VIDEO_CACHE_CAP_BYTES); return Number.isFinite(n) && n > 0 ? n : 2 * 1024 ** 3; })();
/** A file over this is never cached nor sent. */
export const VIDEO_MAX_BYTES = 100 * 1024 ** 2;

// ── Matching ────────────────────────────────────────────────────────────

/** A name for comparing: no extension, lower case, punctuation and dashes as spaces, one space. */
export function normalizeVideoName(s: string, stripExtension = false): string {
  let t = String(s ?? "").normalize("NFC");
  if (stripExtension) t = t.replace(/\.[A-Za-z0-9]{2,5}$/, "");
  return t
    .replace(/&#8211;|&#8212;|&amp;|&quot;|&#039;/g, " ")
    .replace(/[֑-ׇ]/g, "") // Hebrew vowel points
    .replace(/[׳״'"`´’‘“”]/g, "")
    .replace(/[-–—_.,:;!?()[\]{}|/\\+*&#@%^~<>=]+/g, " ")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}
/** The names a product title answers to: the whole title, and each side of a dash in it. */
export function titleKeys(title: string): string[] {
  const whole = normalizeVideoName(title);
  const sides = String(title ?? "").replace(/&#8211;|&#8212;/g, "–").split(/\s+[-–—]\s+/).map((x) => normalizeVideoName(x)).filter((x) => x.length >= 2);
  return [...new Set([whole, ...(sides.length > 1 ? sides : [])].filter(Boolean))];
}

const words = (s: string) => new Set(s.split(" ").filter((w) => w.length >= 2));
/** The title closest to a file name by shared words (display only, never a match). */
function closestTitle(base: string, products: Array<{ productId: string; title: string }>): string | null {
  const w = words(base);
  if (!w.size) return null;
  let best: { t: string; s: number } | null = null;
  for (const p of products) {
    const tw = words(normalizeVideoName(p.title));
    let shared = 0;
    for (const x of w) if (tw.has(x)) shared++;
    const s = shared / Math.max(w.size, tw.size);
    if (shared && (!best || s > best.s)) best = { t: p.title, s };
  }
  return best?.t ?? null;
}

/** Each video file matched to exactly one product by name, or not at all. Pure. */
export function matchVideos(files: DriveVideo[], products: Array<{ productId: string; title: string }>): VideoFile[] {
  const byKey = new Map<string, Set<string>>();
  const titleOf = new Map<string, string>();
  for (const p of products) {
    titleOf.set(p.productId, p.title);
    for (const k of titleKeys(p.title)) { if (!byKey.has(k)) byKey.set(k, new Set()); byKey.get(k)!.add(p.productId); }
  }
  return files.map((f) => {
    const base = normalizeVideoName(f.name, true);
    const ids = [...(byKey.get(base) ?? [])];
    const common = { fileId: f.id, name: f.name, mimeType: f.mimeType, size: f.size, md5: f.md5 };
    if (ids.length === 1) return { ...common, productId: ids[0], productTitle: titleOf.get(ids[0]) ?? null };
    return { ...common, productId: null, productTitle: null, why: ids.length ? "several" as const : "none" as const, suggestion: closestTitle(base, products) };
  });
}

// ── Storage (the Google Drive knowledge integration's config) ───────────

type Db = {
  findIntegration: (tenantId: string) => Promise<(DriveIntegration & { config: any }) | null>;
  saveConfig: (integrationId: string, config: any) => Promise<void>;
  products: (tenantId: string) => Promise<Array<{ productId: string; title: string }>>;
  list: (integration: DriveIntegration, folderId: string) => Promise<DriveVideo[]>;
};
const prismaDb: Db = {
  findIntegration: async (tenantId) => (prisma as any).knowledgeIntegration.findFirst({
    where: { tenantId, provider: "google_drive", isActive: true, config: { path: ["videoFolderId"], not: null } as any },
    orderBy: { updatedAt: "desc" },
  }),
  saveConfig: async (id, config) => { await (prisma as any).knowledgeIntegration.update({ where: { id }, data: { config } }); },
  products: async (tenantId) => {
    const rows: Array<{ productId: string; title: string }> = await (prisma as any).productIndex.findMany({ where: { tenantId }, select: { productId: true, title: true } });
    const seen = new Set<string>();
    return rows.filter((r) => !seen.has(r.productId) && seen.add(r.productId));
  },
  list: async (integration, folderId) => (await import("./google-drive.service")).listFolderVideos(integration, folderId),
};
let db: Db = prismaDb;
/** Test seam. Call with no argument to restore. */
export function _setVideoDeps(d?: Partial<Db>): void { db = { ...prismaDb, ...(d ?? {}) }; manifests.clear(); }

const manifests = new Map<string, { at: number; m: VideoManifest | null }>();
const MANIFEST_TTL_MS = 60_000;

/** The tenant's video manifest (cached a minute), or null when no videos folder is set. */
export async function videoManifest(tenantId: string): Promise<VideoManifest | null> {
  const hit = manifests.get(tenantId);
  if (hit && Date.now() - hit.at < MANIFEST_TTL_MS) return hit.m;
  const integ = await db.findIntegration(tenantId).catch(() => null);
  const m = (integ?.config?.videos ?? null) as VideoManifest | null;
  const out = m && integ?.config?.videoFolderId && m.folderId === integ.config.videoFolderId ? m : null;
  manifests.set(tenantId, { at: Date.now(), m: out });
  return out;
}

/** List the folder, match by name, keep the cache record; saved on the integration. Returns the manifest. */
export async function syncVideoManifest(tenantId: string): Promise<VideoManifest | null> {
  const integ = await db.findIntegration(tenantId);
  const folderId = integ?.config?.videoFolderId;
  if (!integ || typeof folderId !== "string" || !folderId) return null;
  const prev = (integ.config?.videos ?? null) as VideoManifest | null;
  const keepCache = prev && prev.folderId === folderId ? prev.cache ?? [] : [];
  let m: VideoManifest;
  try {
    const [files, products] = await Promise.all([db.list(integ, folderId), db.products(tenantId)]);
    m = { folderId, syncedAt: new Date().toISOString(), files: matchVideos(files, products), cache: keepCache, cacheBytes: keepCache.reduce((s, c) => s + (c.bytes || 0), 0), error: null };
  } catch (e: any) {
    // A failed listing keeps the last good list (sends go on), with the reason shown in settings.
    m = { ...(prev && prev.folderId === folderId ? prev : { folderId, files: [], cache: [], cacheBytes: 0 }), syncedAt: new Date().toISOString(), error: String(e?.message ?? e).slice(0, 200) } as VideoManifest;
  }
  await db.saveConfig(integ.id, { ...(integ.config ?? {}), videos: m });
  manifests.delete(tenantId);
  const matched = m.files.filter((f) => f.productId).length;
  console.log(`[product-video] tenant=${tenantId} folder synced: ${m.files.length} video(s), ${matched} matched, cache ${m.cacheBytes} bytes${m.error ? `, error: ${m.error}` : ""}`);
  return m;
}

/** The video of one product, when the manifest matched one to it and it is not too large to send at all. */
export async function videoForProduct(tenantId: string, productId: string | number | null | undefined): Promise<(VideoFile & { cached: VideoCacheEntry | null }) | null> {
  if (productId == null || productId === "") return null;
  const m = await videoManifest(tenantId);
  if (!m) return null;
  const f = m.files.find((x) => x.productId === String(productId));
  if (!f || (f.size != null && f.size > VIDEO_MAX_BYTES)) return null;
  const cached = m.cache.find((c) => c.fileId === f.fileId && (c.md5 ?? null) === (f.md5 ?? null)) ?? null;
  return { ...f, cached };
}

/**
 * The worker cached (or evicted) files: the manifest's cache record and size. `evicted` are upload names the worker
 * deleted. Never touches the file list.
 */
export async function recordVideoCache(tenantId: string, change: { added?: VideoCacheEntry | null; touched?: string | null; evicted?: string[] }): Promise<VideoManifest | null> {
  const integ = await db.findIntegration(tenantId);
  const m = (integ?.config?.videos ?? null) as VideoManifest | null;
  if (!integ || !m) return null;
  let cache = (m.cache ?? []).filter((c) => !(change.evicted ?? []).includes(c.upload));
  if (change.added) cache = [...cache.filter((c) => c.fileId !== change.added!.fileId), change.added];
  if (change.touched) cache = cache.map((c) => (c.upload === change.touched ? { ...c, lastSentAt: new Date().toISOString() } : c));
  const next: VideoManifest = { ...m, cache, cacheBytes: cache.reduce((s, c) => s + (c.bytes || 0), 0) };
  await db.saveConfig(integ.id, { ...(integ.config ?? {}), videos: next });
  manifests.delete(tenantId);
  return next;
}

/** The cache entries to evict so that adding `incoming` bytes stays under the cap: least recently sent first. Pure. */
export function evictionsFor(cache: VideoCacheEntry[], incoming: number, cap = VIDEO_CACHE_CAP_BYTES): VideoCacheEntry[] {
  let total = cache.reduce((s, c) => s + (c.bytes || 0), 0) + incoming;
  const out: VideoCacheEntry[] = [];
  for (const c of [...cache].sort((a, b) => String(a.lastSentAt).localeCompare(String(b.lastSentAt)))) {
    if (total <= cap) break;
    out.push(c);
    total -= c.bytes || 0;
  }
  return out;
}
