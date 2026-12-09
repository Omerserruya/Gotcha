/**
 * ★ Card task b (2026-12-09): a "what goes with it" turn never cards the product itself or another of its kind.
 */
import { describe, it, expect } from "vitest";
import { COMPLEMENT_ASK, complementRefs, kindOfTitle } from "../services/reply-engine/v3/cards";

const pool = [
  { ref: "1", title: "Lisse טייץ V" },
  { ref: "2", title: "Lisse טופ כיווצים" },
  { ref: "3", title: "Astra טייץ סיליקון" },
  { ref: "4", title: "Astra גופייה" },
  { ref: "5", title: "Lisse טייץ קצר" },
];

describe("★ COMPLEMENT_ASK", () => {
  it("asks for what goes with it", () => {
    for (const s of ["מה מתאים לזה?", "עם מה לשלב את הטייץ?", "יש טופ מאותו סט?", "מה הולך עם זה", "what goes with this?", "something to complete the look"]) expect(COMPLEMENT_ASK.test(s)).toBe(true);
  });
  it("not a plain question about the product", () => {
    for (const s of ["מה המחיר?", "יש במידה M?", "זה מתאים לריצה?", "do you have it in black?"]) expect(COMPLEMENT_ASK.test(s)).toBe(false);
  });
});

describe("★ complementRefs", () => {
  it("the kind: the word after a shared collection", () => {
    expect(kindOfTitle("Lisse טייץ V", pool)).toBe("טייץ");
    expect(kindOfTitle("Astra גופייה", pool)).toBe("גופיי");
  });
  it("drops the anchor and its kind, keeps the rest in order", () => {
    const r = complementRefs([{ productId: "1" }, { productId: "3" }, { productId: "2" }, { productId: "4" }, { productId: "5" }], pool[0], pool);
    expect(r.refs).toEqual([{ productId: "2" }, { productId: "4" }]);
    expect(r.dropped).toEqual(["1", "3", "5"]);
  });
  it("no anchor: unchanged; a slug ref is kept", () => {
    expect(complementRefs([{ productId: "1" }], null, pool).refs).toEqual([{ productId: "1" }]);
    expect(complementRefs([{ handle: "x" }, { productId: "1" }], pool[0], pool).refs).toEqual([{ handle: "x" }]);
  });
});
