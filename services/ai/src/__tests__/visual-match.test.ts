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
const modelAnswering = (compare: object) => vi.fn(async ({ messages }: any) => {
  const isCompare = messages[0].content.some((p: any) => typeof p.text === "string" && p.text.startsWith("Image C1"));
  return { content: isCompare ? JSON.stringify(compare) : desc("dress (שמלה)", ["black (שחור)"], ["midi"]), inputTokens: 1000, outputTokens: 100 };
});

describe("matchProductFromImage", () => {
  it("★ high names one product; usage counted over both calls", async () => {
    const model = modelAnswering({ pick: "C1", confidence: "high", alternatives: [], reason: "same dress" });
    const r = await matchProductFromImage("T1", { bytes: PNG }, {}, { model, fetchImage, db, redis: redis() });
    expect(r.confidence).toBe("high");
    expect(r.products.map((p) => p.productId)).toEqual(["p1"]);
    expect(r.usage).toMatchObject({ calls: 2, inputTokens: 2000, outputTokens: 200 });
  });

  it("★ medium gives two or three to ask \"this one?\"; a label outside the candidates is dropped", async () => {
    const model = modelAnswering({ pick: "C1", confidence: "medium", alternatives: ["C2", "C9"], reason: "black or white" });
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
    const model = modelAnswering({ pick: "C1", confidence: "high", alternatives: [] });
    await matchProductFromImage("T1", { bytes: PNG, cacheKey: "ig:123" }, {}, { model, fetchImage, db, redis: r1 });
    const again = await matchProductFromImage("T1", { bytes: PNG, cacheKey: "ig:123" }, {}, { model, fetchImage, db, redis: r1 });
    expect(again).toMatchObject({ cached: true, confidence: "high" });
    expect(model).toHaveBeenCalledTimes(2);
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
    await runDescribeTick({ db, redis: { get: async () => null, set: async () => "OK" } });
    expect((findMany.mock.calls[0] as any)[0].where).toMatchObject({ tenantId: { in: ["T1", "T2"] }, channel: { in: ["INSTAGRAM", "MESSENGER", "WHATSAPP"] }, connectionStatus: "CONNECTED" });
    expect(rowsFor).toHaveBeenCalledTimes(1);
    expect((rowsFor.mock.calls[0] as any)[0].where.tenantId).toBe("T1");
  });
});
