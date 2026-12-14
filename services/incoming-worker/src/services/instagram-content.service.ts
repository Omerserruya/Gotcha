/**
 * The brand's own Instagram stories, posts and reels, indexed (2026-12-14, Instagram plan B1.5).
 *
 * A customer's "do you have this?" usually points at something the brand published: a story (gone after 24 h), a
 * post or a reel. The DM itself carries only the item's id and an expiring link, so the item is read here ahead of
 * time, its media saved into uploads, and kept per tenant (instagram_content). P2 matches each item to store products
 * once, in services/ai; the inbox shows them (frontend F2.1).
 *
 * The tick (every 20 min): every CONNECTED Instagram account (an account in ERROR is skipped) reads its live stories,
 * and once a day its recent posts and reels. Meta's rate-limit answers back the account off (1 h, doubling, at most
 * 6 h). One log line per tenant per tick. Only our own uploads links and the permalink are kept, never Meta's CDN
 * link; a media that could not be saved records why (download_error). An expired story keeps its row; its files are
 * removed 7 days after it ended.
 *
 * Scope: instagram_business_basic only (what Instagram Login already grants). No product tags: they are not reachable
 * with Instagram Login, so products are matched by sight and caption (P2).
 */
import fs from "fs";
import path from "path";
import axios from "axios";
import { Queue } from "bullmq";
import { prisma, createWorker, decryptCredentials, metaGraphBaseUrl } from "@chatcenter/shared";
import { getRedis } from "@chatcenter/shared/src/lib/redis";
import { storedUploadName } from "@chatcenter/shared/src/lib/media-url";

const REDIS_URL = process.env.REDIS_URL || "redis://localhost:6379";
const QUEUE_NAME = "instagram-content";
const CRON = process.env.INSTAGRAM_CONTENT_CRON || "*/20 * * * *";
const IG_API_URL = process.env.INSTAGRAM_API_URL || "https://graph.instagram.com";
const FB_API_URL = metaGraphBaseUrl(process.env.FACEBOOK_API_URL);
const UPLOADS_DIR = process.env.UPLOADS_DIR || path.resolve(process.cwd(), "uploads");

export const STORY_LIFE_MS = 24 * 60 * 60 * 1000;
export const STORY_FILES_KEPT_MS = 7 * 24 * 60 * 60 * 1000;
export const POSTS_EVERY_S = 24 * 60 * 60;
export const POSTS_LIMIT = 25;
export const BACKOFF_FIRST_S = 60 * 60;
export const BACKOFF_MAX_S = 6 * 60 * 60;
export const MAX_CAPTION = 2200;
/** Meta's "too many calls" answers (Graph error codes) and HTTP 429. */
const RATE_LIMIT_CODES = new Set([4, 17, 32, 613]);

const FIELDS = "id,media_type,media_url,thumbnail_url,permalink,caption,timestamp";

export function contentIndexEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env.INSTAGRAM_CONTENT_INDEX ?? "on").trim().toLowerCase() !== "off";
}

/** One item as Meta lists it. */
export interface MetaMediaItem { id?: string; media_type?: string; media_url?: string; thumbnail_url?: string; permalink?: string; caption?: string; timestamp?: string }

export type SaveMedia = (url: string, kind: "image" | "video") => Promise<{ ok: true; localUrl: string } | { ok: false; reason: string }>;
export interface ContentDeps {
  list?: (base: string, igUserId: string, edge: "stories" | "media", token: string) => Promise<MetaMediaItem[]>;
  save?: SaveMedia;
  db?: any;
  now?: () => number;
}

export class RateLimited extends Error {}

export function isRateLimit(err: any): boolean {
  const code = Number(err?.response?.data?.error?.code);
  return err?.response?.status === 429 || RATE_LIMIT_CODES.has(code);
}

async function listEdge(base: string, igUserId: string, edge: "stories" | "media", token: string): Promise<MetaMediaItem[]> {
  try {
    const r = await axios.get(`${base}/${encodeURIComponent(igUserId)}/${edge}`, {
      params: { fields: FIELDS, ...(edge === "media" ? { limit: POSTS_LIMIT } : {}) },
      headers: { Authorization: `Bearer ${token}` },
      timeout: 10_000,
    });
    return Array.isArray(r.data?.data) ? r.data.data : [];
  } catch (err: any) {
    if (isRateLimit(err)) throw new RateLimited(String(err?.response?.data?.error?.code ?? err?.response?.status));
    throw err;
  }
}

async function defaultSave(url: string, kind: "image" | "video") {
  const { downloadMetaMedia } = await import("../workers/incoming.worker");
  const r = await downloadMetaMedia(url, kind);
  return r.ok ? { ok: true as const, localUrl: r.localUrl } : { ok: false as const, reason: r.reason };
}

