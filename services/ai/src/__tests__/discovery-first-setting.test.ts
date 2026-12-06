/**
 * Omer 2026-11-23 (A): a per-employee switch "discovery first" (style.discoveryFirst, default off). A vague product
 * ask ("אני מחפשת שמלה לחתונה") gets one or two discovery questions (when, what style) and no forced search or
 * cards, until the customer gives a style or an attribute. Both engines.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { withoutHeldTools, heldReplyLeaks, discoveryHold, discoveryState, attributeGiven, discoveryFirstOn, MIN_DISCOVERY_ANSWERS, barePriceAsk } from "../services/reply-engine/gates";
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
  it("lifts with an attribute only after enough answers (2026-11-23); an ask to see lifts at once; a thanks never holds", () => {
    expect(MIN_DISCOVERY_ANSWERS).toBe(2);
    // One answer, even with an attribute: still held.
    expect(discoveryHold(ON, "משהו בגווני שמנת עם שרוול", ["אני מחפשת שמלה לחתונה"])).toBe(true);
    // Two answers, one of them with an attribute: lifted.
    expect(discoveryHold(ON, "משהו בגווני שמנת עם שרוול", ["אני מחפשת שמלה לחתונה", "באוגוסט"])).toBe(false);
    expect(discoveryHold(ON, "אני מחפשת שמלה, מה יש לכם?")).toBe(false);
    expect(discoveryHold(ON, "תראו לי שמלות")).toBe(false);
    expect(discoveryHold(ON, "תודה")).toBe(false);
    // An attribute in the first ask itself is not yet understanding her.
    for (const m of ["אני מחפשת שמלה שחורה", "אני מחפשת שמלה עד 500 שקל", "אני מחפשת שמלה במידה M"]) expect(discoveryHold(ON, m), m).toBe(true);
    // A price ask that names the product still lifts it, as before.
    expect(discoveryHold(ON, "כמה עולה שמלת ערב?", ["אני מחפשת שמלה"])).toBe(false);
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
    expect(src).toContain('} else if (disc.decision?.kind === "execute" && !discoveryNoCards) {');
    expect(src).toContain("if (!choiceShortCircuit && !discoveryNoCards && preSearch2Enabled()");
    expect(src.split("if (!choiceShortCircuit && !discoveryNoCards && !presearch2 && !discoveryForceTool").length - 1).toBe(2);
    expect(src).toContain("safeReply && !discoveryNoCards && productTurn?.staged.length ? productTurn.staged : undefined");
    expect(src).toContain("Discovery first (the business's setting): the customer's ask is still general.");
  });
});

describe("★ the Medina rehearsal, turn by turn (2026-11-23, conversation c6a0b049)", () => {
  const turns = ["היי", "אני מחפשת שמלת כלה", "באוגוסט", "משהו עם תחרה ומחוך", "כמה זה עולה?"];
  const at = (i: number) => discoveryState(ON, turns[i], turns.slice(0, i + 1));
  it("1 a greeting: nothing held", () => expect(at(0)).toMatchObject({ hold: false, noCards: false }));
  it("2 the first ask: a discovery question, no card", () => expect(at(1)).toMatchObject({ hold: true, noCards: true }));
  it("3 'באוגוסט' (a date, no attribute): still a discovery question, no card", () => expect(at(2)).toMatchObject({ hold: true, noCards: true, why: "no_attribute" }));
  it("4 'תחרה ומחוך', the second answer, with an attribute: cards", () => expect(at(3)).toMatchObject({ hold: false, noCards: false, why: "understood" }));
  it("5 'כמה זה עולה?': the text answers, no card", () => expect(at(4)).toMatchObject({ hold: false, noCards: true, why: "bare_price" }));
  it("a bare price ask, or another question, while held: no card, and no discovery question instead of the answer", () => {
    expect(discoveryState(ON, "כמה זה עולה?", ["אני מחפשת שמלת כלה"])).toMatchObject({ hold: false, noCards: true });
    expect(discoveryState(ON, "מה שעות הפתיחה?", ["אני מחפשת שמלת כלה"])).toMatchObject({ hold: false, noCards: true, why: "other_question" });
    // And the hold is back on the next answer: neither lifted it.
    expect(discoveryState(ON, "בסדר", ["אני מחפשת שמלת כלה", "כמה זה עולה?"]).hold).toBe(true);
  });
  it("a price ask that names a product is no bare price ask", () => {
    expect(barePriceAsk("כמה זה עולה?")).toBe(true);
    expect(barePriceAsk("כמה עולה שמלת ערב?")).toBe(false);
  });
  it("off: every employee without discoveryFirst is unchanged", () => {
    for (let i = 0; i < turns.length; i++) expect(discoveryState({}, turns[i], turns.slice(0, i + 1))).toMatchObject({ hold: false, noCards: false });
  });
  it("v2 holds cards on noCards, and the turn part only on hold", () => {
    const src = readFileSync(join(__dirname, "../services/reply-engine/engine.ts"), "utf8");
    expect(src).toContain("if (discoveryNoCards && (final.cards ?? []).length) {");
    expect(src).toContain("const listed = !discoveryNoCards && !cardChannel");
    expect(src).toContain("discoveryHold: discoveryHoldNow,");
  });
});

describe("★ while held no product tool is offered (2026-11-23, Medina rerun: the model searched itself on 'באוגוסט')", () => {
  it("withoutHeldTools drops every store search, product read and card tool, and nothing else", () => {
    const names = ["woocommerce.list_products", "shopify.search_products", "woocommerce.get_product", "send_product_card", "send_product_carousel", "woocommerce.get_order", "search_knowledge", "escalate_to_human"];
    const kept = withoutHeldTools(names.map((name) => ({ function: { name } }))).map((t) => t.function.name);
    expect(kept).toEqual(["woocommerce.get_order", "search_knowledge", "escalate_to_human"]);
  });
  it("heldReplyLeaks: pointing below, or a product search that ran", () => {
    expect(heldReplyLeaks("כאן למטה שתי אפשרויות: שמלת נסיכה ושמלת בת ים.", false)).toBe(true);
    expect(heldReplyLeaks("ואיזה סגנון מחפשים?", true)).toBe(true);
    expect(heldReplyLeaks("ואיזה סגנון מחפשים?", false)).toBe(false);
  });
  it("legacy and v2 take the tools away and replace a leak", () => {
    const legacy = readFileSync(join(__dirname, "../services/ai-bot.service.ts"), "utf8");
    expect(legacy).toContain("tools = withoutHeldTools(tools as any[]) as any;");
    expect(legacy).toContain("deliverableText = productQuestionLine(replyLocale);");
    const v2 = readFileSync(join(__dirname, "../services/reply-engine/engine.ts"), "utf8");
    expect(v2).toContain("if (discoveryHoldNow) { surface.tools = withoutHeldTools(surface.tools);");
    expect(v2).toContain("final = { ...final, reply: productQuestionLine(locale), cards: [] }; (trace as any).discoveryLeakReplaced = true;");
  });
});

describe("★ no product render while cards are held (2026-11-23, Medina dev, conversation cd804a1f: the price answer became a veil line)", () => {
  it("the legacy render block is skipped on noCards, before any product text is built", () => {
    const legacy = readFileSync(join(__dirname, "../services/ai-bot.service.ts"), "utf8");
    const skip = legacy.indexOf("} else if (productEnvelope && discoveryNoCards) {");
    const render = legacy.indexOf("} else if (productEnvelope) {");
    expect(skip).toBeGreaterThan(0);
    expect(render).toBeGreaterThan(skip);
    expect(legacy.slice(skip, render)).not.toMatch(/replyText\s*=/);
    // ...and the price turn of the rehearsal is a noCards turn.
    expect(discoveryState(ON, "כמה זה עולה?", ["היי", "אני מחפשת שמלת כלה", "באוגוסט", "משהו עם תחרה ומחוך", "כמה זה עולה?"]).noCards).toBe(true);
  });
});
