/**
 * The incoming worker's side of the business's videos (2026-12-02; v2 2026-12-06: any sendable video, not only a matched one). Internal only (X-Internal-Key). The worker owns the
 * uploads volume, so it keeps the cached files; this service owns the Drive grant and the manifest.
 *   POST /api/internal/videos/reserve  { tenantId, fileId, bytes? }  -> cached entry, or what to evict before caching
 *   GET  /api/internal/videos/content?tenantId&fileId                  -> the file's bytes from Drive (read-only)
 *   POST /api/internal/videos/cache    { tenantId, added?, touched?, evicted? } -> the manifest's cache size
 */
import { Router, Request, Response } from "express";
import { Readable } from "stream";
import { prisma, requireInternalKey } from "@chatcenter/shared";
import { videoManifest, recordVideoCache, evictionsFor, sendableFile, VIDEO_MAX_BYTES, VIDEO_CACHE_CAP_BYTES } from "../services/product-video.service";
import { downloadDriveFile } from "../services/google-drive.service";

const router = Router();
router.use(requireInternalKey);

const ID = /^[A-Za-z0-9_-]{5,200}$/;
const TENANT = /^[A-Za-z0-9_-]{5,64}$/;

router.post("/reserve", async (req: Request, res: Response) => {
  const tenantId = String(req.body?.tenantId ?? ""), fileId = String(req.body?.fileId ?? "");
  if (!TENANT.test(tenantId) || !ID.test(fileId)) { res.status(400).json({ error: "bad request" }); return; }
  // Only a video the business described or linked to a product (v2, 2026-12-06), still in the folder.
  const m = await videoManifest(tenantId).catch(() => null);
  const f = m ? await sendableFile(tenantId, fileId) : null;
  if (!m || !f) { res.status(404).json({ error: "not in the videos folder" }); return; }
  const size = f.size ?? Number(req.body?.bytes ?? 0);
  if (!size || size > VIDEO_MAX_BYTES) { res.status(413).json({ error: "too large" }); return; }
  const cached = m.cache.find((c) => c.fileId === fileId && (c.md5 ?? null) === (f.md5 ?? null)) ?? null;
  if (cached) { res.json({ cached, file: f }); return; }
  // A stale copy of the same file (it was replaced in Drive) goes too.
  const stale = m.cache.filter((c) => c.fileId === fileId);
  const evict = [...stale, ...evictionsFor(m.cache.filter((c) => c.fileId !== fileId), size, VIDEO_CACHE_CAP_BYTES)];
  res.json({ cached: null, file: f, evict: evict.map((c) => c.upload), capBytes: VIDEO_CACHE_CAP_BYTES });
});

router.get("/content", async (req: Request, res: Response) => {
  const tenantId = String(req.query.tenantId ?? ""), fileId = String(req.query.fileId ?? "");
  if (!TENANT.test(tenantId) || !ID.test(fileId)) { res.status(400).json({ error: "bad request" }); return; }
  try {
    const m = await videoManifest(tenantId);
    const f = m ? await sendableFile(tenantId, fileId) : null;
    if (!f || (f.size != null && f.size > VIDEO_MAX_BYTES)) { res.status(404).json({ error: "not in the videos folder" }); return; }
    const integ: any = await (prisma as any).knowledgeIntegration.findFirst({ where: { tenantId, provider: "google_drive", isActive: true, config: { path: ["videoFolderId"], equals: m!.folderId } as any } });
    if (!integ) { res.status(404).json({ error: "no connection" }); return; }
    const drive = await downloadDriveFile(integ, fileId);
    res.setHeader("Content-Type", f.mimeType || "application/octet-stream");
    if (f.size != null) res.setHeader("Content-Length", String(f.size));
    if (!drive.body) { res.status(502).end(); return; }
    Readable.fromWeb(drive.body as any).on("error", () => res.destroy()).pipe(res);
  } catch (e: any) {
    console.error(`[product-video] content tenant=${tenantId} file=${fileId}: ${String(e?.message ?? e).slice(0, 200)}`);
    if (!res.headersSent) res.status(502).json({ error: "drive read failed" });
  }
});

router.post("/cache", async (req: Request, res: Response) => {
  const tenantId = String(req.body?.tenantId ?? "");
  if (!TENANT.test(tenantId)) { res.status(400).json({ error: "bad request" }); return; }
  const a = req.body?.added;
  const added = a && ID.test(String(a.fileId)) && /^[0-9a-f-]{36}\.[A-Za-z0-9]{1,8}$/.test(String(a.upload)) && Number(a.bytes) > 0
    ? { fileId: String(a.fileId), md5: a.md5 ? String(a.md5) : null, upload: String(a.upload), bytes: Number(a.bytes), lastSentAt: new Date().toISOString() } : null;
  const touched = typeof req.body?.touched === "string" ? req.body.touched : null;
  const evicted = Array.isArray(req.body?.evicted) ? req.body.evicted.map(String).slice(0, 500) : [];
  const m = await recordVideoCache(tenantId, { added, touched, evicted }).catch(() => null);
  if (m) console.log(`[product-video] tenant=${tenantId} cache ${m.cacheBytes} bytes in ${m.cache.length} file(s)${added ? `, added ${added.fileId}` : ""}${evicted.length ? `, evicted ${evicted.length}` : ""}`);
  res.json({ cacheBytes: m?.cacheBytes ?? null });
});

export default router;
