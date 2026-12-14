/**
 * The stories, posts and reels customers write about, recorded when they do (2026-12-14, Instagram plan B1.5; Omer:
 * on demand only, no polling of the brand's account).
 *
 * A DM that replies to a story, shares a post or a reel, or mentions the brand in the customer's own story carries
 * the item's id and a link that expires (a story's in about 24 h). At arrival (storeIgContext) the item is saved into
 * our uploads and recorded here, keyed by its media id (instagram_content): the next customer who writes about the same
 * item reuses the saved file, even after Meta's link has expired. Then services/ai is asked, fire and forget, to match
 * it to the store's products (one model run per media id, cached there); the owner confirms or rejects the proposals.
 *
 * So the table holds only what customers engaged with. Meta's CDN link is never stored. Never throws.
 */
import { prisma, getInternalServiceKey } from "@chatcenter/shared";

const AI_SERVICE_URL = process.env.AI_SERVICE_URL || "http://ai:4006";
export const MATCH_REQUEST_MS = 5000;

export type IgRefKind = "story_reply" | "story_mention" | "post_share" | "reel_share";

/** The DM's reference as the table's kind: the brand's story, post or reel, or the customer's own story (a mention). */
export function contentKind(kind: IgRefKind): "story" | "post" | "reel" | "mention" {
  return kind === "story_reply" ? "story" : kind === "post_share" ? "post" : kind === "reel_share" ? "reel" : "mention";
}

export interface ContentDeps { db?: any; fetch?: typeof fetch }

/** The file already saved for this media id, when an earlier DM saved it. */
export async function savedContent(tenantId: string, mediaId: string, deps: ContentDeps = {}): Promise<{ id: string; mediaType: string | null; mediaUrl: string; caption: string | null } | null> {
  const db = deps.db ?? prisma;
  const row = await db.instagramContent
    .findFirst({ where: { tenantId, mediaId }, select: { id: true, mediaType: true, mediaUrl: true, caption: true } })
    .catch(() => null);
  if (!row?.mediaUrl) return null;
  return { id: row.id, mediaType: row.mediaType ?? null, mediaUrl: row.mediaUrl, caption: row.caption ?? null };
}

/** The item recorded (created, or its file and caption filled in when they were missing). Returns its id. */
export async function recordContent(
  ctx: { tenantId: string; channelAccountId: string | null },
  item: { kind: IgRefKind; mediaId: string; mediaType?: string; mediaUrl?: string; caption?: string; downloadError?: string | null },
  at: Date,
  deps: ContentDeps = {},
): Promise<string | null> {
  const db = deps.db ?? prisma;
  const mediaType = item.mediaType ?? null;
  const files = item.mediaUrl
    ? { mediaUrl: item.mediaUrl, thumbnailUrl: mediaType === "video" ? null : item.mediaUrl, downloadError: null }
    : { downloadError: item.downloadError ?? null };
  try {
    const existing = await db.instagramContent.findFirst({ where: { tenantId: ctx.tenantId, mediaId: item.mediaId }, select: { id: true, mediaUrl: true, caption: true } });
    if (existing) {
      if (existing.mediaUrl && (existing.caption || !item.caption)) return existing.id;
      await db.instagramContent.update({
        where: { id: existing.id },
        data: { ...(existing.mediaUrl ? {} : { ...files, mediaType }), ...(!existing.caption && item.caption ? { caption: item.caption } : {}), fetchedAt: at },
      });
      return existing.id;
    }
    if (!ctx.channelAccountId) return null;
    const row = await db.instagramContent.create({
      data: {
        tenantId: ctx.tenantId, channelAccountId: ctx.channelAccountId, mediaId: item.mediaId, kind: contentKind(item.kind),
        mediaType, mediaUrl: null, thumbnailUrl: null, ...files, caption: item.caption ?? null, fetchedAt: at,
      },
      select: { id: true },
    });
    return row.id;
  } catch (err: any) {
    // Two DMs about the same item at once: the other one recorded it.
    if (err?.code === "P2002") {
      const again = await db.instagramContent.findFirst({ where: { tenantId: ctx.tenantId, mediaId: item.mediaId }, select: { id: true } }).catch(() => null);
      return again?.id ?? null;
    }
    console.warn(`[instagram-content] record failed tenant=${ctx.tenantId}: ${err?.message ?? err}`);
    return null;
  }
}

/** services/ai matches the item to the store's products, in the background; the DM's turn never waits for it. */
export async function requestContentMatch(tenantId: string, contentId: string, deps: ContentDeps = {}): Promise<boolean> {
  return Promise.resolve().then(() => (deps.fetch ?? fetch)(`${AI_SERVICE_URL.replace(/\/$/, "")}/api/internal/instagram-content/match`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Internal-Key": getInternalServiceKey() },
    body: JSON.stringify({ tenantId, contentId }),
    signal: AbortSignal.timeout(MATCH_REQUEST_MS),
  }))
    .then((r) => r.ok)
    .catch(() => false);
}
