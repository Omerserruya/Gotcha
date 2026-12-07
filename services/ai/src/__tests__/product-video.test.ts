/**
 * The business's videos, v2 (2026-12-06): every video in the folder is a card the business fills (what it shows, when
 * to send it, a link, a confirmed product); a product is only ever suggested by name; a turn gets at most three
 * sendable videos as a closed list and the model's choice is checked against it; the cache record and its cap stay.
 */
import { describe, it, expect, beforeEach } from "vitest";
import {
  normalizeVideoName, suggestProducts, syncVideoManifest, videoCards, saveVideoEntry, deleteVideoEntry, VideoEntryError, videoPool, pickVideoOffers,
  renderVideoOffers, chosenVideo, sendableFile, videoStatus, validLink, recordVideoCache, evictionsFor, _setVideoDeps, VIDEO_MAX_BYTES,
  type VideoEntry,
} from "../services/product-video.service";

const P = [
  { productId: "1", title: "חרדון מזוקן – Bearded Dragon" },
  { productId: "2", title: "נחש תירס – Corn Snake" },
  { productId: "3", title: "שטיח ענק אפור 200x300" },
  { productId: "4", title: "גקו" },
  { productId: "5", title: "טרריום 45×45×60 – Exo Terra Pro Terrarium Small Tall" },
];
const file = (id: string, name: string, size = 1_000_000, md5: string | null = "m") => ({ id, name, mimeType: "video/mp4", size, md5, modifiedTime: null, durationMs: 42_000, width: 720, height: 1280, hasThumbnail: true });
const entry = (fileId: string, o: Partial<VideoEntry> = {}): VideoEntry => ({ documentId: `doc_${fileId}`, knowledgeBaseId: "kb", fileId, description: "", whenToSend: "", link: null, productRef: null, productTitle: null, fileName: null, ...o });

describe("names and product suggestions", () => {
  it("normalises case, punctuation, points, the extension and Hebrew final letters", () => {
    expect(normalizeVideoName("Bearded_Dragon.MP4", true)).toBe("bearded dragon");
    expect(normalizeVideoName("חֲרְדוֹן  מזוקן")).toBe("חרדונ מזוקנ");
  });
  it("suggests a product by a partial name, final letters folded, best first", () => {
    expect(suggestProducts("שטיח ענק.mp4", P).map((s) => s.productId)).toEqual(["3"]);
    expect(suggestProducts("IMG_2041 חרדון מזוקן מאכילים.mov", P)[0]).toMatchObject({ productId: "1" });
    expect(suggestProducts("corn snake feeding", P)[0]).toMatchObject({ productId: "2" });
    expect(suggestProducts("גקו", P).map((s) => s.productId)).toEqual(["4"]);
  });
  it("suggests nothing for a name that names no product, or shares one common word only", () => {
    expect(suggestProducts("how to measure.mp4", P)).toEqual([]);
    expect(suggestProducts("IMG_2041.mp4", P)).toEqual([]);
    expect(suggestProducts("terrarium cleaning", P)).toEqual([]);
  });
});

describe("statuses and links", () => {
  it("a video is ready with a description or a confirmed product, in the folder and not too large", () => {
    expect(videoStatus({ size: 1 }, entry("a", { description: "shows measuring" }))).toBe("ready");
    expect(videoStatus({ size: 1 }, entry("a", { productRef: "1" }))).toBe("ready");
    expect(videoStatus({ size: 1 }, entry("a", { whenToSend: "only a when" }))).toBe("needs_description");
    expect(videoStatus({ size: 1 }, null)).toBe("needs_description");
    expect(videoStatus({ size: VIDEO_MAX_BYTES + 1 }, entry("a", { description: "x" }))).toBe("too_large");
    expect(videoStatus(null, entry("a", { description: "x" }))).toBe("missing");
  });
  it("a link is http(s), one piece, at most 500 characters", () => {
    expect(validLink("https://shop.example/guide")).toBe("https://shop.example/guide");
    expect(validLink("")).toBeNull();
    for (const bad of ["javascript:alert(1)", "ftp://x.example/a", "https://a.example/ b", `https://a.example/${"x".repeat(600)}`, "not a link"]) {
      expect(() => validLink(bad)).toThrow(VideoEntryError);
    }
  });
});

