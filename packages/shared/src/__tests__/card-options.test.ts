/** The options a shopper named, resolved on a product card (2026-12-15, demo2: gold, size 17, nothing chosen). */
import { describe, it, expect } from "vitest";
import { chooseCardOptions } from "../lib/card-options";

const card = {
  optionNames: ["צבע", "מידה"],
  variants: [
    { variantId: "v1", options: ["זהב", "16"], available: true },
    { variantId: "v2", options: ["זהב", "17"], available: true },
    { variantId: "v3", options: ["כסף", "17"], available: true },
    { variantId: "v4", options: ["כסף", "18"], available: false },
  ],
};

describe("chooseCardOptions", () => {
  it("every option named and one in-stock variant has them: that variant", () => {
    expect(chooseCardOptions(card, { "צבע": "זהב", "מידה": "17" })).toEqual({ selectedVariantId: "v2" });
  });
  it("labels and values match whatever the case and spacing; a close label is the card's", () => {
    const en = { optionNames: ["Color", "Size"], variants: [{ variantId: "a", options: ["Rose Gold", "S"], available: true }, { variantId: "b", options: ["Silver", "S"], available: true }] };
    expect(chooseCardOptions(en, { color: " rose  gold ", size: "s" })).toEqual({ selectedVariantId: "a" });
    expect(chooseCardOptions(en, { "Color name": "Silver" })).toEqual({ selectedOptions: { Color: "Silver" } });
  });
  it("only some named: those, by the card's labels and the store's spelling", () => {
    expect(chooseCardOptions(card, { "צבע": "זהב" })).toEqual({ selectedOptions: { "צבע": "זהב" } });
  });
  it("the full set is out of stock: no variant, the options pre-selected", () => {
    expect(chooseCardOptions(card, { "צבע": "כסף", "מידה": "18" })).toEqual({ selectedOptions: { "צבע": "כסף", "מידה": "18" } });
  });
  it("a label or a value the card does not have is dropped, never invented", () => {
    expect(chooseCardOptions(card, { "צבע": "ורוד", "מידה": "17" })).toEqual({ selectedOptions: { "מידה": "17" } });
    expect(chooseCardOptions(card, { "חומר": "זהב" })).toEqual({});
    expect(chooseCardOptions(card, { "צבע": "ורוד" })).toEqual({});
  });
  it("junk in, nothing out", () => {
    expect(chooseCardOptions(card, null)).toEqual({});
    expect(chooseCardOptions(card, ["זהב"])).toEqual({});
    expect(chooseCardOptions(card, { "צבע": 5 })).toEqual({});
    expect(chooseCardOptions({ optionNames: [], variants: [] }, { "צבע": "זהב" })).toEqual({});
    expect(chooseCardOptions(null, { "צבע": "זהב" })).toEqual({});
  });
});
