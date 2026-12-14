import { describe, it, expect, vi } from "vitest";

vi.mock("@chatcenter/shared", () => ({ getRedis: () => { throw new Error("tests pass a redis"); }, prisma: {}, trackAIUsage: vi.fn() }));
vi.mock("../services/ai.service", () => ({ generateResponse: vi.fn(async () => { throw new Error("no model in tests"); }) }));

import { analyzeVideo, frameTimes, parseSummary, VIDEO_FRAMES, VIDEO_MAX_BYTES } from "../services/video-analysis.service";

const redis = () => {
  const m = new Map<string, string>();
  return { m, get: async (k: string) => m.get(k) ?? null, set: async (k: string, v: string) => { m.set(k, v); return "OK"; } };
};
const frame = (n: number) => Buffer.from(`jpeg-${n}`);
const deps = (o: any = {}) => ({
  redis: o.redis ?? redis(),
  fetchVideo: async () => Buffer.from("mp4"),
  frames: vi.fn(async (_v: Buffer, count: number) => ({ frames: Array.from({ length: count }, (_, i) => frame(i)), durationSec: 12 })),
  transcribe: vi.fn(async () => "יש לי קרע בשרוול"),
  summarize: vi.fn(async () => ({ summary: "A grey hoodie, the left sleeve is torn.", showsDefect: true, defect: "torn sleeve", items: ["grey hoodie"] })),
  match: vi.fn(async () => ({ confidence: "high", products: [{ id: "p1" }], reason: "ok", described: null, candidates: 3, usage: {} }) as any),
  ...o,
});

describe("video analysis (P3)", () => {
  it("frames, sound, a description and the product: the middle frame goes to the photo match with caption and speech", async () => {
    const d = deps();
    const r = await analyzeVideo("T", { url: "https://cdn.example/v.mp4", cacheKey: "media1" }, { caption: "New in", text: "is it this?" }, d);
    expect(r).toMatchObject({ status: "ok", frames: VIDEO_FRAMES, durationSec: 12, transcript: "יש לי קרע בשרוול", described: { showsDefect: true, defect: "torn sleeve" }, match: { confidence: "high" } });
    const [, img, ctx] = d.match.mock.calls[0];
    expect(img).toEqual({ bytes: frame(2), cacheKey: "media1:frame" });
    expect(ctx).toEqual({ caption: "New in", text: "is it this?\nיש לי קרע בשרוול" });
    expect(d.summarize.mock.calls[0][0]).toMatchObject({ tenantId: "T", transcript: "יש לי קרע בשרוול", caption: "New in" });
  });

  it("once per video: the second time comes from the cache, nothing is fetched or called", async () => {
    const r = redis();
    await analyzeVideo("T", { url: "u", cacheKey: "media1" }, {}, deps({ redis: r }));
    const d2 = deps({ redis: r });
    const again = await analyzeVideo("T", { url: "u", cacheKey: "media1" }, {}, d2);
    expect(again).toMatchObject({ status: "ok", cached: true });
    expect(d2.frames).not.toHaveBeenCalled();
    expect([...r.m.keys()]).toEqual(["vis:video:T:media1"]);
  });

  it("no ffmpeg in the image: no_ffmpeg, so callers keep the cover picture and the caption", async () => {
    const err: any = new Error("spawn ffprobe ENOENT"); err.code = "ENOENT";
    const d = deps({ frames: vi.fn(async () => { throw err; }) });
    expect(await analyzeVideo("T", { url: "u" }, {}, d)).toEqual({ status: "no_ffmpeg" });
    expect(d.summarize).not.toHaveBeenCalled();
  });

  it("caps and failures never throw: too large, unreadable, no frames, a broken decoder; nothing is cached", async () => {
    const r = redis();
    expect(await analyzeVideo("T", { bytes: Buffer.alloc(VIDEO_MAX_BYTES + 1), cacheKey: "k" }, {}, deps({ redis: r }))).toEqual({ status: "too_large" });
    expect(await analyzeVideo("T", { url: "u", cacheKey: "k" }, {}, deps({ redis: r, fetchVideo: async () => null }))).toEqual({ status: "unreadable" });
    expect(await analyzeVideo("T", { url: "u", cacheKey: "k" }, {}, deps({ redis: r, frames: async () => ({ frames: [], durationSec: 3 }) }))).toEqual({ status: "no_frames", durationSec: 3 });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await analyzeVideo("T", { url: "u", cacheKey: "k" }, {}, deps({ redis: r, frames: async () => { throw new Error("corrupt"); } }))).toEqual({ status: "unreadable" });
    warn.mockRestore();
    expect(r.m.size).toBe(0);
  });

  it("silent video and a failing describer or match: still ok, with what there is", async () => {
    const d = deps({ transcribe: async () => { throw new Error("vendor down"); }, summarize: async () => { throw new Error("x"); }, match: async () => { throw new Error("y"); } });
    expect(await analyzeVideo("T", { url: "u" }, { caption: "c" }, d)).toMatchObject({ status: "ok", transcript: null, described: null, match: null });
  });

  it("frame times are spread inside the sampled length, at most the first 60 seconds", () => {
    expect(frameTimes(12, 5)).toEqual([2, 4, 6, 8, 10]);
    expect(Math.max(...frameTimes(600, 5))).toBeLessThan(60);
    expect(frameTimes(0, 2).every((t) => t > 0)).toBe(true);
  });

  it("the model's answer is read strictly: no dashes, a defect only when shown, short lists", () => {
    expect(parseSummary('{"summary":"A hoodie — grey","showsDefect":false,"defect":"none","items":["a",2,"b"]}')).toEqual({ summary: "A hoodie , grey", showsDefect: false, defect: null, items: ["a", "b"] });
    expect(parseSummary("not json")).toBeNull();
    expect(parseSummary('{"summary":""}')).toBeNull();
  });
});
