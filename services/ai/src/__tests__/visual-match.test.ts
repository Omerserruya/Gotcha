/**
 * Which store product is in this picture (P2, 2026-12-14): the confidence rules are ours, not the model's; the
 * caption is a strong signal; a photo is described once; a failure is "none", never a throw.
 */
import { describe, it, expect, vi } from "vitest";
vi.mock("@chatcenter/shared", () => ({ prisma: {} }));
vi.mock("../services/ai.service", () => ({ generateResponse: vi.fn(), getDefaultModel: () => "gpt-6-luna" }));
import { matchProductFromImage, describeCatalog, rankCandidates, imageHash, descText } from "../services/visual-match.service";

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const fetchImage = async () => PNG;
const desc = (type: string, colours: string[], details: string[] = []) => JSON.stringify({ type, colours, cut: "", material: "", details, textOnItem: "" });
const products = [
  { productId: "p1", storeKey: "s", title: "Linen midi dress black", docText: "dress", visualText: "dress שמלה black שחור midi linen", imageUrl: "https://shop.example/p1.jpg", permalink: null },
  { productId: "p2", storeKey: "s", title: "Linen midi dress white", docText: "dress", visualText: "dress שמלה white לבן midi linen", imageUrl: "https://shop.example/p2.jpg", permalink: null },
  { productId: "p3", storeKey: "s", title: "Leather sneakers", docText: "shoes", visualText: "sneakers נעליים white leather", imageUrl: "https://shop.example/p3.jpg", permalink: null },
];
const db = { productIndex: { findMany: vi.fn(async () => products), update: vi.fn(async () => ({})) } };
function redis() { const m = new Map<string, string>(); return { m, get: async (k: string) => m.get(k) ?? null, set: async (k: string, v: string) => { m.set(k, v); return "OK"; } }; }
/** A model that answers by product (the label each product has in THIS call's order), as both opinions would. */
const modelAnswering = (compare: { pick: string | null; confidence: string; alternatives?: string[]; reason?: string }, second?: typeof compare) => {
  let n = 0;
  return vi.fn(async ({ messages }: any) => {
    const content = messages[0].content;
    const isCompare = content.some((p: any) => typeof p.text === "string" && p.text.startsWith("Image C1"));
    if (!isCompare) return { content: desc("dress (שמלה)", ["black (שחור)"], ["midi"]), inputTokens: 1000, outputTokens: 100 };
    const ans = second && n++ % 2 === 1 ? second : compare;
    const titles = Object.fromEntries(products.map((p) => [p.productId, p.title]));
    const labelOf = (pid: string | null) => {
      if (!pid) return null;
      const hit = content.find((p: any) => typeof p.text === "string" && /^Image C\d+:/.test(p.text) && p.text.endsWith(titles[pid] ?? "§"));
      return hit ? hit.text.match(/^Image (C\d+):/)[1] : pid; // an unknown id stays as given (an invalid label)
    };
    return { content: JSON.stringify({ ...ans, pick: labelOf(ans.pick), alternatives: (ans.alternatives ?? []).map(labelOf) }), inputTokens: 1000, outputTokens: 100 };
  });
};

