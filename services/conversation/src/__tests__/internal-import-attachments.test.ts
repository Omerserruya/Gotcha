/** A history import's attachment (2026-12-06, Glassix): internal key only, random name, allowlisted extension, image metadata removed. */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import express from "express";
import request from "supertest";
import fs from "fs";
import os from "os";
import path from "path";

vi.mock("@chatcenter/shared", async () => {
  const actual = await vi.importActual<any>("@chatcenter/shared");
  return {
    safeUploadExtension: actual.safeUploadExtension,
    requireInternalKey: (req: any, res: any, next: any) =>
      req.headers["x-internal-key"] === "k" ? next() : res.status(403).json({ error: "Forbidden" }),
  };
});

import { internalImportAttachmentsRouter, IMPORT_ATTACHMENT_MAX_BYTES } from "../routes/internal-import-attachments";

let dir: string;
let app: express.Express;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "imp-att-"));
  app = express();
  app.use(internalImportAttachmentsRouter(dir));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const post = (body: Buffer, ext?: string, key = "k") => {
  const r = request(app).post("/internal/uploads/import-attachment").set("x-internal-key", key).set("content-type", "application/octet-stream");
  if (ext !== undefined) r.set("x-file-ext", ext);
  return r.send(body);
};

describe("POST /internal/uploads/import-attachment", () => {
  it("stores the bytes under a random name with the declared, allowlisted extension", async () => {
    const res = await post(Buffer.from("%PDF-1.4 hello"), ".pdf");
    expect(res.status).toBe(200);
    expect(res.body.url).toMatch(/^\/api\/uploads\/[0-9a-f-]{36}\.pdf$/);
    expect(res.body.ext).toBe(".pdf");
    const name = res.body.url.slice("/api/uploads/".length);
    expect(fs.readFileSync(path.join(dir, name), "utf8")).toBe("%PDF-1.4 hello");
  });
  it("an extension off the allowlist is stored as .bin; one without the dot is accepted", async () => {
    expect((await post(Buffer.from("<html>"), ".html")).body.ext).toBe(".bin");
    expect((await post(Buffer.from("x"), "docx")).body.ext).toBe(".docx");
    expect((await post(Buffer.from("x"))).body.ext).toBe(".bin");
  });
  it("an image loses its metadata", async () => {
    const seg = (marker: number, payload: Buffer) => { const h = Buffer.alloc(4); h[0] = 0xff; h[1] = marker; h.writeUInt16BE(payload.length + 2, 2); return Buffer.concat([h, payload]); };
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8]), seg(0xfe, Buffer.from("CAMERA-SERIAL-123", "latin1")), Buffer.from([0xff, 0xda, 0x00, 0x02, 0x11, 0x22, 0xff, 0xd9])]);
    const res = await post(jpeg, ".jpg");
    expect(res.status).toBe(200);
    const name = res.body.url.slice("/api/uploads/".length);
    expect(fs.readFileSync(path.join(dir, name)).toString("latin1")).not.toContain("CAMERA-SERIAL");
  });
  it("refuses without the internal key, an empty body, and an oversized one", async () => {
    expect((await post(Buffer.from("x"), ".pdf", "nope")).status).toBe(403);
    expect((await post(Buffer.alloc(0), ".pdf")).status).toBe(400);
    const big = await post(Buffer.alloc(IMPORT_ATTACHMENT_MAX_BYTES + 2), ".pdf");
    expect(big.status).toBe(413);
    expect(big.body).toEqual({ error: "too_large", max: IMPORT_ATTACHMENT_MAX_BYTES });
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});
