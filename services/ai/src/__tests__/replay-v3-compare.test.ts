/** replay-v2 --engine v2|v3|both (2026-11-23): the same turns on both engines, and the comparison table. */
import { describe, it, expect, vi } from "vitest";
vi.mock("../services/connectors", () => ({}));
vi.mock("../services/reply-engine/engine", () => ({ runReplyEngineTurn: vi.fn(), HANDOFF_LINE: { he: "מעבירים אותך עכשיו לטיפול של נציג אנושי שימשיך מכאן.", en: "x" } }));
vi.mock("../services/reply-engine/v3/engine", () => ({ runV3Turn: vi.fn() }));
import { parseArgs, parseEngine, newTally, tallyTurn, compareTable, inventedSentV3 } from "../scripts/replay-v2";

const HAND = "מעבירים אותך עכשיו לטיפול של נציג אנושי שימשיך מכאן.";
describe("--engine", () => {
  it("v2 by default; v3 and both; anything else refused", () => {
    expect(parseArgs(["--tenants", "t"]).engine).toBe("v2");
    expect(parseArgs(["--tenants", "t", "--engine", "both"]).engine).toBe("both");
    expect(parseEngine("V3")).toBe("v3");
    expect(() => parseEngine("v4")).toThrow();
  });
  it("tallies each engine in its own terms and prints them side by side", () => {
    const v2 = newTally(), v3 = newTally();
    tallyTurn(v2, "v2", { reply: "בודקים מול הצוות ונחזור אלייך כאן.", escalation: null, trace: { rounds: 2, rewriteRounds: 1, gate3: { problems: [{ kind: "ungrounded_price" }] }, tokens: { input: 1000, cached: 500 } } }, 8000, []);
    tallyTurn(v3, "v3", { reply: "הבסיס עשוי מפרספקס.", handoff: null, result: { escalation: null }, trace: { calls: [{}], reasked: true, claims: { failed: 0 }, tokens: { input: 1000, cached: 900 } } }, 2000, []);
    tallyTurn(v3, "v3", { reply: HAND, handoff: { reason: "x" }, result: { escalation: { reason: "x" } }, trace: { calls: [{}, {}], claims: { failed: 1 }, tokens: { input: 1000, cached: 0 } } }, 3000, []);
    expect(v2).toMatchObject({ turns: 1, calls: 3, invented: 1, answered: 1 });
    expect(v2.passLines).toBeGreaterThan(0);
    expect(v3).toMatchObject({ turns: 2, calls: 3, invented: 1, inventedSent: 0, styleReasks: 1, answered: 1, handoffs: 1, passLines: 0 });
    const t = compareTable(v2, v3).join("\n");
    expect(t).toMatch(/\| v2 \| 1 \| 0 \| 8000 \| 8000 \| 3\.00 \|/);
    expect(t).toMatch(/\| v3 \| 2 \| 0 \|/);
    expect(t).toMatch(/1\.50/);
  });
  it("a v3 reply sent with a failed claim is counted: never expected", () => {
    const v3 = newTally();
    tallyTurn(v3, "v3", { reply: "זה 99 ₪", handoff: null, result: { escalation: null }, trace: { calls: [{}], claims: { failed: 1 } } }, 1000, []);
    expect(v3.inventedSent).toBe(1);
  });
});

describe("the INVENTED SENT marker (2026-11-23)", () => {
  it("names the reason of a v3 answer sent with a failed claim; nothing on a clean turn or a hand-over", () => {
    expect(inventedSentV3({ reply: "זה הגדול ביותר", handoff: null, trace: { claims: { failed: 1, reasons: ["the fact \"הגדול ביותר\" is not in K1"] } } })).toMatch(/הגדול ביותר/);
    expect(inventedSentV3({ reply: "x", handoff: null, trace: { claims: { failed: 0 } } })).toBeNull();
    expect(inventedSentV3({ reply: "x", handoff: { reason: "r" }, trace: { claims: { failed: 2 } } })).toBeNull();
  });
  it("the report line is written for it", () => {
    const src = require("fs").readFileSync(require("path").join(__dirname, "../scripts/replay-v2.ts"), "utf8");
    expect(src).toContain("- v3 INVENTED SENT: ");
  });
});

describe("★ style re-asks are not invented facts (2026-11-26, the Supervisor)", () => {
  it("a long reply sent as it is, or a style line, is no invented fact sent; a fact is", () => {
    expect(inventedSentV3({ reply: "x", handoff: null, trace: { claims: { failed: 1, reasons: ["the reply is far longer than this business writes (its people usually write about 5 words): say..."] } } })).toBeNull();
    expect(inventedSentV3({ reply: "x", handoff: null, trace: { claims: { failed: 1, reasons: ["style: slash form (\"מתאר/ת\")"] } } })).toBeNull();
    expect(inventedSentV3({ reply: "x 79", handoff: null, trace: { claims: { failed: 2, reasons: ["style: slash form (\"x/y\")", "the price \"79\" names no source this turn has"] } } })).toMatch(/price "79"/);
    // Cut after the check (showsNoCardCut): the quoted words are not in what went out, so nothing invented was sent.
    const cut = "the reply says \"הנה עוד שמלות שמתאימות\" but names none of the products: name the ones you mean";
    expect(inventedSentV3({ reply: "בטח! אחרי שתסתכלי, אפשר לתאם פגישה למדוד אותן בסטודיו.", handoff: null, trace: { showsNoCardCut: "הנה עוד שמלות", claims: { failed: 1, reasons: [cut] } } })).toBeNull();
    expect(inventedSentV3({ reply: "הנה עוד שמלות שמתאימות לך", handoff: null, trace: { claims: { failed: 1, reasons: [cut] } } })).toMatch(/names none/);
  });
  it("the tally: a style re-ask counts as one, not as an invented draft", () => {
    const t = newTally();
    tallyTurn(t, "v3", { reply: "ok", trace: { reasked: true, calls: [1, 2], claims: { failed: 0, reasons: [] }, claimsDrafts: [{ failed: 1, reasons: ["this business opens a conversation with a greeting (80% of first replies ...)"] }] } } as any, 100, []);
    expect(t).toMatchObject({ invented: 0, styleReasks: 1 });
    tallyTurn(t, "v3", { reply: "ok", trace: { reasked: true, calls: [1, 2], claims: { failed: 0, reasons: [] }, claimsDrafts: [{ failed: 1, reasons: ["the material \"עץ\" is not the one the product's data gives"] }] } } as any, 100, []);
    expect(t).toMatchObject({ invented: 1, styleReasks: 1 });
  });
});
