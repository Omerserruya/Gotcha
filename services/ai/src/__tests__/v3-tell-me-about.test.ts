/**
 * "Tell me about X" finds X (2026-12-08, dev demo c30a0451: "ספרי לי על Astra טייץ v עם פס סיליקון" searched
 * "ספרי לי Astra טייץ": the four-word cap dropped "פס סיליקון", the shorter "Astra טייץ סיליקון" was the hit and its
 * card went out beside an answer about the other product).
 */
import { describe, it, expect } from "vitest";
import { cleanSearchArgs } from "../services/reply-engine/engine";
import { exactTitleHit } from "../services/product-index.service";

const ask = "ספרי לי על Astra טייץ v עם פס סיליקון";

describe("★ asking to be told or shown is not part of the search", () => {
  it("the query keeps the product's own words", () => {
    expect(cleanSearchArgs({ query: ask } as any, ask).query).toBe("Astra טייץ פס סיליקון");
    expect(cleanSearchArgs({ query: "תראי לי Oasis טייץ קלאסי שחור" } as any, "תראי לי Oasis טייץ קלאסי שחור").query).toBe("Oasis טייץ קלאסי שחור");
    expect(cleanSearchArgs({ query: "tell me about the Cloud hoodie" } as any, "tell me about the Cloud hoodie").query).toBe("Cloud hoodie");
  });
  it("and with it the named product is the exact hit, ahead of the shorter title", () => {
    const q = cleanSearchArgs({ query: ask } as any, ask).query;
    expect(exactTitleHit("Astra טייץ v עם פס סיליקון", q)).toBe(true);
    expect(exactTitleHit("Astra טייץ סיליקון", q)).toBe(true);
  });
  it("'ספר' alone (a book) stays a product word", () => {
    expect(cleanSearchArgs({ query: "יש לכם ספר בישול איטלקי טבעוני חדש" } as any, "יש לכם ספר בישול איטלקי טבעוני חדש").query).toBe("ספר בישול איטלקי טבעוני");
  });
});