describe("the folder, the cards and saving a card", () => {
  let config: any;
  let entries: VideoEntry[];
  let embedded: string[];
  let deleted: string[];
  let upserts: any[];
  beforeEach(() => {
    config = { videoFolderId: "folder1", videos: { folderId: "folder1", syncedAt: "x", files: [], cache: [{ fileId: "a1", md5: "m", upload: "11111111-1111-1111-1111-111111111111.mp4", bytes: 1000, lastSentAt: "2026-12-01T00:00:00Z" }], cacheBytes: 1000 } };
    entries = [entry("a1", { description: "החרדון אוכל", productRef: "1", productTitle: "חרדון מזוקן – Bearded Dragon" }), entry("gone", { description: "a file that left", fileName: "old clip.mp4" })];
    embedded = []; deleted = []; upserts = [];
    _setVideoDeps({
      findIntegration: async () => ({ id: "i1", tenantId: "t1", knowledgeBaseId: "kb", credentials: {}, config }),
      saveConfig: async (_id, c) => { config = c; },
      products: async () => P,
      list: async () => [file("a1", "חרדון מזוקן.mp4"), file("a9", "שטיח ענק.mp4", 20 * 1024 ** 2), file("big", "נחש תירס.mp4", VIDEO_MAX_BYTES + 1)],
      entries: async () => entries,
      upsertEntry: async (a) => { upserts.push(a); return "doc_new"; },
      deleteEntry: async (_t, f) => { deleted.push(f); },
      embedEntry: async (id) => { embedded.push(id); },
    });
  });
  it("lists every video with its duration, size and thumbnail, and keeps the cache record", async () => {
    const m = await syncVideoManifest("t1");
    expect(m!.files.map((f) => f.fileId)).toEqual(["a1", "a9", "big"]);
    expect(m!.files[0]).toMatchObject({ durationMs: 42_000, hasThumbnail: true });
    expect(config.videos.cache).toHaveLength(1);
  });
  it("a failed listing keeps the last good list, with the reason", async () => {
    await syncVideoManifest("t1");
    _setVideoDeps({ findIntegration: async () => ({ id: "i1", tenantId: "t1", knowledgeBaseId: "kb", credentials: {}, config }), saveConfig: async (_i, c) => { config = c; }, list: async () => { throw new Error("Drive API error: 403"); } });
    const m = await syncVideoManifest("t1");
    expect(m!.error).toMatch(/403/);
    expect(m!.files.length).toBe(3);
  });
  it("cards: every file, its status, how each channel gets it, suggestions only without a confirmed product, and a missing entry last", async () => {
    await syncVideoManifest("t1");
    const v = await videoCards("t1");
    const by = Object.fromEntries(v!.cards.map((c) => [c.fileId, c]));
    expect(v!.cards.map((c) => c.fileId)).toEqual(["a1", "a9", "big", "gone"]);
    expect(by.a1).toMatchObject({ status: "ready", product: { productId: "1" }, suggestedProducts: [], channels: { whatsapp: "native", instagram: "native" } });
    expect(by.a9).toMatchObject({ status: "needs_description", channels: { whatsapp: "link", instagram: "native", messenger: "native" } });
    expect(by.a9.suggestedProducts.map((s) => s.productId)).toEqual(["3"]);
    expect(by.big.status).toBe("too_large");
    expect(by.gone).toMatchObject({ status: "missing", channels: null, name: "old clip.mp4" });
  });
  it("saving a card stores the text for the search and embeds that one document", async () => {
    await syncVideoManifest("t1");
    await saveVideoEntry("t1", "a9", { description: "  איך מודדים את השטיח ", whenToSend: "כשמישהו שואל איך למדוד", link: "https://shop.example/measure", productRef: "3" });
    expect(upserts[0]).toMatchObject({ fileId: "a9", knowledgeBaseId: "kb", title: "איך מודדים את השטיח" });
    expect(upserts[0].content).toBe("איך מודדים את השטיח\nWhen to send: כשמישהו שואל איך למדוד\nProduct: שטיח ענק אפור 200x300");
    expect(upserts[0].metadata).toMatchObject({ fileId: "a9", fileName: "שטיח ענק.mp4", productRef: "3", link: "https://shop.example/measure" });
    expect(embedded).toEqual(["doc_new"]);
  });
  it("refuses a file not in the folder, an unknown product, a bad link and a long text; clearing every field removes the entry", async () => {
    await syncVideoManifest("t1");
    await expect(saveVideoEntry("t1", "gone", { description: "x" })).rejects.toMatchObject({ code: "file_not_in_folder", status: 404 });
    await expect(saveVideoEntry("t1", "a9", { description: "x", productRef: "999" })).rejects.toMatchObject({ code: "product_not_found" });
    await expect(saveVideoEntry("t1", "a9", { description: "x", link: "javascript:alert(1)" })).rejects.toMatchObject({ code: "link_invalid" });
    await expect(saveVideoEntry("t1", "a9", { description: "x".repeat(501) })).rejects.toMatchObject({ code: "description_too_long" });
    expect(upserts).toEqual([]);
    await saveVideoEntry("t1", "a9", { description: "", whenToSend: " ", link: "", productRef: null });
    expect(deleted).toEqual(["a9"]);
  });
  it("a card whose file left the folder can be removed (save refuses it); an unknown one is 404 (2026-12-06)", async () => {
    await syncVideoManifest("t1");
    await expect(saveVideoEntry("t1", "gone", { description: "" })).rejects.toMatchObject({ code: "file_not_in_folder" });
    await deleteVideoEntry("t1", "gone");
    expect(deleted).toEqual(["gone"]);
    await expect(deleteVideoEntry("t1", "never")).rejects.toMatchObject({ code: "entry_not_found", status: 404 });
  });
});

