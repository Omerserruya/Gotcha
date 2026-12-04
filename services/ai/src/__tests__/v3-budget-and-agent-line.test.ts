/**
 * Her own budget said back is hers, not a store price; and the hand-over line is the agent's own when set
 * (2026-12-04, Supervisor, dev Medina c4dfb820 turns 4 and 5).
 */
import { describe, it, expect } from "vitest";
import { budgetFiguresSaidBack } from "../services/reply-engine/v3/verify";
import { agentHandoffLine } from "../services/reply-engine/v3/handoff-line";

describe("★ her budget figure, said back, is hers", () => {
  it("'עד 10 אלף' said back as 10,000 ש״ח in a budget sentence", () => {
    expect(budgetFiguresSaidBack("וואו, מבינות לגמרי 🤍 בתקציב של עד 10,000 ש״ח כדאי לדבר עם הצוות בטלפון. איך קוראים לך?", "התקציב שלי עד 10 אלף")).toContain("10000");
  });
  it("a price she suggested, confirmed, is never hers", () => {
    expect(budgetFiguresSaidBack("כן, השמלה עולה 300 ש״ח.", "היא עולה 300?")).toEqual([]);
  });
  it("a figure she did not write, in a budget sentence, is not hers", () => {
    expect(budgetFiguresSaidBack("בתקציב של 8,000 ש״ח יש כמה דגמים.", "התקציב שלי עד 10 אלף")).toEqual([]);
  });
});

describe("★ the hand-over line is the agent's own when set", () => {
  const P = { he: "מעבירים אותך עכשיו לטיפול של נציג אנושי שימשיך מכאן.", en: "A person from the team will continue with you here." };
  const own = "אני מעבירה את השיחה לנציגה מהסטודיו, שתמשיך מכאן.";
  it("set, in the conversation's language: the agent's line", () => expect(agentHandoffLine(own, "he", P)).toBe(own));
  it("not set, empty or in another language: the platform's", () => {
    expect(agentHandoffLine(null, "he", P)).toBe(P.he);
    expect(agentHandoffLine("  ", "he", P)).toBe(P.he);
    expect(agentHandoffLine(own, "en", P)).toBe(P.en);
    expect(agentHandoffLine("Our studio rep will take it from here.", "he", P)).toBe(P.he);
  });
});
