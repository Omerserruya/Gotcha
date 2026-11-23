/**
 * Omer 2026-11-23 (A): a per-employee switch "discovery first" (style.discoveryFirst, default off). A vague product
 * ask ("אני מחפשת שמלה לחתונה") gets one or two discovery questions (when, what style) and no forced search or
 * cards, until the customer gives a style or an attribute. Both engines.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { discoveryHold, attributeGiven, discoveryFirstOn } from "../services/reply-engine/gates";
import { buildTurnPart } from "../services/reply-engine/prompt";

const ON = { discoveryFirst: true };

describe("★ discoveryHold", () => {
  it("off by default, and only a true discoveryFirst turns it on", () => {
    expect(discoveryFirstOn({})).toBe(false);
    expect(discoveryFirstOn({ discoveryFirst: "yes" })).toBe(false);
    expect(discoveryFirstOn(JSON.stringify(ON))).toBe(true);
    expect(discoveryHold({}, "אני מחפשת שמלה לחתונה")).toBe(false);
  });
  it("holds a vague ask: a product noun or an occasion, a date, no style or attribute", () => {
    expect(discoveryHold(ON, "אני מחפשת שמלה לחתונה")).toBe(true);
    expect(discoveryHold(ON, "אני מחפשת שמלה לחתונה ב-15 בדצמבר")).toBe(true);
    expect(discoveryHold(ON, "יש לכם שמלות?")).toBe(true);
  });
  it("lifts with a style or an attribute, now or earlier; with an ask to see, a price or stock; never on a thanks", () => {
    expect(discoveryHold(ON, "משהו בגווני שמנת עם שרוול", ["אני מחפשת שמלה לחתונה"])).toBe(false);
    expect(discoveryHold(ON, "אני מחפשת שמלה", ["משהו קלאסי בבקשה"])).toBe(false);
    // Asking to see lifts it, on an ask that would otherwise hold.
    expect(discoveryHold(ON, "אני מחפשת שמלה, מה יש לכם?")).toBe(false);
    for (const m of ["אני מחפשת שמלה שחורה", "שמלה עד 500 שקל", "שמלה במידה M", "תראו לי שמלות", "כמה עולה שמלת ערב?", "תודה"]) expect(discoveryHold(ON, m), m).toBe(false);
    expect(attributeGiven("משטח 30x40")).toBe(true);
    expect(attributeGiven("לחתונה ב-15 בדצמבר")).toBe(false);
  });
  it("v2's turn part tells the model only when it holds", () => {
    const base: any = { stateText: "-", summary: null, knowledge: null, page: null, nowIso: "2026-11-23T10:00:00Z", pendingApprovals: [] };
    expect(buildTurnPart({ ...base, discoveryHold: true })).toMatch(/## Discovery first \(the business's setting\)/);
    expect(buildTurnPart(base)).not.toMatch(/Discovery first/);
  });
  it("the legacy engine forces and runs no search while it holds", () => {
    const src = readFileSync(join(__dirname, "../services/ai-bot.service.ts"), "utf8");
    expect(src).toContain('} else if (disc.decision?.kind === "execute" && !discoveryHoldNow) {');
    expect(src).toContain("if (!choiceShortCircuit && !discoveryHoldNow && preSearch2Enabled()");
    expect(src.split("if (!choiceShortCircuit && !discoveryHoldNow && !presearch2 && !discoveryForceTool").length - 1).toBe(2);
    expect(src).toContain("Discovery first (the business's setting): the customer's ask is still general.");
  });
});
