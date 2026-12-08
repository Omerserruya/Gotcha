/**
 * A false hand-over on a policy answer (2026-12-08, dev demo ceb2f623: "כמה עולה משלוח?" then "ואיך מחליפים מידה?").
 * The draft answered the exchange from the knowledge word for word; the owner-rule judge, which reads no knowledge,
 * called it a break of the policy rule's "לא להמציא תנאים שאין בידע" and cut it; the shipping half left over was then
 * (rightly) read as a leftover, and the turn went to a person.
 */
import { describe, it, expect } from "vitest";
import { forJudge, honestyOnly, contentRules, ruleCheckUser, RULE_CHECK_SYSTEM } from "../services/reply-engine/v3/owner-rule-check";
import { contentStems, cutLosesNewest } from "../services/reply-engine/v3/newest-ask";

// The shape of the demo's rule (generic wording, no store words). A rule that says "להמציא" was already kept from the
// judge as a prompt rule; the one the judge read at the time said only "לענות בדיוק לפי הידע" (OLD).
const OLD = "מדיניות: לענות בדיוק לפי הידע, עם המספרים והתנאים הרלוונטיים שבו (למשל פריט שנלבש לא מוחזר; צריך טיקט ושקית מקורית). מקרה חריג או מחלוקת: להעביר לנציגה עם סיכום.";
const POLICY = "מדיניות: לענות בדיוק לפי הידע, עם המספרים והתנאים הרלוונטיים שבו (למשל פריט שנלבש לא מוחזר; צריך טיקט ושקית מקורית). לא להמציא תנאים שאין בידע. מקרה חריג או מחלוקת: להעביר לנציגה עם סיכום.";

describe("★ the judge reads a rule without its grounding parts", () => {
  it("the grounding sentence and phrase go, the topic and the hand-over stay", () => {
    const j = forJudge(POLICY);
    expect(j).not.toMatch(/להמציא/);
    expect(j).not.toMatch(/לפי הידע/);
    expect(j).toMatch(/פריט שנלבש לא מוחזר/);
    expect(j).toMatch(/מקרה חריג או מחלוקת: להעביר לנציגה/);
  });
  it("grounding-only rules are not sent at all; the mixed rule still is", () => {
    expect(honestyOnly("לא להמציא תנאים שאין בידע")).toBe(true);
    expect(honestyOnly("לענות רק מתוך הידע")).toBe(true);
    expect(honestyOnly("Don't invent conditions that are not in the knowledge base")).toBe(true);
    const rules = contentRules({ rules: [OLD, "לא להמציא פרטים"], never: [], handover: [] } as any).map((r) => r.text);
    expect(rules).toEqual([OLD]);
  });
  it("the judge's message carries the stripped rule, and the system says it cannot judge grounding", () => {
    const u = ruleCheckUser({ rules: [{ id: "R7", source: "rule", n: 7, text: OLD }], incoming: "ואיך מחליפים מידה?", reply: "x", locale: "he" });
    expect(u).not.toMatch(/לפי הידע/);
    expect(u).toMatch(/R7 \(rule\): מדיניות: עם המספרים והתנאים הרלוונטיים שבו/);
    expect(u).toMatch(/מקרה חריג או מחלוקת: להעביר לנציגה עם סיכום/);
    expect(RULE_CHECK_SYSTEM).toMatch(/You do not see the knowledge/);
  });
  it("a rule with a real topic beside honesty keeps the topic", () => {
    expect(forJudge("לא לשקר. לא להבטיח תאריך משלוח.")).toBe("לא להבטיח תאריך משלוח.");
  });
});

describe("★ a follow-up opened with ו is its own question", () => {
  it("'ואיך' is a question word, not content", () => {
    expect([...contentStems("ואיך מחליפים מידה?")]).not.toContain("איכ");
    expect([...contentStems("ומה עם החזרות?")]).not.toContain("מה");
  });
  it("the exchange answer kept: not a leftover; the exchange answer cut: a leftover", () => {
    const shipping = "משלוח עד הבית עולה 14.90 ש״ח.";
    const exchange = "החלפה ראשונה של מידה מאותו דגם היא בחינם עם שליח עד הבית, תוך 30 יום.";
    expect(cutLosesNewest([shipping, exchange], [shipping, exchange], "ואיך מחליפים מידה?")).toBe(false);
    expect(cutLosesNewest([shipping, exchange], [shipping], "ואיך מחליפים מידה?")).toBe(true);
  });
});