/** Meta's media_type as ours: IMAGE, VIDEO, CAROUSEL_ALBUM. */
export function mediaTypeOf(item: MetaMediaItem): "image" | "video" | "carousel" {
  const t = String(item.media_type ?? "").toUpperCase();
  return t === "VIDEO" ? "video" : t === "CAROUSEL_ALBUM" ? "carousel" : "image";
}

/** A post is a reel when its permalink says so (Meta lists reels as VIDEO in /media). */
export function kindOf(edge: "stories" | "media", item: MetaMediaItem): "story" | "post" | "reel" {
  if (edge === "stories") return "story";
  return /instagram\.com\/reels?\//i.test(String(item.permalink ?? "")) ? "reel" : "post";
}

/**
 * One item into instagram_content: its media saved the first time it is seen (and again if that failed), its caption
 * and permalink refreshed every time. Returns whether a new file was saved.
 */
export async function upsertItem(
  acct: { id: string; tenantId: string },
  edge: "stories" | "media",
  item: MetaMediaItem,
  deps: ContentDeps,
): Promise<"new" | "updated" | "skipped"> {
  const db = deps.db ?? prisma;
  const save = deps.save ?? defaultSave;
  if (!item?.id) return "skipped";
  const mediaId = String(item.id).slice(0, 64);
  const kind = kindOf(edge, item);
  const mediaType = mediaTypeOf(item);
  const publishedAt = item.timestamp && !Number.isNaN(Date.parse(item.timestamp)) ? new Date(item.timestamp) : null;
  const caption = typeof item.caption === "string" ? item.caption.slice(0, MAX_CAPTION) : null;
  const permalink = typeof item.permalink === "string" && /^https:\/\//i.test(item.permalink) ? item.permalink : null;
  const existing = await db.instagramContent.findFirst({ where: { tenantId: acct.tenantId, mediaId }, select: { id: true, mediaUrl: true, thumbnailUrl: true } });
  const now = new Date((deps.now ?? Date.now)());

  let mediaUrl: string | null = existing?.mediaUrl ?? null;
  let thumbnailUrl: string | null = existing?.thumbnailUrl ?? null;
  let downloadError: string | null = null;
  if (!mediaUrl && item.media_url) {
    const got = await save(item.media_url, mediaType === "video" ? "video" : "image").catch(() => ({ ok: false as const, reason: "download_failed" }));
    if (got.ok) mediaUrl = got.localUrl; else downloadError = got.reason;
  }
  if (mediaType === "video" && !thumbnailUrl && item.thumbnail_url) {
    const got = await save(item.thumbnail_url, "image").catch(() => ({ ok: false as const, reason: "download_failed" }));
    if (got.ok) thumbnailUrl = got.localUrl; else downloadError ??= `thumbnail_${got.reason}`;
  }
  if (mediaType !== "video") thumbnailUrl ??= mediaUrl;
  if (!mediaUrl && !item.media_url) downloadError ??= "no_media_url";

  const data = {
    kind, mediaType, mediaUrl, thumbnailUrl, downloadError, permalink, caption, publishedAt,
    expiresAt: kind === "story" && publishedAt ? new Date(publishedAt.getTime() + STORY_LIFE_MS) : null,
    fetchedAt: now,
  };
  if (existing) {
    await db.instagramContent.update({ where: { id: existing.id }, data });
    return "updated";
  }
  await db.instagramContent.create({ data: { tenantId: acct.tenantId, channelAccountId: acct.id, mediaId, ...data } });
  return "new";
}

/** Files of stories that ended more than 7 days ago: removed, the row kept (its caption and matches stay). */
export async function dropOldStoryFiles(tenantId: string, deps: ContentDeps & { unlink?: (file: string) => void } = {}): Promise<number> {
  const db = deps.db ?? prisma;
  const before = new Date((deps.now ?? Date.now)() - STORY_FILES_KEPT_MS);
  const rows: any[] = await db.instagramContent.findMany({
    where: { tenantId, kind: "story", expiresAt: { lt: before }, OR: [{ mediaUrl: { not: null } }, { thumbnailUrl: { not: null } }] },
    select: { id: true, mediaUrl: true, thumbnailUrl: true },
    take: 200,
  });
  const unlink = deps.unlink ?? ((f: string) => fs.unlinkSync(f));
  for (const r of rows) {
    for (const u of new Set([r.mediaUrl, r.thumbnailUrl].filter(Boolean))) {
      const name = storedUploadName(u);
      if (name) { try { unlink(path.join(UPLOADS_DIR, name)); } catch { /* already gone */ } }
    }
    await db.instagramContent.update({ where: { id: r.id }, data: { mediaUrl: null, thumbnailUrl: null } });
  }
  return rows.length;
}

export interface AccountResult { stories: number; posts: number; newFiles: number; failed: number; rateLimited: boolean; postsRead: boolean }

