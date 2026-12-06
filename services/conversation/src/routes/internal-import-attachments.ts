import express, { Router, Request, Response } from "express";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { requireInternalKey, safeUploadExtension } from "@chatcenter/shared";
import { sniffVisitorImage, stripImageMetadata } from "../lib/image-metadata";

/**
 * POST /internal/uploads/import-attachment - one attachment from a history import (2026-12-06, Glassix).
 *
 * The ai service runs the import and downloads each attachment while its link is still alive (Glassix links die
 * after a few hours); this service owns the uploads volume, so ai hands the bytes here. Same shape as the visitor
 * image route: internal key, outside /api, raw body (application/octet-stream).
 *
 * The stored extension comes from the `x-file-ext` header through safeUploadExtension (allowlist; anything else is
 * ".bin" and downloads rather than renders). The name on disk is random, never the sender's. An image has its
 * metadata removed (GPS, camera, owner) the same way a visitor image does.
 *
 * Answers { url, byteSize, ext }. 400 no_file, 413 too_large { max }, 503 storage_unavailable.
 */
export const IMPORT_ATTACHMENT_MAX_BYTES = 16 * 1024 * 1024;

export function internalImportAttachmentsRouter(uploadsDir: string): Router {
  const router = Router();
  router.post(
    "/internal/uploads/import-attachment",
    requireInternalKey,
    express.raw({ type: "application/octet-stream", limit: IMPORT_ATTACHMENT_MAX_BYTES + 1 }),
    (req: Request, res: Response) => {
      const buf = Buffer.isBuffer(req.body) ? (req.body as Buffer) : null;
      if (!buf || buf.length === 0) { res.status(400).json({ error: "no_file" }); return; }
      if (buf.length > IMPORT_ATTACHMENT_MAX_BYTES) { res.status(413).json({ error: "too_large", max: IMPORT_ATTACHMENT_MAX_BYTES }); return; }
      const declared = String(req.header("x-file-ext") ?? "");
      const ext = safeUploadExtension(declared.startsWith(".") ? declared : declared ? `.${declared}` : "");
      let bytes = buf;
      const image = sniffVisitorImage(buf);
      if (image) {
        const clean = stripImageMetadata(buf, image);
        if (clean) bytes = clean;
      }
      const name = `${crypto.randomUUID()}${ext}`;
      try {
        fs.writeFileSync(path.join(uploadsDir, name), bytes, { mode: 0o644 });
      } catch (err: any) {
        console.error("[import-attachment] store failed:", err?.code ?? err?.message);
        res.status(503).json({ error: "storage_unavailable" });
        return;
      }
      res.json({ url: `/api/uploads/${name}`, byteSize: bytes.length, ext });
    },
  );
  router.use("/internal/uploads/import-attachment", (err: any, _req: Request, res: Response, next: any) => {
    if (err?.type === "entity.too.large" || err?.status === 413) { res.status(413).json({ error: "too_large", max: IMPORT_ATTACHMENT_MAX_BYTES }); return; }
    next(err);
  });
  return router;
}
