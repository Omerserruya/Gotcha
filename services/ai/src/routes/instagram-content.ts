/**
 * The brand's stories, posts and reels with the products matched to them (2026-12-14, Instagram plan P2, F2.1).
 *
 *   GET  /api/products/instagram-content?kind=story|post|reel&cursor=&limit=
 *        -> { items: [{ id, mediaId, kind, mediaType, thumbnailUrl, permalink, caption, publishedAt, expiresAt,
 *                       matches: [{ productId, title, imageUrl, confidence, status }] }], nextCursor }
 *   POST /api/products/instagram-content/:id/matches/:productId { action: "confirm" | "reject" } -> the item
 *        OWNER and ADMIN only (403 for other roles); 404 when the item or the match is not the tenant's; 409
 *        { error: "not_proposed", status } when the match was already decided.
 *
 * thumbnailUrl is always our own uploads link (the index saves every file), or null when the file could not be saved
 * or a story's file was dropped after it ended. Never Instagram's CDN.
 */
import { Router, Request, Response } from "express";
import { prisma, authenticate, resolveTenant, requireActiveTenant, requireRole } from "@chatcenter/shared";
import { contentPicture } from "../services/visual-match.service";

const router = Router();
router.use(authenticate, resolveTenant, requireActiveTenant());

const KINDS = new Set(["story", "post", "reel"]);
const MATCH_SELECT = { productRef: true, title: true, imageUrl: true, confidence: true, status: true, createdAt: true } as const;
const ITEM_SELECT = {
  id: true, mediaId: true, kind: true, mediaType: true, mediaUrl: true, thumbnailUrl: true, permalink: true, caption: true, publishedAt: true, expiresAt: true,
  matches: { select: MATCH_SELECT, orderBy: [{ confidence: "asc" as const }, { createdAt: "asc" as const }] },
} as const;

export function itemView(row: any) {
  return {
    id: row.id,
    mediaId: row.mediaId,
    kind: row.kind,
    mediaType: row.mediaType,
    thumbnailUrl: contentPicture(row),
    permalink: row.permalink ?? null,
    caption: row.caption ?? null,
    publishedAt: row.publishedAt ?? null,
    expiresAt: row.expiresAt ?? null,
    matches: (row.matches ?? []).map((m: any) => ({ productId: m.productRef, title: m.title, imageUrl: m.imageUrl ?? null, confidence: m.confidence, status: m.status })),
  };
}

router.get("/", async (req: Request, res: Response) => {
  try {
    const tenantId = req.tenantId!;
    const kind = typeof req.query.kind === "string" && KINDS.has(req.query.kind) ? req.query.kind : undefined;
    const limit = Math.min(60, Math.max(1, Number(req.query.limit) || 24));
    const cursor = typeof req.query.cursor === "string" && req.query.cursor ? req.query.cursor : undefined;
    const rows = await prisma.instagramContent.findMany({
      where: { tenantId, ...(kind ? { kind } : {}) },
      select: ITEM_SELECT,
      orderBy: [{ publishedAt: { sort: "desc", nulls: "last" } }, { id: "desc" }],
      take: limit + 1,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    const page = rows.slice(0, limit);
    res.json({ items: page.map(itemView), nextCursor: rows.length > limit ? page[page.length - 1].id : null });
  } catch (err: any) {
    console.error("[instagram-content] list failed:", err?.message);
    res.status(500).json({ error: "list_failed" });
  }
});

router.post("/:id/matches/:productId", requireRole("OWNER", "ADMIN"), async (req: Request, res: Response) => {
  try {
    const tenantId = req.tenantId!;
    const action = req.body?.action;
    if (action !== "confirm" && action !== "reject") return void res.status(400).json({ error: "action must be confirm or reject" });
    const item = await prisma.instagramContent.findFirst({ where: { id: req.params.id, tenantId }, select: { id: true } });
    if (!item) return void res.status(404).json({ error: "not_found" });
    const match = await prisma.instagramContentMatch.findFirst({ where: { tenantId, contentId: item.id, productRef: req.params.productId }, select: { id: true, status: true } });
    if (!match) return void res.status(404).json({ error: "match_not_found" });
    // Only a proposed match is decided, and only once (a second click or a race changes nothing).
    const done = await prisma.instagramContentMatch.updateMany({
      where: { id: match.id, status: "proposed" },
      data: { status: action === "confirm" ? "confirmed" : "rejected", decidedByUserId: req.user?.userId ?? null, decidedAt: new Date() },
    });
    if (!done.count) {
      const now = await prisma.instagramContentMatch.findUnique({ where: { id: match.id }, select: { status: true } });
      return void res.status(409).json({ error: "not_proposed", status: now?.status ?? match.status });
    }
    const row = await prisma.instagramContent.findUnique({ where: { id: item.id }, select: ITEM_SELECT });
    res.json(itemView(row));
  } catch (err: any) {
    console.error("[instagram-content] decide failed:", err?.message);
    res.status(500).json({ error: "decide_failed" });
  }
});

export default router;
