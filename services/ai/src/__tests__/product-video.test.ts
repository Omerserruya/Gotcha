/**
 * Videos per product (2026-12-02): name matching against the catalogue (exact, never a guess), the manifest on the
 * Drive integration, the cache record and its per-tenant cap.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { normalizeVideoName, titleKeys, matchVideos, syncVideoManifest, videoForProduct, recordVideoCache, evictionsFor, _setVideoDeps, VIDEO_MAX_BYTES } from "../services/product-video.service";

const P = [
  { productId: "1", title: "חרדון מזוקן – Bearded Dragon" },
  { productId: "2", title: "נחש תירס – Corn Snake" },
  { productId: "3", title: "גקו" },
  { productId: "4", title: "גקו" },
  { productId: "5", title: "טרריום 45×45×60 – Exo Terra Pro Terrarium Small Tall" },
];
const file = (id: string, name: string, size = 1_000_000, md5: string | null = "m") => ({ id, name, mimeType: "video/mp4", size, md5, modifiedTime: null });

describe("matching a file name to one product", () => {
  it("normalises case, punctuation, dashes, points and the extension", () => {
    expect(normalizeVideoName("Bearded_Dragon.MP4", true)).toBe("bearded dragon");
    expect(normalizeVideoName("חֲרְדוֹן  מזוקן")).toBe("חרדון מזוקן");
    expect(titleKeys("חרדון מזוקן – Bearded Dragon")).toEqual(["חרדון מזוקן bearded dragon", "חרדון מזוקן", "bearded dragon"]);
  });
  it("matches the whole title or one side of its dash, exactly", () => {
    const m = matchVideos([file("a1", "חרדון מזוקן.mp4"), file("a2", "Corn Snake.mov"), file("a3", "טרריום 45×45×60.mp4")], P);
    expect(m.map((x) => x.productId)).toEqual(["1", "2", "5"]);
    expect(m[0].productTitle).toBe("חרדון מזוקן – Bearded Dragon");
  });
  it("never guesses: no match, or two products with the name, is no video", () => {
    const [none, several, partial] = matchVideos([file("b1", "חרדון.mp4"), file("b2", "גקו.mp4"), file("b3", "נחש.mp4")], P);
    expect(none).toMatchObject({ productId: null, why: "none", suggestion: "חרדון מזוקן – Bearded Dragon" });
    expect(several).toMatchObject({ productId: null, why: "several" });
    expect(partial.productId).toBeNull();
  });
});

describe("the manifest on the Drive integration", () => {
  let saved: any;
  let config: any;
  beforeEach(() => {
    saved = null;
    config = { videoFolderId: "folder1", videos: { folderId: "folder1", syncedAt: "x", files: [], cache: [{ fileId: "a1", md5: "m", upload: "11111111-1111-1111-1111-111111111111.mp4", bytes: 1000, lastSentAt: "2026-12-01T00:00:00Z" }], cacheBytes: 1000 } };
    _setVideoDeps({
      findIntegration: async () => ({ id: "i1", tenantId: "t1", knowledgeBaseId: "kb", credentials: {}, config }),
      saveConfig: async (_id, c) => { saved = c; config = c; },
      products: async () => P,
      list: async () => [file("a1", "חרדון מזוקן.mp4"), file("a9", "unknown.mp4"), file("big", "נחש תירס.mp4", VIDEO_MAX_BYTES + 1)],
    });
  });
  it("lists, matches and keeps the cache record", async () => {
    const m = await syncVideoManifest("t1");
    expect(m!.files.filter((f) => f.productId).map((f) => f.fileId)).toEqual(["a1", "big"]);
    expect(saved.videos.cache).toHaveLength(1);
    expect(saved.videoFolderId).toBe("folder1");
  });
  it("a failed listing keeps the last good list, with the reason", async () => {
    await syncVideoManifest("t1");
    _setVideoDeps({ findIntegration: async () => ({ id: "i1", tenantId: "t1", knowledgeBaseId: "kb", credentials: {}, config }), saveConfig: async (_i, c) => { config = c; }, products: async () => P, list: async () => { throw new Error("Drive API error: 403"); } });
    const m = await syncVideoManifest("t1");
    expect(m!.error).toMatch(/403/);
    expect(m!.files.length).toBe(3);
  });
  it("the video of a product: matched, not too large, with its cached copy when the file is unchanged", async () => {
    await syncVideoManifest("t1");
    const v = await videoForProduct("t1", "1");
    expect(v).toMatchObject({ fileId: "a1", productId: "1" });
    expect(v!.cached?.upload).toMatch(/\.mp4$/);
    expect(await videoForProduct("t1", "2")).toBeNull(); // over the size cap
    expect(await videoForProduct("t1", "3")).toBeNull(); // no video
  });
  it("records a cached file and an eviction, with the cache size", async () => {
    await syncVideoManifest("t1");
    const m = await recordVideoCache("t1", { added: { fileId: "a2", md5: null, upload: "22222222-2222-2222-2222-222222222222.mp4", bytes: 5000, lastSentAt: "z" }, evicted: ["11111111-1111-1111-1111-111111111111.mp4"] });
    expect(m!.cache.map((c) => c.fileId)).toEqual(["a2"]);
    expect(m!.cacheBytes).toBe(5000);
  });
});

describe("the per-tenant cache cap", () => {
  it("evicts the least recently sent first, only as much as needed", () => {
    const c = (u: string, bytes: number, at: string) => ({ fileId: u, md5: null, upload: u, bytes, lastSentAt: at });
    const cache = [c("new", 400, "2026-12-03"), c("old", 400, "2026-12-01"), c("mid", 400, "2026-12-02")];
    expect(evictionsFor(cache, 300, 1000).map((x) => x.upload)).toEqual(["old", "mid"]);
    expect(evictionsFor(cache, 300, 1400).map((x) => x.upload)).toEqual(["old"]);
    expect(evictionsFor(cache, 900, 1000).map((x) => x.upload)).toEqual(["old", "mid", "new"]);
    expect(evictionsFor(cache, 100, 2000)).toEqual([]);
  });
});
