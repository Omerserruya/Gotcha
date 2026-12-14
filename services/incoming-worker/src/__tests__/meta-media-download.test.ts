/**
 * Instagram and Messenger media saved into uploads when it arrives (B0.1, 2026-12-14): Meta's CDN links expire, so a
 * linked image or voice note was gone from the inbox and the AI's history after a few days. Fails soft: on any miss
 * the caller keeps the CDN link, as before.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import os from "os";
import path from "path";

process.env.UPLOADS_DIR = path.join(os.tmpdir(), "ig-media-test-unused");
vi.mock("@chatcenter/shared", async () => {
  const actual = await vi.importActual<any>("@chatcenter/shared");
  return { ...actual, prisma: {}, createWorker: vi.fn(), reportOperationalFailure: vi.fn() };
});

import { downloadMetaMedia, storeIgContext, META_MEDIA_CAPS } from "../workers/incoming.worker";

const CDN = "https://scontent.cdninstagram.com/v/t51/abc.jpg?oh=x";
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);

function deps(over: { size?: number | null; mime?: string | null; body?: Buffer; ct?: string; getThrows?: Error; writeThrows?: Error } = {}) {
  const writes: Array<[string, Buffer]> = [];
  const gets: string[] = [];
  return {
    writes, gets,
    head: async () => ({ mime: over.mime === undefined ? "image/jpeg" : over.mime, size: over.size === undefined ? jpeg.length : over.size }),
    get: async (u: string) => { gets.push(u); if (over.getThrows) throw over.getThrows; return { data: over.body ?? jpeg, contentType: over.ct ?? "image/jpeg" }; },
    write: (f: string, d: Buffer) => { if (over.writeThrows) throw over.writeThrows; writes.push([f, d]); },
  };
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("downloadMetaMedia", () => {
  it("★ an Instagram photo is written under a uuid and served from uploads, with its facts", async () => {
    const d = deps();
    const r = await downloadMetaMedia(CDN, "image", { at: new Date("2026-12-14T10:00:00Z") }, d);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.localUrl).toMatch(/^\/api\/uploads\/[0-9a-f-]{36}\.jpg$/);
    expect(r.displayName).toBe("image-2026-12-14.jpg");
    expect(r.media).toEqual({ mimeType: "image/jpeg", byteSize: jpeg.length, originalName: null });
    expect(d.writes).toHaveLength(1);
    expect(path.basename(d.writes[0][0])).toBe(r.localUrl.split("/").pop());
  });

  it("an Instagram voice note (audio/mp4) is stored as .m4a", async () => {
    const r = await downloadMetaMedia("https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=1", "audio", {}, deps({ mime: "audio/mp4", ct: "audio/mp4" }));
    expect(r.ok && r.localUrl.endsWith(".m4a")).toBe(true);
  });

  it("a sender's file name is kept for people, never for the stored file", async () => {
    const r = await downloadMetaMedia("https://cdn.fbsbx.com/v/x.pdf", "document", { fileName: "../quote.html" }, deps({ mime: "application/pdf", ct: "application/pdf" }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.displayName).toBe(".._quote.html");
    expect(r.localUrl).toMatch(/\.bin$/); // .html is never an allowed stored extension
  });

  it("over the kind's cap by HEAD: not fetched, the link stays", async () => {
    const d = deps({ size: META_MEDIA_CAPS.image + 1 });
    const r = await downloadMetaMedia(CDN, "image", {}, d);
    expect(r).toMatchObject({ ok: false, reason: "too_large", media: { byteSize: META_MEDIA_CAPS.image + 1 } });
    expect(d.gets).toHaveLength(0);
  });

  it("a host that is not Meta's is never fetched", async () => {
    const d = deps();
    expect(await downloadMetaMedia("https://evil.example/x.jpg", "image", {}, d)).toMatchObject({ ok: false, reason: "not_meta" });
    expect(await downloadMetaMedia("http://scontent.cdninstagram.com/x.jpg", "image", {}, d)).toMatchObject({ ok: false, reason: "not_meta" });
    expect(d.gets).toHaveLength(0);
  });

  it("a failed download or an unwritable volume falls back, never throws", async () => {
    expect(await downloadMetaMedia(CDN, "image", {}, deps({ getThrows: new Error("timeout of 15000ms exceeded") }))).toMatchObject({ ok: false, reason: "download_failed" });
    expect(await downloadMetaMedia(CDN, "image", {}, deps({ getThrows: new Error("maxContentLength size of 10485760 exceeded") }))).toMatchObject({ ok: false, reason: "too_large" });
    expect(await downloadMetaMedia(CDN, "image", {}, deps({ body: Buffer.alloc(0) }))).toMatchObject({ ok: false, reason: "download_failed" });
    const eacces = Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    expect(await downloadMetaMedia(CDN, "image", {}, deps({ writeThrows: eacces }))).toMatchObject({ ok: false, reason: "storage_failed" });
  });
});

describe("storeIgContext (B1.2): the story or post a DM refers to, saved before Meta's link expires", () => {
  const at = new Date("2026-12-14T10:00:00Z");

  it("★ a reply to the brand's story: the story image is saved and Meta's link is not kept", async () => {
    const d = deps();
    const r = await storeIgContext({ kind: "story_reply", mediaId: "st1", url: "https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=st1" }, at, d);
    expect(r).toMatchObject({ kind: "story_reply", mediaId: "st1", mediaType: "image" });
    expect(r!.mediaUrl).toMatch(/^\/api\/uploads\/[0-9a-f-]{36}\.jpg$/);
    expect(JSON.stringify(r)).not.toContain("fbsbx");
  });

  it("a video story is saved as a video", async () => {
    const r = await storeIgContext({ kind: "story_mention", url: "https://scontent.cdninstagram.com/v.mp4" }, at, deps({ mime: "video/mp4", ct: "video/mp4" }));
    expect(r).toMatchObject({ kind: "story_mention", mediaType: "video" });
    expect(r!.mediaUrl).toMatch(/\.mp4$/);
  });

  it("an expired story: marked expired, no link", async () => {
    const r = await storeIgContext({ kind: "story_reply", url: "https://lookaside.fbsbx.com/x" }, at, deps({ mime: null, size: null, getThrows: new Error("Request failed with status code 404") }));
    expect(r).toEqual({ kind: "story_reply", expired: true });
  });

  it("a shared post with no link keeps its caption; junk is dropped", async () => {
    expect(await storeIgContext({ kind: "post_share", caption: "new drop", mediaId: "p9" }, at, deps())).toEqual({ kind: "post_share", caption: "new drop", mediaId: "p9" });
    expect(await storeIgContext({ kind: "other", url: "https://x" }, at, deps())).toBeNull();
    expect(await storeIgContext(null, at, deps())).toBeNull();
  });
});

describe("storeIgContext with its owner (B1.5, on demand): recorded once per media id, matched in services/ai", () => {
  const at = new Date("2026-12-14T10:00:00Z");
  const owner = { tenantId: "T1", channelAccountId: "A1" };
  function contentDb() {
    const rows: any[] = [];
    return {
      rows,
      instagramContent: {
        findFirst: vi.fn(async (a: any) => rows.find((r) => r.tenantId === a.where.tenantId && r.mediaId === a.where.mediaId) ?? null),
        create: vi.fn(async (a: any) => { const r = { id: `c${rows.length + 1}`, ...a.data }; rows.push(r); return { id: r.id }; }),
        update: vi.fn(async (a: any) => { Object.assign(rows.find((r) => r.id === a.where.id), a.data); }),
      },
    };
  }
  const okFetch = () => vi.fn(async () => ({ ok: true }) as any);

  it("★ the first DM about a story saves it, records it and asks for the match; the second reuses the file, no download", async () => {
    const db = contentDb();
    const f = okFetch();
    const d1 = deps();
    const first = await storeIgContext({ kind: "story_reply", mediaId: "st1", url: "https://lookaside.fbsbx.com/a" }, at, { ...d1, content: { db, fetch: f } }, owner);
    await new Promise((r) => setTimeout(r, 0));
    expect(db.rows[0]).toMatchObject({ tenantId: "T1", channelAccountId: "A1", mediaId: "st1", kind: "story", mediaType: "image", mediaUrl: first!.mediaUrl });
    expect(f).toHaveBeenCalledTimes(1);
    expect(JSON.parse((f.mock.calls[0] as any)[1].body)).toEqual({ tenantId: "T1", contentId: "c1" });
    // Next day: Meta's link is dead; the saved file answers.
    const d2 = deps({ getThrows: new Error("404") });
    const second = await storeIgContext({ kind: "story_reply", mediaId: "st1", url: "https://lookaside.fbsbx.com/a" }, at, { ...d2, content: { db, fetch: f } }, owner);
    expect(second).toMatchObject({ mediaUrl: first!.mediaUrl, mediaType: "image" });
    expect(second!.expired).toBeUndefined();
    expect(d2.gets).toEqual([]);
    // Asked again (services/ai skips a matched item and answers a tried one from its cache): a lost request heals.
    await new Promise((r) => setTimeout(r, 0));
    expect(f).toHaveBeenCalledTimes(2);
  });

  it("an expired link is recorded with why, and no match is asked for", async () => {
    const db = contentDb();
    const f = okFetch();
    const r = await storeIgContext({ kind: "post_share", mediaId: "p1", url: "https://lookaside.fbsbx.com/x", caption: "new drop" }, at, { ...deps({ mime: null, size: null, getThrows: new Error("404") }), content: { db, fetch: f } }, owner);
    expect(r).toMatchObject({ expired: true });
    expect(db.rows[0]).toMatchObject({ kind: "post", mediaUrl: null, downloadError: "download_failed", caption: "new drop" });
    expect(f).not.toHaveBeenCalled();
  });

  it("a mention is the customer's own story; a failing match request never breaks the DM", async () => {
    const db = contentDb();
    const f = vi.fn(async () => { throw new Error("ai down"); });
    const r = await storeIgContext({ kind: "story_mention", mediaId: "m1", url: "https://lookaside.fbsbx.com/m" }, at, { ...deps(), content: { db, fetch: f as any } }, owner);
    await new Promise((res) => setTimeout(res, 0));
    expect(r!.mediaUrl).toBeTruthy();
    expect(db.rows[0].kind).toBe("mention");
  });
});
