/**
 * Prod Smoovee 2026-12-09: the voice note "בוא ננסה לבדוק על משטח לטמי 4" cued nothing (no "?", no listed word), so
 * the turn read no knowledge and no product; "תמי 4 רגיל לא יודע יש משטח?" read the knowledge only. A model the
 * customer names cues the store and the knowledge; a worded statement (3+ words) cues the knowledge.
 */
import { describe, it, expect } from "vitest";
import { keywordCues } from "../services/reply-engine/v3/cues";

describe("cues: a named model, a worded statement", () => {
  it("★ the voice note: knowledge and products, by the model", () => {
    const c = keywordCues("בוא ננסה לבדוק על משטח לטמי 4");
    expect(c).toMatchObject({ knowledge: true, products: true });
    expect(c.why).toEqual(expect.arrayContaining(["knowledge:model", "products:model"]));
  });
  it("★ the follow-up: the products cue too", () => {
    expect(keywordCues("תמי 4 רגיל לא יודע יש משטח?")).toMatchObject({ knowledge: true, products: true });
  });
  it("★ Teva's statement 'זה לא עובד לכן אני פונה' reads the knowledge", () => {
    const c = keywordCues("זה לא עובד לכן אני פונה");
    expect(c.knowledge).toBe(true);
    expect(c.why).toContain("knowledge:worded");
  });
  it("small talk and two words still read nothing", () => {
    expect(keywordCues("היי")).toMatchObject({ knowledge: false, products: false });
    expect(keywordCues("תודה רבה")).toMatchObject({ knowledge: false, products: false });
    expect(keywordCues("סבבה אחי")).toMatchObject({ knowledge: false, products: false });
  });
});
