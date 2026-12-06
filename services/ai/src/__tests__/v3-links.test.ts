/**
 * Links as the model sees them (2026-11-28, prod replay on 75821a2f, chanivainberger: the link hand-over came back, the
 * turn's only tool was search_knowledge; a knowledge chunk ended inside a percent-encoded permalink).
 */
import { describe, it, expect } from "vitest";
import { decodedLink, readableLinks, cutOutsideLinks } from "../services/reply-engine/v3/links";

const ENC = "https://chanivainberger.co.il/product/%d7%a2%d7%99%d7%a4%d7%a8%d7%95%d7%9f/";
const DEC = "https://chanivainberger.co.il/product/עיפרון/";

describe("★ links decoded, a cut one taken out", () => {
  it("an encoded link is decoded; an ASCII one is as it was", () => {
    expect(decodedLink(ENC)).toBe(DEC);
    expect(decodedLink("https://x.co/a-b?c=1")).toBe("https://x.co/a-b?c=1");
  });
  it("★ cut inside an escape, or inside a letter's bytes: no link", () => {
    expect(decodedLink("https://chanivainberger.co.il/product/%d7%a2%d7%99%d7%9")).toBeNull();
    expect(decodedLink("https://chanivainberger.co.il/product/%d7%a2%d7%99%d7")).toBeNull();
    expect(decodedLink("https://chanivainberger.co.il/product/%d7%a2%d7%99%")).toBeNull();
  });
  it("in a text: the link decoded, a cut link gone, the words and the punctuation after it kept", () => {
    expect(readableLinks(`עיפרון עיניים: ${ENC}. מחיר 79 ש"ח`)).toBe(`עיפרון עיניים: ${DEC}. מחיר 79 ש"ח`);
    expect(readableLinks("קישור: https://chanivainberger.co.il/product/%d7%a2%d7%99%d7%9")).toBe("קישור: ");
    expect(readableLinks("אין כאן קישור")).toBe("אין כאן קישור");
  });
  it("★ a block is never cut inside a link: the cut goes before it", () => {
    const t = `${"א".repeat(30)} ${ENC} סוף`;
    const cut = cutOutsideLinks(t, 50);
    expect(cut).toBe("א".repeat(30));
    expect(cutOutsideLinks("short", 50)).toBe("short");
    expect(cutOutsideLinks(`${"ב".repeat(60)} ${ENC}`, 40)).toBe("ב".repeat(40));
  });
});

describe("★ where they apply", () => {
  it("the knowledge block and its source, and the knowledge tool's result, read links decoded", async () => {
    const { prefetch } = await import("../services/reply-engine/v3/prefetch");
    const kn = `### Source 1: עפרונות\nעיפרון עיניים ושפתיים: ${ENC} ${"ג".repeat(2600)}`;
    const pf = await prefetch({ cues: { knowledge: true, products: false, orders: false, why: [] }, query: "עיפרון", timeoutMs: 500, deps: { knowledge: async () => kn, products: null, orders: null, focusProduct: null } as any });
    expect(pf.blocks[0].text).toContain(DEC);
    expect(pf.blocks[0].text).not.toMatch(/%d7/i);
    expect(pf.sources.get("K1")!.text).toContain(DEC);
  });
});

describe("★ the knowledge tool's result", () => {
  it("search_knowledge's text reaches the model with its links decoded", async () => {
    const { runToolRound, newTurnTools } = await import("../services/reply-engine/tools");
    const env: any = {
      tenantId: "T", conversationId: "C", aiAgentId: "A", lane: "replay", locale: "he", cardChannel: false, ctx: {}, skills: [],
      toolTimeoutMs: 1000, turn: newTurnTools(),
      deps: { evaluate: async () => ({ decision: "ALLOW" }), ground: async () => null, dispatch: async () => { throw new Error("never"); }, knowledge: async () => `### Source 1: עפרונות\nעיפרון: ${ENC}` },
    };
    const [rec]: any[] = await runToolRound(env, [{ id: "k1", function: { name: "search_knowledge", arguments: JSON.stringify({ query: "עיפרון" }) } }] as any);
    expect(rec.content).toContain(DEC);
    expect(rec.content).not.toMatch(/%d7/i);
  });
});
