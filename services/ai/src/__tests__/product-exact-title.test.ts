/** The product the customer named comes first (2026-12-08, dev demo: a longer, similar title was answered instead). */
import { describe, it, expect, vi, afterEach } from "vitest";

vi.mock("../services/ai.service", () => ({ generateEmbeddings: vi.fn(async () => []) }));
import { exactTitleHit, hybridProductSearch, _setProductIndexDeps } from "../services/product-index.service";

afterEach(() => _setProductIndexDeps());

const row = (productId: string, title: string, categories: string[] = []) => ({ productId, title, categories, docText: title, docHash: productId, embedding: [], priceSnapshot: "1", stockSnapshot: "instock" });

describe("exactTitleHit", () => {
  it("every word of the title in the question, in any order, among other words", () => {
    const q = "כמה עולה טייץ Brush כיווצים? יש עליו מבצע?";
    expect(exactTitleHit("Brush טייץ כיווצים", q)).toBe(true);
    expect(exactTitleHit("Brush טייץ מתרחב כיווצים", q)).toBe(false);
  });
  it("a one-word title is exact only as before (the whole title or the whole query), not by appearing among other words' stems alone", () => {
    expect(exactTitleHit("טייץ", "יש לכם טייץ שחור")).toBe(true); // the whole title is in the query, as before
    expect(exactTitleHit("Brush", "brushes")).toBe(false);
  });
  it("by word stem, case and points ignored", () => {
    expect(exactTitleHit("Linen Shirts", "do you have a linen shirt in blue")).toBe(true);
  });
});

describe("★ hybrid ranking: the product named comes first, the longer similar one after", () => {
  const rows = [
    row("2219", "Brush טייץ מתרחב כיווצים", ["טייצים"]),
    row("2145", "Brush טייץ כיווצים", ["טייצים"]),
    row("2351", "Brush טייץ קצר כיווצים", ["טייצים"]),
    row("2291", "Brush חזיית X בגב", ["חזיות"]),
  ];
  const db: any = { list: async () => rows, hashes: async () => [], upsert: async () => {}, updateSnapshots: async () => {}, remove: async () => 0 };

  it("'כמה עולה טייץ Brush כיווצים? יש עליו מבצע?' ranks 2145 first, marked exact", async () => {
    _setProductIndexDeps({ db, embed: async () => { throw new Error("no embedding in tests"); } });
    const r = await hybridProductSearch({ tenantId: "t1", storeKey: "s1", query: "כמה עולה טייץ Brush כיווצים? יש עליו מבצע?", keywordIds: [], limit: 5 });
    expect(r![0]).toMatchObject({ productId: "2145", exact: true });
    expect(r!.filter((x) => x.exact).map((x) => x.productId)).toEqual(["2145"]);
  });

  it("asking for the longer one by its full name puts it first, ahead of the shorter title it contains", async () => {
    _setProductIndexDeps({ db, embed: async () => { throw new Error("no embedding in tests"); } });
    const r = await hybridProductSearch({ tenantId: "t2", storeKey: "s1", query: "Brush טייץ מתרחב כיווצים במבצע?", keywordIds: [], limit: 5 });
    expect(r!.slice(0, 2).map((x) => x.productId)).toEqual(["2219", "2145"]);
  });
});

describe("★ title words the query cleaning drops are not required (2026-12-08, dev demo 1428/1476)", () => {
  it("'Astra טייץ v עם פס סיליקון' is exact for its own name, with or without the dropped words", () => {
    expect(exactTitleHit("Astra טייץ v עם פס סיליקון", "Astra טייץ פס סיליקון")).toBe(true);
    expect(exactTitleHit("Astra טייץ v עם פס סיליקון", "כמה עולה Astra טייץ v עם פס סיליקון? יש עליו מבצע?")).toBe(true);
    expect(exactTitleHit("Astra טייץ v עם פס סיליקון", "Astra טייץ סיליקון")).toBe(false);
  });
  it("the named product ranks first, ahead of the shorter title it contains", async () => {
    const rows = [row("1476", "Astra טייץ סיליקון", ["טייצים"]), row("1428", "Astra טייץ v עם פס סיליקון", ["טייצים"]), row("1545", "Astra חזיית ספורט", ["חזיות"])];
    _setProductIndexDeps({ db: { list: async () => rows, hashes: async () => [], upsert: async () => {}, updateSnapshots: async () => {}, remove: async () => 0 } as any, embed: async () => { throw new Error("no embedding in tests"); } });
    const r = await hybridProductSearch({ tenantId: "t9", storeKey: "s9", query: "Astra טייץ פס סיליקון", keywordIds: [], limit: 5 });
    expect(r!.slice(0, 2).map((x) => `${x.productId}${x.exact ? "*" : ""}`)).toEqual(["1428*", "1476*"]);
  });
});