describe("matchProductFromImage", () => {
  it("★ high names one product; usage counted over both calls", async () => {
    const model = modelAnswering({ pick: "p1", confidence: "high", alternatives: [], reason: "same dress" });
    const r = await matchProductFromImage("T1", { bytes: PNG }, {}, { model, fetchImage, db, redis: redis() });
    expect(r.confidence).toBe("high");
    expect(r.products.map((p) => p.productId)).toEqual(["p1"]);
    expect(r.usage).toMatchObject({ calls: 3, inputTokens: 3000, outputTokens: 300 });
  });

  it("★ medium gives two or three to ask \"this one?\"; a label outside the candidates is dropped", async () => {
    const model = modelAnswering({ pick: "p1", confidence: "medium", alternatives: ["p2", "C9"], reason: "black or white" });
    const r = await matchProductFromImage("T1", { bytes: PNG }, {}, { model, fetchImage, db, redis: redis() });
    expect(r.confidence).toBe("medium");
    expect(r.products.map((p) => p.productId)).toEqual(["p1", "p2"]);
  });

  it("★ high with no valid pick is not trusted: none", async () => {
    const model = modelAnswering({ pick: "C7", confidence: "high", alternatives: [] });
    const r = await matchProductFromImage("T1", { bytes: PNG }, {}, { model, fetchImage, db, redis: redis() });
    expect(r).toMatchObject({ confidence: "none", products: [] });
  });

  it("a picture with no item for sale asks nothing more of the model", async () => {
    const model = vi.fn(async () => ({ content: desc("none", []), inputTokens: 900, outputTokens: 20 }));
    const r = await matchProductFromImage("T1", { bytes: PNG }, {}, { model, fetchImage, db, redis: redis() });
    expect(r).toMatchObject({ confidence: "none", reason: "no_item_in_picture" });
    expect(model).toHaveBeenCalledTimes(1);
  });

  it("an unreadable picture, or a model failure, is none and never throws", async () => {
    expect((await matchProductFromImage("T1", { bytes: Buffer.from("nope") }, {}, { fetchImage, db, redis: redis() })).reason).toBe("image_unreadable");
    const model = vi.fn(async () => { throw new Error("boom"); });
    expect((await matchProductFromImage("T1", { bytes: PNG }, {}, { model, fetchImage, db, redis: redis() })).reason).toBe("model_failed");
  });

  it("the same media is answered from the cache, no model call", async () => {
    const r1 = redis();
    const model = modelAnswering({ pick: "p1", confidence: "high", alternatives: [] });
    await matchProductFromImage("T1", { bytes: PNG, cacheKey: "ig:123" }, {}, { model, fetchImage, db, redis: r1 });
    const again = await matchProductFromImage("T1", { bytes: PNG, cacheKey: "ig:123" }, {}, { model, fetchImage, db, redis: r1 });
    expect(again).toMatchObject({ cached: true, confidence: "high" });
    expect(model).toHaveBeenCalledTimes(3);
  });

  it("★ two opinions: high on different products is medium with both; high against none is medium", async () => {
    const split = await matchProductFromImage("T1", { bytes: PNG }, {}, { model: modelAnswering({ pick: "p1", confidence: "high" }, { pick: "p2", confidence: "high" }), fetchImage, db, redis: redis() });
    expect(split.confidence).toBe("medium");
    expect(split.products.map((p) => p.productId).sort()).toEqual(["p1", "p2"]);
    const half = await matchProductFromImage("T1", { bytes: PNG }, {}, { model: modelAnswering({ pick: "p1", confidence: "high" }, { pick: null, confidence: "none" }), fetchImage, db, redis: redis() });
    expect(half).toMatchObject({ confidence: "medium" });
  });

  it("★ a colour the customer's picture does not have is never high", async () => {
    const rows = products.map((p) => ({ ...p, visualDesc: { colours: p.productId === "p2" ? ["white (לבן)"] : ["black (שחור)"] } }));
    const dbc = { productIndex: { findMany: vi.fn(async () => rows) } };
    const r = await matchProductFromImage("T1", { bytes: PNG }, {}, { model: modelAnswering({ pick: "p2", confidence: "high" }), fetchImage, db: dbc, redis: redis() });
    expect(r.confidence).toBe("medium");
    expect(r.products[0].productId).toBe("p2");
  });
});

describe("rankCandidates", () => {
  it("★ the caption naming a product puts it first, over a closer description", () => {
    const d = JSON.parse(desc("dress (שמלה)", ["white (לבן)"]));
    expect(rankCandidates(products, d, "")[0].productId).toBe("p2");
    expect(rankCandidates(products, d, "new in: the black linen dress")[0].productId).toBe("p1");
  });
  it("descText flattens both scripts", () => {
    expect(descText(JSON.parse(desc("dress (שמלה)", ["black (שחור)"])))).toBe("dress שמלה black שחור");
  });
});

