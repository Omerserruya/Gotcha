/**
 * Support gap 2 (2026-12-08, prod audit cmxeo1s1): the length re-ask cut a 14-word draft to "מחיר הדגים מופיע באתר",
 * the opposite of an owner rule, and the owner-rule judge passed it. A length re-ask never changes the meaning, and the
 * judge reads a fact the owner's rule states as beating any source.
 */
import { describe, it, expect } from "vitest";
import { shortenChangesMeaning } from "../services/reply-engine/v3/shorten-meaning";
import { RULE_CHECK_SYSTEM } from "../services/reply-engine/v3/owner-rule-check";

describe("★ shortenChangesMeaning", () => {
  it("★ a 'no' turned into a 'yes': the shorter draft changes the meaning", () => {
    const longer = "אין לנו מחירי דגים באתר כי המלאי משתנה כל יום, אפשר להתקשר לחנות ונשמח לעזור.";
    expect(shortenChangesMeaning(longer, "מחיר הדגים מופיע באתר.")).toBe("negation_dropped");
  });
  it("a 'yes' turned into a 'no'", () => {
    expect(shortenChangesMeaning("הפריט זמין במלאי ואפשר להזמין אותו היום באתר.", "הפריט לא זמין.")).toBe("negation_added");
  });
  it("a number the longer draft never said", () => {
    expect(shortenChangesMeaning("המשלוח מגיע תוך כמה ימי עסקים לכל הארץ.", "משלוח תוך 3 ימים.")).toBe("number_added");
  });
  it("a word the longer draft never said (a new claim)", () => {
    expect(shortenChangesMeaning("המשלוח לכל הארץ ואפשר גם איסוף עצמי מהחנות.", "המשלוח חינם.")).toMatch(/^words_added:/);
  });
  it("★ the same answer in fewer words: no change", () => {
    const longer = "אין לנו מחירי דגים באתר כי המלאי משתנה כל יום, אפשר להתקשר לחנות ונשמח לעזור.";
    expect(shortenChangesMeaning(longer, "אין מחירי דגים באתר, אפשר להתקשר לחנות.")).toBeNull();
    expect(shortenChangesMeaning("The item is not in stock right now, and there is no date yet for when it is back.", "Not in stock, no date yet.")).toBeNull();
  });
});

describe("★ the owner-rule judge: a fact the rule states beats any source", () => {
  it("the instruction is there and generic", () => {
    expect(RULE_CHECK_SYSTEM).toMatch(/A fact the owner's rule states itself/);
    expect(RULE_CHECK_SYSTEM).toMatch(/sends the customer where the rule says not to, BREAKS that rule/);
    expect(RULE_CHECK_SYSTEM).not.toMatch(/[֐-׿]/);
  });
});
