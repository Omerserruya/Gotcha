/** replay-v2 --engine v2|v3|both (2026-11-23): the same turns on both engines, and the comparison table. */
import { describe, it, expect, vi } from "vitest";
vi.mock("../services/connectors", () => ({}));
vi.mock("../services/reply-engine/engine", () => ({ runReplyEngineTurn: vi.fn(), HANDOFF_LINE: { he: "מעבירים אותך עכשיו לטיפול של נציג אנושי שימשיך מכאן.", en: "x" } }));
vi.mock("../services/reply-engine/v3/engine", () => ({ runV3Turn: vi.fn() }));
import { parseArgs, parseEngine, newTally, tallyTurn, compareTable } from "../scripts/replay-v2";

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
    expect(v3).toMatchObject({ turns: 2, calls: 3, invented: 1, inventedSent: 0, answered: 1, handoffs: 1, passLines: 0 });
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
