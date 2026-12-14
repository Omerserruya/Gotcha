/**
 * A product the knowledge names joins the turn (2026-12-14, Clients Onboarding bug 5, Smoovee turn 39102fbf): "מחיר
 * למשטח למיקסר קנווג" (misspelled) searched the store and missed Christina; the knowledge named her for a Kenwood
 * mixer; the reply had no price for her and handed over. Now her product is read by id and its price is in the turn.
 */
import { describe, it, expect } from "vitest";
import { prefetch, NAMED_MAX } from "../services/reply-engine/v3/prefetch";
import { namedInReply } from "../services/reply-engine/v3/cards";

const KNOWLEDGE = "### Source 1: איזה משטח מתאים למיקסר קנווד?\nסמובי כריסטינה מתאים למיקסר Kenwood, במידות 23*40 ס\"מ.\n\n### Source 2: אילו מידות יש למשטח שמתאים למיקסר?\nדגם אסף, שמתאים למיקסר, הוא 46*33.";
const ASSAF = { id: 2196, name: "סמובי אסף - משטח הזזה 46*33 ס\"מ", price: "273" };
const CHRISTINA = { id: 614, name: "סמובי כריסטינה - משטח הזזה 23*40 ס\"מ", price: "219" };
const CATALOGUE = [
  { ref: "2196", title: ASSAF.name },
  { ref: "614", title: CHRISTINA.name },
  { ref: "1433", title: "סמובי אלכסה - משטח הזזה 35*28 ס\"מ" },
];
const cues: any = { knowledge: true, products: true, orders: false, why: [] };

describe("products the knowledge names join the turn", () => {
  it("★ Christina, named by the knowledge and missed by the search, is read and her price is a source", async () => {
    const asked: Array<{ text: string; have: string[] }> = [];
    const r = await prefetch({
      cues, query: "מחיר למשטח למיקסר קנווג", timeoutMs: 2000,
      deps: {
        knowledge: async () => KNOWLEDGE,
        products: async () => ({ ok: true, result: [ASSAF] }),
        orders: null,
        namedIn: async (text, have) => { asked.push({ text, have: [...have] }); return [CHRISTINA]; },
      },
    });
    expect(asked[0].have).toEqual(["2196"]);
    expect(r.shown.map((s) => s.ref)).toEqual(["614", "2196"]);
    const christina = r.blocks.find((b) => b.title.includes("כריסטינה"))!;
    expect(christina.text).toContain("219");
    expect([...r.sources.values()].some((s) => s.kind === "product" && s.text.includes("219"))).toBe(true);
  });

  it("the catalogue reading finds both products the knowledge names", () => {
    expect(namedInReply(KNOWLEDGE, CATALOGUE as any).map((p) => p.ref).sort()).toEqual(["2196", "614"]);
  });

  it("a product already read is never read twice, and at most NAMED_MAX join", async () => {
    const r = await prefetch({
      cues, query: "q", timeoutMs: 2000,
      deps: {
        knowledge: async () => KNOWLEDGE,
        products: async () => ({ ok: true, result: [ASSAF] }),
        orders: null,
        namedIn: async () => [ASSAF, CHRISTINA, { id: 1, name: "a" }, { id: 2, name: "b" }],
      },
    });
    expect(r.shown.map((s) => s.ref)).toEqual(["614", "1", "2196"].slice(0, NAMED_MAX).concat("2196"));
  });

  it("no knowledge read: nothing is asked", async () => {
    let called = false;
    await prefetch({
      cues: { ...cues, knowledge: false, products: true }, query: "q", timeoutMs: 2000,
      deps: { knowledge: async () => "", products: async () => ({ ok: true, result: [ASSAF] }), orders: null, namedIn: async () => { called = true; return []; } },
    });
    expect(called).toBe(false);
  });
});
