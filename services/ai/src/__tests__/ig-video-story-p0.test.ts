/**
 * P0 2026-12-15 (dev, Omer's reply "היי מה הקישור לגקט??" to a video story, turn e8920ab4): the video's match took 17 s,
 * the 15 s photo wait passed, the model composed ".../product/גקט-אלורי-בז" and the claims gate handed the turn over.
 * (1) a video waits longer; (2) a composed link is replaced by a real one of this turn, or dropped, never a hand-over by
 * itself; (3) the late note forbids writing a link.
 */
import { describe, it, expect, afterEach, vi } from "vitest";
vi.mock("@chatcenter/shared", () => ({ prisma: {} }));
vi.mock("../services/visual-match.service", () => ({ matchProductFromImage: vi.fn() }));
vi.mock("../services/video-analysis.service", () => ({ analyzeVideo: vi.fn() }));
import { realLinkFor, withRealLinks, dropComposedLinks, linksNotInSources } from "../services/reply-engine/v3/verify";
import { visualMatchWaitMs, visualVideoWaitMs, waitForMatch, LATE_PICTURE_NOTE } from "../services/reply-engine/v3/visual-note";

const REAL = "https://demo-store.example/product/%d7%92%d7%b3%d7%a7%d7%98-%d7%90%d7%9c%d7%95%d7%a8%d7%99-%d7%91%d7%96/";
const PRODUCTS = [
  { title: "ג׳קט אלורי בז׳", url: REAL },
  { title: "ג׳קט לונה חום כהה", url: "https://demo-store.example/product/luna/" },
];

describe("★ (2) a composed link: the real one of this turn, or none", () => {
  it("the link's last words all in one product's name: that product's link", () => {
    expect(realLinkFor("https://demo-store.example/product/גקט-אלורי-בז", PRODUCTS)).toBe(REAL);
    expect(realLinkFor("https://demo-store.example/product/ג׳קט-לונה", PRODUCTS)).toBe("https://demo-store.example/product/luna/");
  });
  it("no product, two that fit, or one word only: none", () => {
    expect(realLinkFor("https://demo-store.example/product/מעיל-צמר", PRODUCTS)).toBeNull();
    expect(realLinkFor("https://demo-store.example/product/גקט", PRODUCTS)).toBeNull();
    expect(realLinkFor("https://demo-store.example/product/גקט-חום", [{ title: "ג׳קט חום קצר", url: "https://a/1" }, { title: "ג׳קט חום ארוך", url: "https://a/2" }])).toBeNull();
  });
  it("withRealLinks replaces only the links named as composed, keeping the punctuation after them", () => {
    const reply = "הנה הקישור: https://demo-store.example/product/גקט-אלורי-בז. ועוד https://other.example/x";
    const r = withRealLinks(reply, ["demo-store.example/product/גקט-אלורי-בז"], PRODUCTS);
    expect(r.replaced).toBe(1);
    expect(r.text).toBe(`הנה הקישור: ${REAL}. ועוד https://other.example/x`);
  });
  it("dropComposedLinks: the link's sentence goes; nothing of substance left is null", () => {
    const bad = ["demo-store.example/product/גקט-אלורי-בז"];
    expect(dropComposedLinks("בסטורי רואים ג׳קט קצר בצבע בז׳ עם כיסים. הנה הקישור: https://demo-store.example/product/גקט-אלורי-בז", bad)).toBe("בסטורי רואים ג׳קט קצר בצבע בז׳ עם כיסים.");
    expect(dropComposedLinks("הנה הקישור: https://demo-store.example/product/גקט-אלורי-בז", bad)).toBeNull();
    expect(dropComposedLinks("אין כאן קישור בכלל.", bad)).toBeNull();
  });
  it("the gate still finds it (the check is unchanged): a link no source gives", () => {
    expect(linksNotInSources("https://demo-store.example/product/גקט-אלורי-בז", new Map(), [])).toEqual(["demo-store.example/product/גקט-אלורי-בז"]);
  });
});

describe("★ (1) a video waits longer than a photo; (3) the late note forbids links", () => {
  afterEach(() => { delete process.env.VISUAL_MATCH_WAIT_MS; delete process.env.VISUAL_MATCH_VIDEO_WAIT_MS; });
  it("22 s by default, never under the photo wait, and its own switch", () => {
    expect(visualMatchWaitMs({} as any)).toBe(15000);
    expect(visualVideoWaitMs({} as any)).toBe(22000);
    expect(visualVideoWaitMs({ VISUAL_MATCH_WAIT_MS: "30000" } as any)).toBe(30000);
    expect(visualVideoWaitMs({ VISUAL_MATCH_VIDEO_WAIT_MS: "5000" } as any)).toBe(5000);
  });
  it("a match that takes 17 of 22 s lands; the same at the photo's 15 is late", async () => {
    const at = 1_000_000;
    const done = (ms: number) => new Promise<any>((res) => setTimeout(() => res({ confidence: "medium", products: [], source: "model" }), ms));
    // Scaled down 1000x: 17 ms against 22 ms and 15 ms.
    expect(await waitForMatch(done(17), Date.now(), 22)).not.toBeNull();
    expect(await waitForMatch(done(17), Date.now(), 15)).toBeNull();
    void at;
  });
  it("the late note: never a link", () => {
    expect(LATE_PICTURE_NOTE).toMatch(/Never write a link/);
  });
});