describe("describeCatalog", () => {
  it("★ describes only new or changed images, within the day's cap", async () => {
    const rows = [
      { id: "a", imageUrl: "https://shop.example/a.jpg", visualImageHash: imageHash("https://shop.example/a.jpg") },
      { id: "b", imageUrl: "https://shop.example/b.jpg", visualImageHash: null },
      { id: "c", imageUrl: "https://shop.example/c2.jpg", visualImageHash: imageHash("https://shop.example/c.jpg") },
    ];
    const update = vi.fn(async () => ({}));
    const d2 = { productIndex: { findMany: async () => rows, update } };
    const model = vi.fn(async () => ({ content: desc("dress (שמלה)", ["red (אדום)"]), inputTokens: 1200, outputTokens: 90 }));
    const r1 = redis();
    const out = await describeCatalog("T1", { db: d2, model, fetchImage, redis: r1, now: () => Date.parse("2026-12-14T10:00:00Z") });
    expect(out).toMatchObject({ described: 2, failed: 0 });
    expect(update.mock.calls.map((c: any) => c[0].where.id)).toEqual(["b", "c"]);
    expect((update.mock.calls[0] as any)[0].data).toMatchObject({ visualText: "dress שמלה red אדום", visualModel: "gpt-6-luna" });
    expect(r1.m.get("vis:desc:T1:2026-12-14")).toBe("2");
    process.env.VISUAL_DESCRIBE_DAILY_CAP = "2";
    const capped = await describeCatalog("T1", { db: d2, model, fetchImage, redis: r1, now: () => Date.parse("2026-12-14T11:00:00Z") });
    delete process.env.VISUAL_DESCRIBE_DAILY_CAP;
    expect(capped).toMatchObject({ described: 0, capped: true });
  });
});

describe("runDescribeTick", () => {
  it("only tenants with an indexed store and a connected photo channel", async () => {
    const { runDescribeTick } = await import("../services/visual-match.service");
    const findMany = vi.fn(async () => [{ tenantId: "T1" }]);
    const rowsFor = vi.fn(async () => []);
    const db = { productIndex: { groupBy: async () => [{ tenantId: "T1" }, { tenantId: "T2" }], findMany: rowsFor }, channelAccount: { findMany } };
    const precomputeLines = vi.fn(async () => ({ candidates: 3, made: 3, capped: false }));
    await runDescribeTick({ db, redis: { get: async () => null, set: async () => "OK" }, precomputeLines, cardsEnabled: () => true });
    expect((findMany.mock.calls[0] as any)[0].where).toMatchObject({ tenantId: { in: ["T1", "T2"] }, channel: { in: ["INSTAGRAM", "MESSENGER", "WHATSAPP"] }, connectionStatus: "CONNECTED" });
    expect(rowsFor).toHaveBeenCalledTimes(1);
    expect((rowsFor.mock.calls[0] as any)[0].where.tenantId).toBe("T1");
    // Then the cards' button lines, only where channel cards can show (Instagram, Messenger), under the daily cap.
    expect((findMany.mock.calls[1] as any)[0].where).toMatchObject({ channel: { in: ["INSTAGRAM", "MESSENGER"] }, connectionStatus: "CONNECTED" });
    expect(precomputeLines).toHaveBeenCalledWith("T1", 500);
  });
});

describe("★ opt-in per tenant (Supervisor 12-14: messaging cards are opt-in)", () => {
  it("a tenant with cards off gets no description and no button lines; one with cards on gets both", async () => {
    const { runDescribeTick } = await import("../services/visual-match.service");
    const rowsFor = vi.fn(async () => []);
    const db = { productIndex: { groupBy: async () => [{ tenantId: "ON" }, { tenantId: "OFF" }], findMany: rowsFor }, channelAccount: { findMany: vi.fn(async () => [{ tenantId: "ON" }, { tenantId: "OFF" }]) } };
    const precomputeLines = vi.fn(async () => ({ candidates: 0, made: 0, capped: false }));
    await runDescribeTick({ db, redis: { get: async () => null, set: async () => "OK" }, precomputeLines, cardsEnabled: (t) => t === "ON" });
    expect(rowsFor.mock.calls.map((c: any) => c[0].where.tenantId)).toEqual(["ON"]);
    expect(precomputeLines.mock.calls.map((c: any) => c[0])).toEqual(["ON"]);
  });
  it("by default (MESSAGING_CARDS unset) nobody gets a vision call", async () => {
    const { runDescribeTick } = await import("../services/visual-match.service");
    const rowsFor = vi.fn(async () => []);
    const db = { productIndex: { groupBy: async () => [{ tenantId: "T1" }], findMany: rowsFor }, channelAccount: { findMany: vi.fn(async () => [{ tenantId: "T1" }]) } };
    const precomputeLines = vi.fn(async () => ({ candidates: 0, made: 0, capped: false }));
    const env = process.env.MESSAGING_CARDS;
    delete process.env.MESSAGING_CARDS;
    try { await runDescribeTick({ db, redis: { get: async () => null, set: async () => "OK" }, precomputeLines }); } finally { if (env !== undefined) process.env.MESSAGING_CARDS = env; }
    expect(rowsFor).not.toHaveBeenCalled();
    expect(precomputeLines).not.toHaveBeenCalled();
  });
});