/** One account: its live stories, and its posts and reels when they are due. */
export async function indexAccount(
  acct: { id: string; tenantId: string; externalId: string; credentials: unknown },
  opts: { withPosts: boolean },
  deps: ContentDeps = {},
): Promise<AccountResult> {
  const out: AccountResult = { stories: 0, posts: 0, newFiles: 0, failed: 0, rateLimited: false, postsRead: false };
  const creds: any = typeof acct.credentials === "string" ? decryptCredentials(acct.credentials) : acct.credentials;
  const token = creds?.accessToken;
  if (!token) { out.failed++; return out; }
  const base = creds?.igLogin ? IG_API_URL : FB_API_URL;
  const list = deps.list ?? listEdge;
  const edges: Array<"stories" | "media"> = opts.withPosts ? ["stories", "media"] : ["stories"];
  for (const edge of edges) {
    let items: MetaMediaItem[];
    try {
      items = await list(base, acct.externalId, edge, token);
    } catch (err) {
      if (err instanceof RateLimited) { out.rateLimited = true; return out; }
      out.failed++;
      continue;
    }
    if (edge === "media") out.postsRead = true;
    for (const item of items) {
      const r = await upsertItem(acct, edge, item, deps).catch(() => "skipped" as const);
      if (r === "skipped") { out.failed++; continue; }
      if (edge === "stories") out.stories++; else out.posts++;
      if (r === "new") out.newFiles++;
    }
  }
  return out;
}

const backoffKey = (accountId: string) => `igc:backoff:${accountId}`;
const postsKey = (accountId: string) => `igc:posts:${accountId}`;

/** One tick over every connected Instagram account. */
export async function runContentTick(deps: ContentDeps & { redis?: any } = {}): Promise<void> {
  if (!contentIndexEnabled()) return;
  const db = deps.db ?? prisma;
  const r = deps.redis ?? getRedis();
  const accounts: any[] = await db.channelAccount.findMany({
    where: { channel: "INSTAGRAM", isActive: true, connectionStatus: "CONNECTED" },
    select: { id: true, tenantId: true, externalId: true, credentials: true },
  });
  const byTenant = new Map<string, AccountResult & { accounts: number; backedOff: number }>();
  for (const acct of accounts) {
    const t = byTenant.get(acct.tenantId) ?? { stories: 0, posts: 0, newFiles: 0, failed: 0, rateLimited: false, postsRead: false, accounts: 0, backedOff: 0 };
    byTenant.set(acct.tenantId, t);
    t.accounts++;
    if (await r.get(backoffKey(acct.id)).catch(() => null)) { t.backedOff++; continue; }
    const withPosts = !(await r.get(postsKey(acct.id)).catch(() => null));
    const res = await indexAccount(acct, { withPosts }, deps).catch(() => ({ stories: 0, posts: 0, newFiles: 0, failed: 1, rateLimited: false, postsRead: false }));
    if (res.rateLimited) {
      const prev = Number(await r.get(`${backoffKey(acct.id)}:last`).catch(() => 0)) || 0;
      const next = Math.min(BACKOFF_MAX_S, prev ? prev * 2 : BACKOFF_FIRST_S);
      await r.set(backoffKey(acct.id), "1", "EX", next).catch(() => undefined);
      await r.set(`${backoffKey(acct.id)}:last`, String(next), "EX", BACKOFF_MAX_S * 2).catch(() => undefined);
    } else {
      await r.del(`${backoffKey(acct.id)}:last`).catch(() => undefined);
      if (res.postsRead) await r.set(postsKey(acct.id), "1", "EX", POSTS_EVERY_S).catch(() => undefined);
    }
    t.stories += res.stories; t.posts += res.posts; t.newFiles += res.newFiles; t.failed += res.failed; t.rateLimited ||= res.rateLimited;
  }
  for (const [tenantId, t] of byTenant) {
    const dropped = await dropOldStoryFiles(tenantId, deps).catch(() => 0);
    console.log(`[instagram-content] tenant=${tenantId} accounts=${t.accounts} stories=${t.stories} posts=${t.posts} new_files=${t.newFiles} failed=${t.failed}${t.backedOff ? ` backed_off=${t.backedOff}` : ""}${t.rateLimited ? " rate_limited" : ""}${dropped ? ` old_story_files_dropped=${dropped}` : ""}`);
  }
}

let started = false;
export async function startInstagramContentScheduler(): Promise<void> {
  if (started || !contentIndexEnabled()) return;
  started = true;
  const queue = new Queue(QUEUE_NAME, { connection: { url: REDIS_URL } });
  await queue
    .add("content-tick", { type: "content_tick" }, { repeat: { pattern: CRON }, jobId: "instagram-content-tick", removeOnComplete: { count: 10 }, removeOnFail: { count: 20 } })
    .catch((err) => console.error("[instagram-content] failed to schedule tick:", err?.message));
  // Spans tenants (createWorker runs it with cross-tenant access); one tick at a time.
  createWorker(QUEUE_NAME, async () => { await runContentTick(); }, 1);
  console.log(`[instagram-content] scheduler started (cron="${CRON}")`);
}
