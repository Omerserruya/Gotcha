/**
 * The customer's images reach the model (2026-11-27, Omer's batch item D). The conversation service is a fetch double.
 */
import { describe, it, expect, vi, beforeAll } from "vitest";
import { turnImageParts, isImageRow, MAX_IMAGE_BYTES } from "../services/reply-engine/v3/images";

beforeAll(() => { process.env.CHANNEL_ENCRYPTION_KEY = process.env.CHANNEL_ENCRYPTION_KEY || "test-key-for-media-signatures-0123456789"; });

const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
const ok = (body: Buffer, type = "image/png") => ({ ok: true, headers: { get: (h: string) => (h === "content-type" ? type : h === "content-length" ? String(body.length) : null) }, arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.length) }) as any;
const stored = "/api/uploads/0f8fad5b-d9cb-469f-a165-70867728950e.jpg";

describe("★ turn images", () => {
  it("a stored upload: signed link to the conversation service, the bytes inline as a data URL", async () => {
    const f = vi.fn(async () => ok(png));
    const parts = await turnImageParts("t1", [{ id: "m1", messageType: "image", mediaUrl: stored }], { fetch: f as any, conversationUrl: "http://conv:4002" });
    expect(parts).toHaveLength(1);
    expect(parts[0].image_url.url).toBe(`data:image/png;base64,${png.toString("base64")}`);
    const url = String((f.mock.calls[0] as any)[0]);
    expect(url).toMatch(/^http:\/\/conv:4002\/api\/media\/s\/m1\?exp=\d+&sig=/);
  });
  it("an https provider link goes as it is; no fetch of ours", async () => {
    const f = vi.fn();
    const parts = await turnImageParts("t1", [{ id: "m1", messageType: "image", mediaUrl: "https://scontent.cdninstagram.com/x.jpg" }], { fetch: f as any });
    expect(parts[0].image_url.url).toBe("https://scontent.cdninstagram.com/x.jpg");
    expect(f).not.toHaveBeenCalled();
  });
  it("never a non-image, an http link, a path outside the uploads, a too large or failed read", async () => {
    const big = Buffer.alloc(MAX_IMAGE_BYTES + 1);
    expect(await turnImageParts("t1", [{ id: "m1", messageType: "image", mediaUrl: "http://169.254.169.254/x.jpg" }], { fetch: vi.fn() as any })).toEqual([]);
    expect(await turnImageParts("t1", [{ id: "m1", messageType: "image", mediaUrl: "/api/uploads/../../etc/passwd" }], { fetch: vi.fn() as any })).toEqual([]);
    expect(await turnImageParts("t1", [{ id: "m1", messageType: "image", mediaUrl: stored }], { fetch: vi.fn(async () => ok(big)) as any })).toEqual([]);
    expect(await turnImageParts("t1", [{ id: "m1", messageType: "image", mediaUrl: stored }], { fetch: vi.fn(async () => ok(png, "text/html")) as any })).toEqual([]);
    expect(await turnImageParts("t1", [{ id: "m1", messageType: "image", mediaUrl: stored }], { fetch: vi.fn(async () => { throw new Error("down"); }) as any })).toEqual([]);
    expect(isImageRow({ id: "m", messageType: "document", mediaUrl: "/api/uploads/x.pdf" })).toBe(false);
    expect(isImageRow({ id: "m", messageType: "text", mediaUrl: null })).toBe(false);
  });
  it("at most three, the latest", async () => {
    const rows = [1, 2, 3, 4].map((i) => ({ id: `m${i}`, messageType: "image", mediaUrl: `https://cdn.example/${i}.jpg` }));
    const parts = await turnImageParts("t1", rows);
    expect(parts.map((p) => p.image_url.url)).toEqual(["https://cdn.example/2.jpg", "https://cdn.example/3.jpg", "https://cdn.example/4.jpg"]);
  });
});
