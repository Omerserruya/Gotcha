import { describe, it, expect } from "vitest";
import { listedFiguresOfHers, verifyTurn } from "../services/reply-engine/v3/verify";

describe("★ C 2026-12-15: prices she listed herself, said back", () => {
  it("a list of two or more figures that asks nothing: hers", () => {
    expect([...listedFiguresOfHers("סרטון ראשון בחינם  1590 ל-10 סרטונים  2190-15 סרטונים  20 סרטונים-2690")].sort()).toEqual(["10", "15", "1590", "20", "2190", "2690"]);
  });
  it("one figure, or a question: not hers to state", () => {
    expect(listedFiguresOfHers("300?").size).toBe(0);
    expect(listedFiguresOfHers("זה 300 או 400?").size).toBe(0);
    expect(listedFiguresOfHers("התקציב 300").size).toBe(0);
  });
  it("the reply says her list back: no undeclared price; a price she never gave still is", () => {
    const said = "סרטון ראשון בחינם  1590 ל-10 סרטונים  2190-15 סרטונים  20 סרטונים-2690";
    const ok = verifyTurn({ reply: "תודה! קיבלתי: 1590 ₪ ל-10 סרטונים ו-2190 ₪ ל-15.", claims: [], sources: new Map(), handoff: false, customerSaid: said } as any);
    expect(ok.failed.map((f: any) => f.reason)).not.toContain("the reply states a price it did not declare as a claim with its source");
    const bad = verifyTurn({ reply: "החבילה עולה 990 ₪.", claims: [], sources: new Map(), handoff: false, customerSaid: said } as any);
    expect(bad.failed.map((f: any) => f.reason)).toContain("the reply states a price it did not declare as a claim with its source");
  });
});
