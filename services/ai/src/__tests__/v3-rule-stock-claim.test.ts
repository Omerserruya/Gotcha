import { describe, it, expect } from "vitest";
import { checkClaim, type V3Source } from "../services/reply-engine/v3/verify";
import { realClaims } from "../services/reply-engine/v3/engine";

// 2026-12-08, dev final round of c8a421a80 (item 3, run c): the owner's rule said the item is unavailable with no date;
// the model declared that as a stock claim from business_rules, the stock check refused every knowledge source, and
// the right answer went out as the hand-over line alone.
const RULE = "פריט אלפא לא זמין בחנות כרגע ואין צפי לחזרה למלאי.";
const sources = new Map<string, V3Source>([
  ["business_rules", { id: "business_rules", kind: "knowledge", text: RULE } as V3Source],
  ["k1", { id: "k1", kind: "knowledge", text: "פריט אלפא עשוי מבד עמיד למים." } as V3Source],
]);

describe("★ a stock fact the owner's rule states is a real, checked claim", () => {
  it("the rule's words pass against business_rules", () => {
    expect(checkClaim({ kind: "stock", value: "לא זמין בחנות כרגע", sourceId: "business_rules" } as any, sources)).toBeNull();
    expect(checkClaim({ kind: "stock", value: "אין צפי לחזרה למלאי", sourceId: "business_rules" } as any, sources)).toBeNull();
  });
  it("words the rule does not say still fail; a product's stock in ordinary knowledge still fails", () => {
    expect(checkClaim({ kind: "stock", value: "יחזור למלאי בשבוע הבא", sourceId: "business_rules" } as any, sources)).not.toBeNull();
    expect(checkClaim({ kind: "stock", value: "במלאי", sourceId: "k1" } as any, sources)).not.toBeNull();
  });
  it("it counts as a real claim, so no 'nothing answers' gate can force the line alone", () => {
    expect(realClaims([{ kind: "stock", value: "לא זמין בחנות כרגע", sourceId: "business_rules" }])).toHaveLength(1);
  });
});
