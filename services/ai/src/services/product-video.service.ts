/**
 * The business's videos (v2, 2026-12-06, Omer via the Supervisor; v1 2026-12-02 matched file names to products).
 *
 *   folder    picked by the business; its id lives on the Google Drive knowledge integration (config.videoFolderId).
 *             Read-only, through the integration's existing drive.readonly grant. One folder, not recursive.
 *   manifest  the folder's video files (config.videos.files: size, duration, md5) and the worker's cache record.
 *             Refreshed when the folder is saved and on the hourly knowledge sync tick.
 *   entry     what the business wrote on a video's card: what it shows, when to send it, an optional link, and an
 *             optional product it confirmed. One KnowledgeDocument per video (sourceType "video", sourceUrl
 *             gdrive-video:<fileId>), embedded like any document so a question finds it by meaning; its points carry
 *             sourceType "video" and are never returned as knowledge (qdrant.service searchSimilar).
 *   offer     a turn gets at most VIDEO_OFFERS_MAX videos as a closed list: the ones confirmed for a product in play,
 *             then the best matches of the customer's words. The model sends one by its id; the engine checks it.
 *   suggest   a product named by a file's name or its description, by shared words (partial titles count), shown on
 *             the card for the business to confirm. A suggestion alone never sends anything.
 *   cache     the incoming worker keeps sent files on the uploads volume (it owns that volume) and reports here; the
 *             manifest holds where each cached file is and the tenant's cache size (cap: VIDEO_CACHE_CAP_BYTES).
 * A video is sendable only with a description or a confirmed product, while its file is in the folder and at most
 * VIDEO_MAX_BYTES.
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
  modifiedTime?: string | null;
  durationMs?: number | null;
  width?: number | null;
  height?: number | null;
  hasThumbnail?: boolean;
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
/** At most this many videos in one turn's list. */
export const VIDEO_OFFERS_MAX = 3;
/** The same video is not sent twice in one conversation within this window. */
export const VIDEO_RESEND_MS = 24 * 3600 * 1000;
/** A text match below this cosine is no match (the knowledge's own gap line is 0.30; a video is sent, so stricter). */
export const VIDEO_MIN_SCORE = (() => { const n = Number(process.env.VIDEO_MIN_SCORE); return Number.isFinite(n) && n > 0 && n < 1 ? n : 0.4; })();
export const VIDEO_SOURCE_TYPE = "video";
export const videoSourceUrl = (fileId: string) => `gdrive-video:${fileId}`;
/** What WhatsApp and Instagram/Messenger take natively (the worker's CHANNEL_VIDEO_LIMITS), for the card. */
const NATIVE = { whatsapp: { max: 16 * 1024 ** 2, types: ["video/mp4", "video/3gpp"] }, instagram: { max: 25 * 1024 ** 2, types: ["video/mp4", "video/quicktime"] }, messenger: { max: 25 * 1024 ** 2, types: ["video/mp4"] } };

export const DESCRIPTION_MAX = 500;
export const WHEN_MAX = 300;
export const LINK_MAX = 500;

// ── Names and product suggestions ───────────────────────────────────────