describe("a turn's videos", () => {
  let searched: any[];
  const files = [file("f_measure", "IMG_1.mp4"), file("f_dragon", "dragon.mp4"), file("f_snake", "snake.mp4"), file("f_bare", "bare.mp4"), file("f_other", "other.mp4"), file("f_big", "big.mp4", VIDEO_MAX_BYTES + 1)];
  const all = [
    entry("f_measure", { documentId: "d_measure", description: "איך מודדים", whenToSend: "כשמישהו שואל איך למדוד", link: "https://shop.example/m" }),
    entry("f_dragon", { documentId: "d_dragon", productRef: "1", productTitle: "חרדון מזוקן" }),
    entry("f_snake", { documentId: "d_snake", description: "feeding a corn snake", productRef: "2", productTitle: "נחש תירס" }),
    entry("f_bare", { documentId: "d_bare", whenToSend: "never described" }),
    entry("f_other", { documentId: "d_other", knowledgeBaseId: "kb_other_agent", description: "another employee's video" }),
    entry("f_big", { documentId: "d_big", description: "too large" }),
  ];
  const setup = (o: { sent?: string[]; hits?: Array<{ documentId: string; score: number }> } = {}) => {
    searched = [];
    _setVideoDeps({
      findIntegration: async () => ({ id: "i1", tenantId: "t1", knowledgeBaseId: "kb", credentials: {}, config: { videoFolderId: "folder1", videos: { folderId: "folder1", syncedAt: "x", files: files.map((f) => ({ fileId: f.id, name: f.name, mimeType: f.mimeType, size: f.size, md5: f.md5 })), cache: [], cacheBytes: 0 } } }),
      entries: async () => all,
      kbIds: async () => ["kb"],
      search: async (_t, q, kb) => { searched.push({ q, kb }); return o.hits ?? [{ documentId: "d_measure", score: 0.62 }, { documentId: "d_snake", score: 0.39 }, { documentId: "d_other", score: 0.9 }, { documentId: "d_bare", score: 0.9 }]; },
      sentRecently: async () => o.sent ?? [],
    });
  };
  it("\"how do I measure?\" finds the measuring video by meaning; a weak match, another employee's video and an undescribed one are not offered", async () => {
    setup();
    const pool = await videoPool({ tenantId: "t1", aiAgentId: "agent1", conversationId: "c1", query: "איך אני מודד?" });
    expect(searched[0].kb).toEqual(["kb"]);
    expect(pool!.hits.map((h) => h.entry.fileId)).toEqual(["f_measure"]);
    const offers = pickVideoOffers(pool, []);
    expect(offers).toMatchObject([{ id: "V1", fileId: "f_measure", why: "text", link: "https://shop.example/m" }]);
  });
  it("a confirmed product in play comes first; a suggestion is never a link; at most three; a video sent within a day is left out", async () => {
    setup({ sent: ["f_measure"] });
    const pool = await videoPool({ tenantId: "t1", aiAgentId: null, conversationId: "c1", query: "x" });
    expect(pickVideoOffers(pool, ["2", "1"]).map((o) => [o.id, o.fileId, o.why])).toEqual([["V1", "f_snake", "product"], ["V2", "f_dragon", "product"]]);
    setup({ hits: [{ documentId: "d_measure", score: 0.8 }, { documentId: "d_snake", score: 0.7 }] });
    const pool2 = await videoPool({ tenantId: "t1", aiAgentId: null, conversationId: "c1", query: "x" });
    expect(pickVideoOffers(pool2, ["1", "2"], 3).map((o) => o.fileId)).toEqual(["f_dragon", "f_snake", "f_measure"]);
    expect(pickVideoOffers(pool2, ["1", "2"], 2)).toHaveLength(2);
    expect(pickVideoOffers(null, ["1"])).toEqual([]);
  });
  it("no folder or no entries: no pool, and no search is made", async () => {
    _setVideoDeps({ findIntegration: async () => null, search: async () => { throw new Error("must not search"); } });
    expect(await videoPool({ tenantId: "t1", aiAgentId: null, conversationId: "c1", query: "x" })).toBeNull();
  });
  it("the model's choice must be an id of the list; the block says when to send and forbids writing the link", async () => {
    setup();
    const offers = pickVideoOffers(await videoPool({ tenantId: "t1", aiAgentId: null, conversationId: "c1", query: "x" }), ["1"]);
    expect(chosenVideo(offers, "v2")?.fileId).toBe("f_measure");
    expect(chosenVideo(offers, "V9")).toBeNull();
    expect(chosenVideo(offers, "f_measure")).toBeNull();
    expect(chosenVideo(offers, null)).toBeNull();
    const text = renderVideoOffers(offers);
    expect(text).toMatch(/^V1: shows a video of חרדון מזוקן$/m);
    expect(text).toMatch(/^V2: shows איך מודדים; send when כשמישהו שואל איך למדוד$/m);
    expect(text).toMatch(/never as filler/);
    expect(text).not.toMatch(/https?:/);
  });
  it("the worker may cache and send only a sendable file", async () => {
    setup();
    expect((await sendableFile("t1", "f_measure"))?.fileId).toBe("f_measure");
    expect(await sendableFile("t1", "f_bare")).toBeNull();
    expect(await sendableFile("t1", "f_big")).toBeNull();
    expect(await sendableFile("t1", "nope_123")).toBeNull();
  });
});

