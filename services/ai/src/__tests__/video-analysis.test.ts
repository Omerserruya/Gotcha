import { describe, it, expect, vi } from "vitest";

vi.mock("@chatcenter/shared", () => ({ getRedis: () => { throw new Error("tests pass a redis"); }, prisma: {}, trackAIUsage: vi.fn() }));
vi.mock("../services/ai.service", () => ({ generateResponse: vi.fn(async () => { throw new Error("no model in tests"); }) }));
const EXEC = vi.hoisted(() => ({ calls: [] as any[] }));
vi.mock("child_process", () => ({ execFile: (...a: any[]) => { EXEC.calls.push(a); const cb = a[a.length - 1]; cb(Object.assign(new Error("not in tests"), { code: "ENOENT" })); } }));

import { analyzeVideo, frameTimes, parseSummary, videoContainer, inputArgs, readCapped, VIDEO_FRAMES, VIDEO_MAX_BYTES } from "../services/video-analysis.service";
/** A real mp4's first bytes: size, then "ftyp". */
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypisom"), Buffer.alloc(32)]);
const WEBM = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(32)]);

const redis = () => {
  const m = new Map<string, string>();
  return { m, get: async (k: string) => m.get(k) ?? null, set: async (k: string, v: string) => { m.set(k, v); return "OK"; } };
};
const frame = (n: number) => Buffer.from(`jpeg-${n}`);
const deps = (o: any = {}) => ({
  redis: o.redis ?? redis(),
  fetchVideo: async () => MP4,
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

describe("★ safety (Backend-Team review)", () => {
  it("a text 'video' (an HLS playlist, an ffconcat list, anything without a container header) never reaches ffmpeg", async () => {
    EXEC.calls = [];
    for (const text of ["#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:10,\nfile:///app/.env\n", "ffconcat version 1.0\nfile /app/.env\n", "<html>hi</html>"]) {
      const r = await analyzeVideo("T", { bytes: Buffer.from(text) }, {}, { redis: redis() } as any);
      expect(r).toEqual({ status: "unreadable" });
    }
    expect(EXEC.calls).toEqual([]);
  });
  it("mp4/mov by ftyp at offset 4, webm/mkv by EBML; the format is always named, file protocol only, no external references", async () => {
    expect(videoContainer(MP4)).toBe("mov");
    expect(videoContainer(WEBM)).toBe("matroska");
    expect(videoContainer(Buffer.from("ftyp at the start"))).toBeNull();
    expect(inputArgs("mov", "/tmp/x/in")).toEqual(["-f", "mov", "-protocol_whitelist", "file", "-enable_drefs", "0", "-i", "/tmp/x/in"]);
    expect(inputArgs("matroska", "/tmp/x/in")).toEqual(["-f", "matroska", "-protocol_whitelist", "file", "-i", "/tmp/x/in"]);
    EXEC.calls = [];
    expect(await analyzeVideo("T", { bytes: MP4 }, {}, { redis: redis() } as any)).toEqual({ status: "no_ffmpeg" });
    const [tool, args] = EXEC.calls[0];
    expect(tool).toBe("ffprobe");
    expect(args.slice(args.indexOf("-f"), args.indexOf("-i") + 2)).toEqual(inputArgs("mov", args[args.indexOf("-i") + 1]));
  });
  it("at most two analyses at once: a third waits for a slot", async () => {
    let open = 0, most = 0;
    const slow = async (_v: Buffer, n: number) => { open++; most = Math.max(most, open); await new Promise((r) => setTimeout(r, 20)); open--; return { frames: [frame(1)], durationSec: 1 }; };
    const rs = await Promise.all([1, 2, 3, 4].map(() => analyzeVideo("T", { bytes: MP4 }, {}, deps({ frames: slow }))));
    expect(rs.every((r) => r.status === "ok")).toBe(true);
    expect(most).toBe(2);
  });
  it("the uploads read stops past the cap even without a content-length; the speech gets the tenant", async () => {
    const chunks = [new Uint8Array(6), new Uint8Array(6)];
    const body = { getReader: () => ({ read: async () => (chunks.length ? { done: false, value: chunks.shift() } : { done: true }), cancel: vi.fn(async () => {}) }) };
    expect((await readCapped({ body }, 10))!.length).toBe(11);
    const transcribe = vi.fn(async () => null);
    await analyzeVideo("T9", { bytes: MP4 }, {}, deps({ transcribe }));
    expect(transcribe).toHaveBeenCalledWith(MP4, "T9");
  });
});
