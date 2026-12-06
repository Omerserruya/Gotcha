import express, { Router, Request, Response } from "express";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { requireInternalKey } from "@chatcenter/shared";
import { sniffVisitorImage, stripImageMetadata, VISITOR_IMAGE_EXT } from "../lib/image-metadata";

/**
 * POST /internal/uploads/visitor-image - a website or Shopify chat visitor's image (2026-12-02, widget images).
 *
 * The ai service owns the public widget routes and checks the visitor's session; this service owns the uploads
 * volume, so ai hands the bytes here (internal key, outside /api so the gateway never routes to it). The body is the
 * raw file (application/octet-stream). Its type is read from the bytes (JPEG, PNG, WebP, GIF only), its metadata is
 * removed (lib/image-metadata.ts: GPS, camera, owner; the orientation kept), and it is stored under a random name in
 * the uploads directory, the same place and shape as every inbound attachment ("/api/uploads/<uuid>.<ext>"), so the
 * inbox shows it and the bot reads it through the signed media path. Static files are served with no listing.
 *
 * Answers { url, mimeType, byteSize } (the size after stripping). 413 too_large { max }, 415 unsupported_type.
 */
export const VISITOR_IMAGE_MAX_BYTES = 5 * 1024 * 1024;

export function internalVisitorImagesRouter(uploadsDir: string): Router {
  const router = Router();
  router.post(
    "/internal/uploads/visitor-image",
    requireInternalKey,
    express.raw({ type: "application/octet-stream", limit: VISITOR_IMAGE_MAX_BYTES + 1 }),
    (req: Request, res: Response) => {
      const buf = Buffer.isBuffer(req.body) ? (req.body as Buffer) : null;
      if (!buf || buf.length === 0) { res.status(400).json({ error: "no_file" }); return; }
      if (buf.length > VISITOR_IMAGE_MAX_BYTES) { res.status(413).json({ error: "too_large", max: VISITOR_IMAGE_MAX_BYTES }); return; }
      const type = sniffVisitorImage(buf);
      if (!type) { res.status(415).json({ error: "unsupported_type" }); return; }
      const clean = stripImageMetadata(buf, type);
      if (!clean) { res.status(415).json({ error: "unsupported_type" }); return; }
      const name = `${crypto.randomUUID()}${VISITOR_IMAGE_EXT[type]}`;
      try {
        fs.writeFileSync(path.join(uploadsDir, name), clean, { mode: 0o644 });
      } catch (err: any) {
        console.error("[visitor-image] store failed:", err?.code ?? err?.message);
        res.status(503).json({ error: "storage_unavailable" });
        return;
      }
      res.json({ url: `/api/uploads/${name}`, mimeType: type, byteSize: clean.length });
    },
  );
  // A body over the limit: express.raw throws 413 before the handler.
  router.use("/internal/uploads/visitor-image", (err: any, _req: Request, res: Response, next: any) => {
    if (err?.type === "entity.too.large" || err?.status === 413) { res.status(413).json({ error: "too_large", max: VISITOR_IMAGE_MAX_BYTES }); return; }
    next(err);
  });
  return router;
}