/** A name for comparing: no extension, lower case, punctuation and dashes as spaces, Hebrew final letters folded. */
export function normalizeVideoName(s: string, stripExtension = false): string {
  let t = String(s ?? "").normalize("NFC");
  if (stripExtension) t = t.replace(/\.[A-Za-z0-9]{2,5}$/, "");
  return t
    .replace(/&#8211;|&#8212;|&amp;|&quot;|&#039;/g, " ")
    .replace(/[֑-ׇ]/g, "") // Hebrew vowel points
    .replace(/[׳״'"`´’‘“”]/g, "")
    .replace(/[-–—_.,:;!?()[\]{}|/\\+*&#@%^~<>=]+/g, " ")
    .replace(/[ךםןףץ]/g, (c) => ({ "ך": "כ", "ם": "מ", "ן": "נ", "ף": "פ", "ץ": "צ" } as Record<string, string>)[c] ?? c)
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}
const words = (s: string) => s.split(" ").filter((w) => w.length >= 2 && !/^\d+$/.test(w) && !/^(?:img|vid|mov|video|clip|final|copy|סרטון)$/.test(w));

export interface ProductSuggestion { productId: string; title: string; score: number }
/**
 * The products a video's name or description names, best first (at most `max`). A product's score is the share of its
 * title's words found in the text; a title whose words are ALL there scores 1 however long the text, and a partial
 * title counts when it shares at least two words, or its one distinctive word. Display only: never a send. Pure.
 */
export function suggestProducts(text: string, products: Array<{ productId: string; title: string }>, max = 3, min = 0.5): ProductSuggestion[] {
  const have = new Set(words(normalizeVideoName(text, true)));
  if (!have.size) return [];
  const out: ProductSuggestion[] = [];
  for (const p of products) {
    const tw = [...new Set(words(normalizeVideoName(p.title)))];
    if (!tw.length) continue;
    const shared = tw.filter((w) => have.has(w)).length;
    if (!shared) continue;
    const score = shared / tw.length;
    if (score >= min && (shared >= 2 || tw.length === 1 || (shared === 1 && tw.length === 2))) out.push({ productId: p.productId, title: p.title, score: Math.round(score * 100) / 100 });
  }
  return out.sort((a, b) => b.score - a.score || a.title.length - b.title.length).slice(0, max);
}

// ── Storage seam ─────────────────────────────────────────────────────────

export interface VideoEntry {
  documentId: string;
  knowledgeBaseId: string;
  fileId: string;
  description: string;
  whenToSend: string;
  link: string | null;
  productRef: string | null;
  productTitle: string | null;
  /** The file's name when the entry was last saved: what a card shows once the file has left the folder. */
  fileName: string | null;
}

type Db = {
  findIntegration: (tenantId: string) => Promise<(DriveIntegration & { config: any }) | null>;
  saveConfig: (integrationId: string, config: any) => Promise<void>;
  products: (tenantId: string) => Promise<Array<{ productId: string; title: string }>>;
  list: (integration: DriveIntegration, folderId: string) => Promise<DriveVideo[]>;
  entries: (tenantId: string, knowledgeBaseIds?: string[] | null) => Promise<VideoEntry[]>;
  upsertEntry: (a: { tenantId: string; knowledgeBaseId: string; integrationId: string; fileId: string; title: string; content: string; metadata: Record<string, unknown> }) => Promise<string>;
  deleteEntry: (tenantId: string, fileId: string) => Promise<void>;
  embedEntry: (documentId: string) => Promise<void>;
  kbIds: (tenantId: string, aiAgentId: string | null) => Promise<string[]>;
  search: (tenantId: string, query: string, kbIds: string[], limit: number) => Promise<Array<{ documentId: string; score: number }>>;
  sentRecently: (tenantId: string, conversationId: string, since: Date) => Promise<string[]>;
};

const entryOf = (d: any): VideoEntry | null => {
  const m = (d?.metadata ?? {}) as any;
  if (!m.fileId) return null;
  return {
    documentId: String(d.id), knowledgeBaseId: String(d.knowledgeBaseId), fileId: String(m.fileId),
    description: String(m.description ?? ""), whenToSend: String(m.whenToSend ?? ""), link: m.link ? String(m.link) : null,
    productRef: m.productRef ? String(m.productRef) : null, productTitle: m.productTitle ? String(m.productTitle) : null,
    fileName: m.fileName ? String(m.fileName) : null,
  };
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
  entries: async (tenantId, kbIds) => {
    const rows = await (prisma as any).knowledgeDocument.findMany({
      where: { tenantId, sourceType: VIDEO_SOURCE_TYPE, ...(kbIds ? { knowledgeBaseId: { in: kbIds } } : {}) },
      select: { id: true, knowledgeBaseId: true, metadata: true },
      take: 2000,
    });
    return rows.map(entryOf).filter(Boolean) as VideoEntry[];
  },
  upsertEntry: async (a) => {
    const sourceUrl = videoSourceUrl(a.fileId);
    const existing = await (prisma as any).knowledgeDocument.findFirst({ where: { tenantId: a.tenantId, sourceType: VIDEO_SOURCE_TYPE, sourceUrl }, select: { id: true } });
    const data = { title: a.title, content: a.content, metadata: a.metadata, knowledgeBaseId: a.knowledgeBaseId, status: "pending" };
    if (existing) { await (prisma as any).knowledgeDocument.update({ where: { id: existing.id }, data }); return String(existing.id); }
    const row = await (prisma as any).knowledgeDocument.create({ data: { ...data, tenantId: a.tenantId, sourceType: VIDEO_SOURCE_TYPE, sourceUrl }, select: { id: true } });
    return String(row.id);
  },
  deleteEntry: async (tenantId, fileId) => {
    const rows = await (prisma as any).knowledgeDocument.findMany({ where: { tenantId, sourceType: VIDEO_SOURCE_TYPE, sourceUrl: videoSourceUrl(fileId) }, select: { id: true } });
    const { deleteByDocumentId } = await import("./qdrant.service");
    for (const r of rows) {
      await deleteByDocumentId(r.id).catch(() => undefined);
      await (prisma as any).knowledgeDocument.deleteMany({ where: { id: r.id, tenantId } });
    }
  },
  embedEntry: async (documentId) => { await (await import("./embedding.service")).processDocument(documentId); },
  kbIds: async (tenantId, aiAgentId) => (await import("./knowledge.service")).readableKnowledgeBaseIds(tenantId, aiAgentId),
  search: async (tenantId, query, kbIds, limit) => {
    const [{ generateEmbedding }, { searchSimilar }] = await Promise.all([import("./embedding.service"), import("./qdrant.service")]);
    const vector = await generateEmbedding(query, { tenantId });
    const hits = await searchSimilar(tenantId, vector, limit, kbIds, { only: VIDEO_SOURCE_TYPE });
    return hits.filter((h) => h.documentId).map((h) => ({ documentId: String(h.documentId), score: h.score }));
  },
  sentRecently: async (tenantId, conversationId, since) => {
    const rows = await (prisma as any).message.findMany({
      where: { tenantId, conversationId, messageType: "video", createdAt: { gte: since } },
      select: { metadata: true }, take: 50,
    });
    return rows.map((r: any) => String(r?.metadata?.video?.fileId ?? "")).filter(Boolean);
  },
};
let db: Db = prismaDb;
/** Test seam. Call with no argument to restore. */
export function _setVideoDeps(d?: Partial<Db>): void { db = { ...prismaDb, ...(d ?? {}) }; manifests.clear(); entryCache.clear(); }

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

const fileOf = (f: DriveVideo): VideoFile => ({
  fileId: f.id, name: f.name, mimeType: f.mimeType, size: f.size, md5: f.md5, modifiedTime: f.modifiedTime ?? null,
  durationMs: f.durationMs ?? null, width: f.width ?? null, height: f.height ?? null, hasThumbnail: !!f.hasThumbnail,
});

/** List the folder and keep the cache record; saved on the integration. Returns the manifest. */
export async function syncVideoManifest(tenantId: string): Promise<VideoManifest | null> {
  const integ = await db.findIntegration(tenantId);
  const folderId = integ?.config?.videoFolderId;
  if (!integ || typeof folderId !== "string" || !folderId) return null;
  const prev = (integ.config?.videos ?? null) as VideoManifest | null;
  const keepCache = prev && prev.folderId === folderId ? prev.cache ?? [] : [];
  let m: VideoManifest;
  try {
    const files = await db.list(integ, folderId);
    m = { folderId, syncedAt: new Date().toISOString(), files: files.map(fileOf), cache: keepCache, cacheBytes: keepCache.reduce((s, c) => s + (c.bytes || 0), 0), error: null };
  } catch (e: any) {
    // A failed listing keeps the last good list (sends go on), with the reason shown in settings.
    m = { ...(prev && prev.folderId === folderId ? prev : { folderId, files: [], cache: [], cacheBytes: 0 }), syncedAt: new Date().toISOString(), error: String(e?.message ?? e).slice(0, 200) } as VideoManifest;
  }
  await db.saveConfig(integ.id, { ...(integ.config ?? {}), videos: m });
  manifests.delete(tenantId);
  entryCache.delete(tenantId);
  console.log(`[product-video] tenant=${tenantId} folder synced: ${m.files.length} video(s), cache ${m.cacheBytes} bytes${m.error ? `, error: ${m.error}` : ""}`);
  return m;
}

// ── The cards ────────────────────────────────────────────────────────────

export type VideoStatus = "ready" | "needs_description" | "too_large" | "missing";
export interface VideoCard {
  fileId: string;
  name: string;
  mimeType: string | null;
  size: number | null;
  durationMs: number | null;
  hasThumbnail: boolean;
  description: string;
  whenToSend: string;
  link: string | null;
  product: { productId: string; title: string | null } | null;
  suggestedProducts: ProductSuggestion[];
  status: VideoStatus;
  /** How each provider channel gets it: as a video, or as the link line (too large or a type it does not take). */
  channels: { whatsapp: "native" | "link"; instagram: "native" | "link"; messenger: "native" | "link" } | null;
}

/** A card's status. Pure. */
export function videoStatus(file: Pick<VideoFile, "size"> | null, entry: Pick<VideoEntry, "description" | "productRef"> | null): VideoStatus {
  if (!file) return "missing";
  if (file.size != null && file.size > VIDEO_MAX_BYTES) return "too_large";
  if (!entry || (!entry.description.trim() && !entry.productRef)) return "needs_description";
  return "ready";
}
const channelsFor = (f: VideoFile) => {
  const one = (l: { max: number; types: string[] }) => (f.size != null && f.size <= l.max && l.types.includes(String(f.mimeType).toLowerCase()) ? "native" as const : "link" as const);
  return { whatsapp: one(NATIVE.whatsapp), instagram: one(NATIVE.instagram), messenger: one(NATIVE.messenger) };
};

/** Every video in the folder as a card, then the saved entries whose file left the folder (status "missing"). */
export async function videoCards(tenantId: string): Promise<{ folderId: string | null; syncedAt: string | null; error: string | null; cacheBytes: number; cards: VideoCard[] } | null> {
  const integ = await db.findIntegration(tenantId).catch(() => null);
  if (!integ) return null;
  const m = (integ.config?.videos ?? null) as VideoManifest | null;
  const live = m && m.folderId === integ.config?.videoFolderId ? m : null;
  const [entries, products] = await Promise.all([db.entries(tenantId), db.products(tenantId).catch(() => [])]);
  const byFile = new Map(entries.map((e) => [e.fileId, e]));
  const card = (f: VideoFile | null, e: VideoEntry | null, fileId: string): VideoCard => {
    // A file that left the folder keeps the name it had when its card was last saved.
    const name = f?.name ?? e?.fileName ?? "";
    const suggested = e?.productRef ? [] : suggestProducts(`${name} ${e?.description ?? ""}`, products);
    return {
      fileId, name, mimeType: f?.mimeType ?? null, size: f?.size ?? null, durationMs: f?.durationMs ?? null, hasThumbnail: !!f?.hasThumbnail,
      description: e?.description ?? "", whenToSend: e?.whenToSend ?? "", link: e?.link ?? null,
      product: e?.productRef ? { productId: e.productRef, title: products.find((p) => p.productId === e.productRef)?.title ?? e.productTitle ?? null } : null,
      suggestedProducts: suggested, status: videoStatus(f, e), channels: f ? channelsFor(f) : null,
    };
  };
  const files = live?.files ?? [];
  const inFolder = new Set(files.map((f) => f.fileId));
  const cards = [
    ...files.map((f) => card(f, byFile.get(f.fileId) ?? null, f.fileId)),
    ...entries.filter((e) => !inFolder.has(e.fileId)).map((e) => card(null, e, e.fileId)),
  ];
  return { folderId: integ.config?.videoFolderId ?? null, syncedAt: live?.syncedAt ?? null, error: live?.error ?? null, cacheBytes: live?.cacheBytes ?? 0, cards };
}

export class VideoEntryError extends Error { constructor(public code: string, public status = 400) { super(code); } }

/** A link the customer may be sent: http(s), no spaces, at most LINK_MAX. Pure. */
export function validLink(v: unknown): string | null {
  const s = String(v ?? "").trim();
  if (!s) return null;
  if (s.length > LINK_MAX || /\s/.test(s)) throw new VideoEntryError("link_invalid");
  let u: URL;
  try { u = new URL(s); } catch { throw new VideoEntryError("link_invalid"); }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new VideoEntryError("link_invalid");
  return u.toString();
}

/**
 * Save what the business wrote on one video's card, and embed it. All fields empty and no product: the entry goes.
 * A video in the folder only; a product only from the store's index.
 */
export async function saveVideoEntry(tenantId: string, fileId: string, input: { description?: unknown; whenToSend?: unknown; link?: unknown; productRef?: unknown }): Promise<VideoCard> {
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(fileId)) throw new VideoEntryError("file_invalid");
  const integ = await db.findIntegration(tenantId);
  const m = (integ?.config?.videos ?? null) as VideoManifest | null;
  const file = m && m.folderId === integ?.config?.videoFolderId ? m.files.find((f) => f.fileId === fileId) ?? null : null;
  if (!integ || !file) throw new VideoEntryError("file_not_in_folder", 404);
  const description = String(input.description ?? "").replace(/\s+/g, " ").trim();
  const whenToSend = String(input.whenToSend ?? "").replace(/\s+/g, " ").trim();
  if (description.length > DESCRIPTION_MAX) throw new VideoEntryError("description_too_long");
  if (whenToSend.length > WHEN_MAX) throw new VideoEntryError("when_too_long");
  const link = validLink(input.link);
  const ref = input.productRef == null || input.productRef === "" ? null : String(input.productRef);
  let productTitle: string | null = null;
  if (ref) {
    const p = (await db.products(tenantId)).find((x) => x.productId === ref);
    if (!p) throw new VideoEntryError("product_not_found");
    productTitle = p.title;
  }
  if (!description && !whenToSend && !link && !ref) {
    await db.deleteEntry(tenantId, fileId);
  } else {
    // What the search reads: the description and when to send it, else the product's name.
    const content = [description, whenToSend ? `When to send: ${whenToSend}` : "", productTitle ? `Product: ${productTitle}` : ""].filter(Boolean).join("\n");
    const documentId = await db.upsertEntry({
      tenantId, knowledgeBaseId: String((integ as any).knowledgeBaseId), integrationId: String(integ.id), fileId,
      title: (description || productTitle || file.name).slice(0, 200), content,
      metadata: { fileId, fileName: file.name, integrationId: String(integ.id), description, whenToSend, link, productRef: ref, productTitle, editedAt: new Date().toISOString() },
    });
    await db.embedEntry(documentId).catch((e: any) => console.error(`[product-video] embed ${documentId} failed: ${String(e?.message ?? e).slice(0, 200)}`));
  }
  entryCache.delete(tenantId);
  const view = await videoCards(tenantId);
  const c = view?.cards.find((x) => x.fileId === fileId);
  if (!c) throw new VideoEntryError("file_not_in_folder", 404);
  return c;
}

/**
 * Remove a video's card (2026-12-06): above all one whose file left the folder, which save refuses
 * (file_not_in_folder). The entry's document and its vectors go; the file itself is never touched.
 */
export async function deleteVideoEntry(tenantId: string, fileId: string): Promise<void> {
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(fileId)) throw new VideoEntryError("file_invalid");
  const entries = await db.entries(tenantId);
  if (!entries.some((e) => e.fileId === fileId)) throw new VideoEntryError("entry_not_found", 404);
  await db.deleteEntry(tenantId, fileId);
  entryCache.delete(tenantId);
}

// ── A turn's videos ──────────────────────────────────────────────────────

export interface VideoOffer {
  /** The id the model sends by: V1, V2, V3. */
  id: string;
  fileId: string;
  name: string;
  size: number | null;
  mimeType: string;
  md5: string | null;
  description: string;
  whenToSend: string;
  link: string | null;
  productId: string | null;
  productTitle: string | null;
  why: "product" | "text";
}
export interface VideoPool {
  /** Sendable entries the customer's words matched, best first, with their score. */
  hits: Array<{ entry: VideoEntry; file: VideoFile; score: number }>;
  /** Sendable entries with a confirmed product. */
  linked: Array<{ entry: VideoEntry; file: VideoFile }>;
  /** Files sent in this conversation within VIDEO_RESEND_MS. */
  sent: string[];
}

const entryCache = new Map<string, { at: number; v: VideoEntry[] }>();
async function cachedEntries(tenantId: string): Promise<VideoEntry[]> {
  const hit = entryCache.get(tenantId);
  if (hit && Date.now() - hit.at < MANIFEST_TTL_MS) return hit.v;
  const v = await db.entries(tenantId);
  entryCache.set(tenantId, { at: Date.now(), v });
  return v;
}

/** The sendable entries this employee may read: description or product, file in the folder, not too large. */
async function sendable(tenantId: string, aiAgentId: string | null): Promise<Array<{ entry: VideoEntry; file: VideoFile }>> {
  const m = await videoManifest(tenantId);
  if (!m?.files.length) return [];
  const entries = await cachedEntries(tenantId);
  if (!entries.length) return [];
  const kb = new Set(await db.kbIds(tenantId, aiAgentId));
  const files = new Map(m.files.map((f) => [f.fileId, f]));
  const out: Array<{ entry: VideoEntry; file: VideoFile }> = [];
  for (const e of entries) {
    const f = files.get(e.fileId);
    if (f && kb.has(e.knowledgeBaseId) && videoStatus(f, e) === "ready") out.push({ entry: e, file: f });
  }
  return out;
}

/** What one turn may send: read before the products are known (the engine picks with pickVideoOffers). */
export async function videoPool(a: { tenantId: string; aiAgentId: string | null; conversationId: string; query: string }): Promise<VideoPool | null> {
  const all = await sendable(a.tenantId, a.aiAgentId);
  if (!all.length) return null;
  const withText = all.filter((x) => x.entry.description.trim() || x.entry.whenToSend.trim());
  const q = String(a.query ?? "").trim();
  const [found, sent] = await Promise.all([
    withText.length && q ? db.search(a.tenantId, q.slice(0, 400), [...new Set(withText.map((x) => x.entry.knowledgeBaseId))], 6).catch(() => []) : Promise.resolve([]),
    db.sentRecently(a.tenantId, a.conversationId, new Date(Date.now() - VIDEO_RESEND_MS)).catch(() => [] as string[]),
  ]);
  const byDoc = new Map(withText.map((x) => [x.entry.documentId, x]));
  const hits: VideoPool["hits"] = [];
  for (const h of found) {
    const x = byDoc.get(h.documentId);
    if (x && h.score >= VIDEO_MIN_SCORE && !hits.some((y) => y.entry.fileId === x.entry.fileId)) hits.push({ ...x, score: h.score });
  }
  return { hits, linked: all.filter((x) => x.entry.productRef), sent };
}

/**
 * The turn's closed list: videos confirmed for a product in play first (in the order the products are given), then
 * the customer's words' best matches, none sent here within a day, at most VIDEO_OFFERS_MAX. Pure.
 */
export function pickVideoOffers(pool: VideoPool | null, productRefs: string[], max = VIDEO_OFFERS_MAX): VideoOffer[] {
  if (!pool) return [];
  const sent = new Set(pool.sent);
  const picked: Array<{ entry: VideoEntry; file: VideoFile; why: "product" | "text" }> = [];
  const add = (x: { entry: VideoEntry; file: VideoFile }, why: "product" | "text") => {
    if (picked.length >= max || sent.has(x.file.fileId) || picked.some((y) => y.file.fileId === x.file.fileId)) return;
    picked.push({ ...x, why });
  };
  for (const ref of productRefs.map(String)) for (const x of pool.linked) if (x.entry.productRef === ref) add(x, "product");
  for (const x of pool.hits) add(x, "text");
  return picked.map((x, i) => ({
    id: `V${i + 1}`, fileId: x.file.fileId, name: x.file.name, size: x.file.size, mimeType: x.file.mimeType, md5: x.file.md5,
    description: x.entry.description, whenToSend: x.entry.whenToSend, link: x.entry.link,
    productId: x.entry.productRef, productTitle: x.entry.productTitle, why: x.why,
  }));
}

/** The turn's context block for the list. Pure. */
export function renderVideoOffers(offers: VideoOffer[]): string {
  const lines = offers.map((o) => {
    const shows = o.description || (o.productTitle ? `a video of ${o.productTitle}` : o.name);
    return `${o.id}: shows ${shows}${o.whenToSend ? `; send when ${o.whenToSend}` : ""}${o.productTitle && o.description ? ` (product: ${o.productTitle})` : ""}`;
  });
  return [
    "The business's own videos you may send in this reply, and only these. To send one, set send_video to its id; at most one.",
    "Send one only when the customer's message matches what it shows or its \"send when\", never as filler. Do not write a link to it, and do not say a video is coming unless you set send_video.",
    ...lines,
  ].join("\n");
}

/** The offer the model chose, when its id is in the turn's list; null for anything else. Pure. */
export function chosenVideo(offers: VideoOffer[], id: unknown): VideoOffer | null {
  if (typeof id !== "string") return null;
  const k = id.trim().toUpperCase();
  return offers.find((o) => o.id === k) ?? null;
}

/** A file the worker may cache and send: in the folder, sendable (described or linked), at most VIDEO_MAX_BYTES. */
export async function sendableFile(tenantId: string, fileId: string): Promise<VideoFile | null> {
  const all = await sendable(tenantId, null).catch(() => []);
  return all.find((x) => x.file.fileId === fileId)?.file ?? null;
}

// ── The worker's cache ───────────────────────────────────────────────────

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