describe("matchContent (on demand, F2.1)", () => {
  const contentDb = (row: any) => ({
    ...db,
    instagramContent: { findFirst: vi.fn(async () => row) },
    instagramContentMatch: { upsert: vi.fn(async () => ({})) },
  });
  it("★ a new item: proposals stored with the tenant, never overwriting a decision", async () => {
    const { matchContent } = await import("../services/visual-match.service");
    const d = contentDb({ id: "c1", mediaId: "m1", mediaType: "image", mediaUrl: "/api/uploads/x.jpg", caption: "black linen dress", _count: { matches: 0 } });
    const r = await matchContent("T1", "c1", { db: d, model: modelAnswering({ pick: "p1", confidence: "high" }), fetchImage, redis: redis() });
    expect(r).toMatchObject({ status: "matched", confidence: "high", proposals: 1 });
    const arg = (d.instagramContentMatch.upsert.mock.calls[0] as any)[0];
    expect(arg.where.tenantId).toBe("T1");
    expect(arg.create).toMatchObject({ tenantId: "T1", contentId: "c1", productRef: "p1", status: "proposed", confidence: "high" });
    expect(arg.update).toEqual({});
  });
  it("an item already matched, or with no picture, costs no model call", async () => {
    const { matchContent } = await import("../services/visual-match.service");
    const model = vi.fn();
    expect(await matchContent("T1", "c1", { db: contentDb({ id: "c1", mediaId: "m1", mediaUrl: "/api/uploads/x.jpg", _count: { matches: 2 } }), model, fetchImage, redis: redis() })).toMatchObject({ status: "skipped", reason: "already_matched" });
    expect(await matchContent("T1", "c1", { db: contentDb({ id: "c1", mediaId: "m1", mediaType: "video", mediaUrl: "/api/uploads/v.mp4", thumbnailUrl: null, _count: { matches: 0 } }), model, fetchImage, redis: redis(), analyzeVideo: async () => ({ status: "no_ffmpeg" }) })).toMatchObject({ status: "skipped", reason: "video_no_ffmpeg" });
    expect(model).not.toHaveBeenCalled();
  });

  it("★ a reel (P3): its video is analysed once and its match proposed; without ffmpeg the cover picture is used", async () => {
    const { matchContent } = await import("../services/visual-match.service");
    const upserts: any[] = [];
    const db = (row: any) => ({ ...contentDb(row), instagramContentMatch: { upsert: async (a: any) => { upserts.push(a.create); return a.create; } } });
    const analyzeVideo = vi.fn(async () => ({ status: "ok", match: { confidence: "high", products: [{ storeKey: "woo", productId: "p9", title: "Cloud hoodie", imageUrl: null }], reason: "ok" } as any }));
    const reel = { id: "c1", mediaId: "r1", mediaType: "video", mediaUrl: "/api/uploads/r.mp4", thumbnailUrl: null, caption: "new", _count: { matches: 0 } };
    expect(await matchContent("T1", "c1", { db: db(reel), analyzeVideo, redis: redis() })).toMatchObject({ status: "matched", confidence: "high", proposals: 1 });
    expect(analyzeVideo).toHaveBeenCalledWith("T1", { url: "/api/uploads/r.mp4", cacheKey: "ig:r1" }, { caption: "new" });
    expect(upserts[0]).toMatchObject({ productRef: "p9", status: "proposed" });
    const model = vi.fn();
    const r = await matchContent("T1", "c1", { db: db({ ...reel, thumbnailUrl: "/api/uploads/cover.jpg" }), analyzeVideo: async () => ({ status: "no_ffmpeg" }), model, fetchImage, redis: redis() });
    expect(r.reason).not.toBe("video_no_ffmpeg");
  });
});
