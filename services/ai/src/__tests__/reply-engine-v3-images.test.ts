/**
 * The customer's images reach the model (2026-11-27, Omer's batch item D). The conversation service is a fetch double.
 */
import { describe, it, expect, vi, beforeAll } from "vitest";
import { turnImageParts, turnImages, isImageRow, sniffImage, providerCdn, MAX_IMAGE_BYTES } from "../services/reply-engine/v3/images";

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
  it("an Instagram or Messenger CDN link is read by us, like an upload (2026-11-30: an expired link left the model blind)", async () => {
    const f = vi.fn(async () => ok(png));
    const parts = await turnImageParts("t1", [{ id: "m1", messageType: "image", mediaUrl: "https://scontent.cdninstagram.com/x.jpg" }], { fetch: f as any });
    expect(parts[0].image_url.url).toBe(`data:image/png;base64,${png.toString("base64")}`);
    expect(String((f.mock.calls[0] as any)[0])).toBe("https://scontent.cdninstagram.com/x.jpg");
    expect(providerCdn("https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=1")).toBe(true);
    expect(providerCdn("https://scontent-tlv1-1.xx.fbcdn.net/v/t1.jpg")).toBe(true);
    expect(providerCdn("https://evil.example/fbcdn.net.jpg")).toBe(false);
    expect(providerCdn("http://scontent.cdninstagram.com/x.jpg")).toBe(false);
  });
  it("any other https link goes as it is; no fetch of ours", async () => {
    const f = vi.fn();
    const parts = await turnImageParts("t1", [{ id: "m1", messageType: "image", mediaUrl: "https://cdn.example/x.jpg" }], { fetch: f as any });
    expect(parts[0].image_url.url).toBe("https://cdn.example/x.jpg");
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

describe("★ the bytes decide, and every miss has a reason (2026-11-30, Alea)", () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46]);
  const heic = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypheic"), Buffer.alloc(8)]);
  it("a JPEG served as octet-stream is attached as a JPEG", async () => {
    const r = await turnImages("t1", [{ id: "m1", messageType: "image", mediaUrl: stored }], { fetch: vi.fn(async () => ok(jpeg, "application/octet-stream")) as any, conversationUrl: "http://conv:4002" });
    expect(r.attached).toEqual(["m1"]);
    expect(r.parts[0].image_url.url).toMatch(/^data:image\/jpeg;base64,/);
  });
  it("HEIC is sniffed and reported, never sent as something the model cannot read", async () => {
    expect(sniffImage(heic)).toBe("image/heic");
    const r = await turnImages("t1", [{ id: "m1", messageType: "image", mediaUrl: stored }], { fetch: vi.fn(async () => ok(heic, "application/octet-stream")) as any });
    expect(r.parts).toEqual([]);
    expect(r.failed).toEqual([{ id: "m1", reason: "unsupported_format", detail: "image/heic" }]);
  });
  it("a failed read says why: status, too large, not an image, thrown", async () => {
    const no = (status: number) => ({ ok: false, status, headers: { get: () => null }, arrayBuffer: async () => new ArrayBuffer(0) }) as any;
    const row = [{ id: "m1", messageType: "image", mediaUrl: stored }];
    expect((await turnImages("t1", row, { fetch: vi.fn(async () => no(404)) as any })).failed).toEqual([{ id: "m1", reason: "status", detail: "404" }]);
    expect((await turnImages("t1", row, { fetch: vi.fn(async () => ok(Buffer.alloc(MAX_IMAGE_BYTES + 1))) as any })).failed[0].reason).toBe("too_large");
    expect((await turnImages("t1", row, { fetch: vi.fn(async () => ok(Buffer.from("<html>"), "text/html")) as any })).failed[0].reason).toBe("not_image");
    expect((await turnImages("t1", row, { fetch: vi.fn(async () => { throw new Error("down"); }) as any })).failed[0].reason).toBe("fetch_failed");
    const expired = await turnImages("t1", [{ id: "m2", messageType: "image", mediaUrl: "https://scontent.cdninstagram.com/x.jpg" }], { fetch: vi.fn(async () => no(403)) as any });
    expect(expired.failed).toEqual([{ id: "m2", reason: "status", detail: "403" }]);
    const away = await turnImages("t1", [{ id: "m3", messageType: "image", mediaUrl: "https://scontent.cdninstagram.com/x.jpg" }], { fetch: vi.fn(async () => ({ ...ok(png), url: "https://elsewhere.example/x.png" })) as any });
    expect(away.failed).toEqual([{ id: "m3", reason: "not_fetchable", detail: "redirected" }]);
  });
});
