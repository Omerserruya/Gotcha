import { describe, it, expect, vi } from "vitest";
import { numberedRules, readRuleCheck, applyBrokenRules, ruleCheckUser, judgeWith, RULE_CHECK_SYSTEM, ownerRuleCheckOn } from "../services/reply-engine/v3/owner-rule-check";
import { renderOwnerFirst, OWNER_FIRST_MAX } from "../services/reply-engine/v3/prompt";

const owner = { rules: ["לא לתת מחירים של התקנה בלי לבדוק איתי לפני", "לא להבטיח תאריך הגעה"], never: ["מתחרים"], handover: ["שאלות על אחריות"] };

describe("owner-rule-check (2026-12-02)", () => {
  it("numbers every rule by its list; a hand-over keeps its own number", () => {
    expect(numberedRules(owner).map((r) => r.id)).toEqual(["R1", "R2", "N1", "H1"]);
    expect(numberedRules(null)).toEqual([]);
  });
  it("the judge is told the rules beat the knowledge, by meaning, and what is not a breach", () => {
    expect(RULE_CHECK_SYSTEM).toMatch(/beat the knowledge base, the store's catalogue/);
    expect(RULE_CHECK_SYSTEM).toMatch(/Match the rule's meaning, not its words/);
    expect(RULE_CHECK_SYSTEM).toMatch(/inventing, guessing/);
    const u = ruleCheckUser({ rules: numberedRules(owner), incoming: "כמה?", reply: "400", locale: "he" });
    expect(u).toContain("R1 (rule): לא לתת מחירים");
    expect(u).toContain("N1 (never say or bring up): מתחרים");
    expect(u).toContain("H1 (hand the conversation to a person when): שאלות על אחריות");
  });
  it("reads the verdict strictly: unknown ids and sentences not in the draft are dropped; broken JSON is null", () => {
    const rules = numberedRules(owner);
    const v = readRuleCheck('{"broken":[{"rule":"r2","sentences":["יגיע ביום חמישי.","משהו אחר"],"needs_person":false},{"rule":"X9","sentences":[]}]}', rules, "שלום. יגיע ביום חמישי.");
    expect(v?.broken).toHaveLength(1);
    expect(v?.broken[0]).toMatchObject({ rule: { id: "R2" }, sentences: ["יגיע ביום חמישי."], needsPerson: false });
    expect(readRuleCheck('{"broken":[{"rule":"H1","sentences":[]}]}', rules, "x")?.broken[0].needsPerson).toBe(true);
    expect(readRuleCheck("not json", rules, "x")).toBeNull();
    expect(readRuleCheck('{"ok":true}', rules, "x")).toBeNull();
  });
  it("cut and send, cut and hand over, or hand over", () => {
    const [r1, r2, , h1] = numberedRules(owner);
    expect(applyBrokenRules("המשלוח יוצא מחר. יגיע ביום חמישי.", [{ rule: r2, sentences: ["יגיע ביום חמישי."], needsPerson: false }])).toMatchObject({ reply: "המשלוח יוצא מחר.", handoff: null, held: { kept: true, person: false } });
    const p = applyBrokenRules("אנחנו מגיעים לכל הארץ. ההתקנה ארבע מאות.", [{ rule: r1, sentences: ["ההתקנה ארבע מאות."], needsPerson: true }]);
    expect(p?.reply).toBe("אנחנו מגיעים לכל הארץ.");
    expect(p?.handoff).toMatch(/^owner_rule: /);
    expect(applyBrokenRules("יגיע ביום חמישי.", [{ rule: r2, sentences: ["יגיע ביום חמישי."], needsPerson: false }])).toMatchObject({ reply: "", handoff: expect.stringMatching(/^owner_rule: /) });
    expect(applyBrokenRules("האחריות לשנה. שלחי קבלה.", [{ rule: h1, sentences: ["האחריות לשנה."], needsPerson: true }])?.handoff).toMatch(/^owner rule 1: /);
    // No sentence quoted: nothing of the draft is trusted.
    expect(applyBrokenRules("משהו ארוך מספיק כאן.", [{ rule: r2, sentences: [], needsPerson: false }])).toMatchObject({ reply: "", handoff: expect.any(String) });
    expect(applyBrokenRules("x", [])).toBeNull();
  });
  it("judgeWith: JSON mode on the engine's generator; an error or a timeout is null", async () => {
    const generate = vi.fn(async () => ({ content: '{"broken":[]}' }));
    const j = judgeWith(generate, { tenantId: "t", model: "m", metadata: { type: "ai_bot" } });
    expect(await j({ rules: numberedRules(owner), incoming: "a", reply: "b c d", locale: "he" })).toEqual({ broken: [] });
    expect((generate.mock.calls[0] as any)[0]).toMatchObject({ tenantId: "t", model: "m", responseFormat: { type: "json_object" }, metadata: { step: "owner_rule_check" } });
    const bad = judgeWith(vi.fn(async () => { throw new Error("x"); }), { tenantId: "t", model: "m", metadata: {} });
    expect(await bad({ rules: numberedRules(owner), incoming: "a", reply: "b", locale: "he" })).toBeNull();
  });
  it("the switch", () => {
    expect(ownerRuleCheckOn({} as any)).toBe(true);
    expect(ownerRuleCheckOn({ OWNER_RULE_CHECK: "off" } as any)).toBe(false);
  });
  it("the rules first in the context: the precedence line, and the list when it fits", () => {
    expect(renderOwnerFirst({ rules: [], never: [] })).toBeNull();
    const t = renderOwnerFirst(owner)!;
    expect(t).toMatch(/beat the knowledge and the catalogue below/);
    expect(t).toContain("- לא להבטיח תאריך הגעה");
    expect(t).toContain("- never say or bring up: מתחרים");
    const long = renderOwnerFirst({ rules: Array.from({ length: 20 }, () => "א".repeat(OWNER_FIRST_MAX / 10)) })!;
    expect(long).not.toContain("- א");
  });
});