describe("the cache record and the per-tenant cap", () => {
  it("records a cached file and an eviction, with the cache size", async () => {
    let config: any = { videoFolderId: "folder1", videos: { folderId: "folder1", syncedAt: "x", files: [], cache: [{ fileId: "a1", md5: "m", upload: "11111111-1111-1111-1111-111111111111.mp4", bytes: 1000, lastSentAt: "z" }], cacheBytes: 1000 } };
    _setVideoDeps({ findIntegration: async () => ({ id: "i1", tenantId: "t1", knowledgeBaseId: "kb", credentials: {}, config }), saveConfig: async (_i, c) => { config = c; } });
    const m = await recordVideoCache("t1", { added: { fileId: "a2", md5: null, upload: "22222222-2222-2222-2222-222222222222.mp4", bytes: 5000, lastSentAt: "z" }, evicted: ["11111111-1111-1111-1111-111111111111.mp4"] });
    expect(m!.cache.map((c) => c.fileId)).toEqual(["a2"]);
    expect(m!.cacheBytes).toBe(5000);
  });
  it("evicts the least recently sent first, only as much as needed", () => {
    const c = (u: string, bytes: number, at: string) => ({ fileId: u, md5: null, upload: u, bytes, lastSentAt: at });
    const cache = [c("new", 400, "2026-12-03"), c("old", 400, "2026-12-01"), c("mid", 400, "2026-12-02")];
    expect(evictionsFor(cache, 300, 1000).map((x) => x.upload)).toEqual(["old", "mid"]);
    expect(evictionsFor(cache, 300, 1400).map((x) => x.upload)).toEqual(["old"]);
    expect(evictionsFor(cache, 900, 1000).map((x) => x.upload)).toEqual(["old", "mid", "new"]);
    expect(evictionsFor(cache, 100, 2000)).toEqual([]);
  });
});
