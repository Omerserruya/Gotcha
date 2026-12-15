/** The options the model names for a product reach its card ref (2026-12-15). */
import { describe, it, expect } from "vitest";
import { namedOptionsById } from "../services/reply-engine/v3/cards";
import { V3_RESPOND_TOOL } from "../services/reply-engine/v3/prompt";

describe("namedOptionsById", () => {
  it("strings only, by the resolved store id; products without options are not listed", () => {
    const keys: Record<string, string> = { PRODUCT_1: "101" };
    const m = namedOptionsById([
      { id: "PRODUCT_1", options: { "צבע": "זהב", "מידה": "17" } },
      { id: "202", options: { "צבע": 7, "": "x" } },
      { id: "303" },
    ], (id) => keys[String(id)] ?? id);
    expect([...m.entries()]).toEqual([["101", { "צבע": "זהב", "מידה": "17" }]]);
  });
  it("nothing usable: empty", () => {
    expect(namedOptionsById(undefined, (x) => x).size).toBe(0);
    expect(namedOptionsById([null, "x", { id: "1", options: ["a"] }], (x) => x).size).toBe(0);
  });
  it("respond.products items take options", () => {
    const item = (V3_RESPOND_TOOL.function.parameters.properties as any).products.items;
    expect(item.properties.options.type).toBe("object");
    expect(item.required).toEqual(["id"]);
  });
});
