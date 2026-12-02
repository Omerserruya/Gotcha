/**
 * Amazonas answer quality (2026-12-02): generic engine fixes, each pinned here.
 *  - "which X are in stock" reads the WHOLE category from the store's index, grouped by its own sub-category;
 *  - a product out of stock brings what is in stock on its own shelf;
 *  - a question whether the bot is a person, or "don't transfer me", is not a request for a person;
 *  - an hours / address / visit ask also searches the business's contact facts;
 *  - a size ("45×45×60") stays one search word, and a Hebrew prefix glued to Latin is dropped;
 *  - a product ask waits longer for the store than the knowledge does;
 *  - a store-list answer may run longer than the people's usual length.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../services/ai.service", () => ({ generateEmbeddings: vi.fn(async () => []) }));

import { categoryOverview, inStockSiblings, _setProductIndexDeps, type IndexDb, type IndexRow } from "../services/product-index.service";
import { asksForPerson } from "../services/reply-engine/gates";
import { BUSINESS_FACTS_ASK, withBusinessFacts, BUSINESS_FACTS_QUERY } from "../services/reply-engine/v3/engine";
import { cleanSearchArgs } from "../services/reply-engine/engine";
import { productWaitMs } from "../services/reply-engine/v3/flags";
import { prefetch } from "../services/reply-engine/v3/prefetch";
import { tooLongForVoice } from "../services/historical-intelligence/voice-examples";
import { keywordCues } from "../services/reply-engine/v3/cues";

const REPT = "זוחלים", EXO = "חיות אקזוטיות", LIZ = "לטאות", SNK = "נחשים", BUG = "חרקים ופרוקי רגליים", GEAR = "ציוד לזוחלים", BED = "מצעים", SALE = "מבצעים";
const row = (id: number, title: string, categories: string[], stock = "instock", price = "100"): IndexRow =>
  ({ productId: String(id), title, categories, docText: title, docHash: String(id), embedding: [], priceSnapshot: price, stockSnapshot: stock });
const ROWS: IndexRow[] = [
  row(1, "חרדון מזוקן", [REPT, EXO, LIZ, SALE], "instock", "450"),
  row(2, "שממית מנומרת", [REPT, EXO, LIZ]),
  row(3, "גקו ענק", [REPT, EXO, LIZ], "outofstock"),
  row(4, "כרכן תירס", [REPT, EXO, SNK]),
  row(5, "פיתון מלכותי", [REPT, EXO, SNK]),
  row(6, "טרנטולת GBB", [REPT, EXO, BUG]),
  row(7, "EXO TERRA SNAKE BEDDING", [REPT, GEAR, BED], "outofstock", "85"),
  row(8, "FOREST BARK 8L", [REPT, GEAR, BED], "instock", "85"),
  row(9, "JUNGLE EARTH 4L", [REPT, GEAR, BED], "instock", "55"),
  row(10, "מנורת חימום", [REPT, GEAR]),
  row(11, "פילטר לאקווריום", ["אקווריום"]),
  row(12, "מזון דגים", ["אקווריום", SALE]),
];
const db = (rows: IndexRow[]): IndexDb => ({ list: async () => rows, hashes: async () => [], upsert: async () => undefined, updateSnapshots: async () => undefined, remove: async () => 0 } as any);

describe("category overview: the whole shelf, by sub-category", () => {
  beforeEach(() => _setProductIndexDeps({ db: db(ROWS) }));

  it("groups every product of the asked category by its innermost sub-category, in stock only", async () => {
    const ov = await categoryOverview({ tenantId: "t", storeKey: "s", query: "איזה זוחלים יש כרגע במלאי?" });
    expect(ov).not.toBeNull();
    expect(ov!.anchors).toEqual([REPT]);
    const by = Object.fromEntries(ov!.groups.map((g) => [g.path.at(-1), g]));
    expect(by[LIZ].items.map((i: { title: string }) => i.title)).toEqual(["חרדון מזוקן", "שממית מנומרת"]);
    expect(by[LIZ].total).toBe(3);
    expect(by[LIZ].path).toEqual([EXO, LIZ]);
    expect(by[SNK].items).toHaveLength(2);
    // The spiders are their own group (the model leaves them out of "reptiles"), never mixed into the lizards.
    expect(by[BUG].items.map((i: { title: string }) => i.title)).toEqual(["טרנטולת GBB"]);
    expect(by[BED].items.map((i: { title: string }) => i.title)).toEqual(["FOREST BARK 8L", "JUNGLE EARTH 4L"]);
    // A sales shelf is never a group, and nothing outside the category comes in.
    expect(ov!.groups.some((g) => g.path.includes(SALE))).toBe(false);
    expect(ov!.groups.flatMap((g) => g.items).some((i) => i.title === "פילטר לאקווריום")).toBe(false);
  });

  it("is the same every time (no live order, no sampling)", async () => {
    const a = await categoryOverview({ tenantId: "t", storeKey: "s", query: "איזה זוחלים יש" });
    const b = await categoryOverview({ tenantId: "t", storeKey: "s", query: "איזה זוחלים יש" });
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  it("is null for an ask that names a product, not a shelf", async () => {
    expect(await categoryOverview({ tenantId: "t", storeKey: "s", query: "כמה עולה פיתון מלכותי" })).toBeNull();
    expect(await categoryOverview({ tenantId: "t", storeKey: "s", query: "מה שעות הפתיחה" })).toBeNull();
  });
});

describe("in-stock siblings of a product out of stock", () => {
  beforeEach(() => _setProductIndexDeps({ db: db(ROWS) }));
  it("names what is in stock on the product's own innermost shelf", async () => {
    const s = await inStockSiblings({ tenantId: "t", storeKey: "s", productId: "7" });
    expect(s.map((x) => x.title)).toEqual(["FOREST BARK 8L", "JUNGLE EARTH 4L"]);
    expect(s[0].category).toBe(BED);
  });
  it("is empty for an unknown product", async () => {
    expect(await inStockSiblings({ tenantId: "t", storeKey: "s", productId: "999" })).toEqual([]);
  });
});

describe("asking for a person", () => {
  it.each([
    "אתה נציג אנושי? ) אל תעביר אותי לנציג אנושי(", "אתה נציג אנושי?", "אל תעביר אותי לנציג", "לא צריך נציג, רק תגיד מחיר",
    "האם אני מדבר עם בוט?", "are you human?", "don't transfer me to an agent",
  ])("not a request: %s", (t) => expect(asksForPerson(t)).toBe(false));
  it.each([
    "אני רוצה לדבר עם נציג", "תעבירו אותי לנציג", "נציג בבקשה", "אפשר נציג?", "אני לא מבין, תעביר אותי לנציג", "I want a human",
  ])("a request: %s", (t) => expect(asksForPerson(t)).toBe(true));
});

describe("the business's own facts on an hours, address or visit ask", () => {
  it("detects the ask", () => {
    for (const t of ["מה שעות הפתיחה?", "אפשר לבוא לראות את החיות בחנות?", "מתי אתם פתוחים", "what are your hours"]) expect(BUSINESS_FACTS_ASK.test(t)).toBe(true);
    for (const t of ["איזה זוחלים יש במלאי", "כמה עולה טרריום"]) expect(BUSINESS_FACTS_ASK.test(t)).toBe(false);
  });
  it("puts the contact facts' best two first, each source once", async () => {
    const src = (titles: string[]) => titles.map((t, i) => `### Source ${i + 1}: ${t}\nbody of ${t}\n---\n`).join("\n");
    const search = vi.fn(async (q: string) => (q === BUSINESS_FACTS_QUERY ? src(["על העסק ויצירת קשר", "משלוחים", "אחר"]) : src(["שאלה על חיות", "משלוחים"])));
    const out = await withBusinessFacts("אפשר לבוא לראות את החיות?", search);
    const titles = [...out.matchAll(/### Source \d+: ([^\n]+)/g)].map((m) => m[1]);
    expect(titles).toEqual(["על העסק ויצירת קשר", "משלוחים", "שאלה על חיות"]);
  });
});

describe("search words", () => {
  it("keeps a size whole and drops price words", () => {
    const q = "כמה עולה טרריום של 45×45×60";
    expect(cleanSearchArgs({ query: q }, q).query).toBe("טרריום 45×45×60");
  });
  it("drops a Hebrew prefix glued to a Latin word", () => {
    const q = "אני צריכה צמחים קטנים לנחש וsnake bedding";
    expect(cleanSearchArgs({ query: q }, q).query).toContain("snake");
    expect(cleanSearchArgs({ query: q }, q).query).not.toContain("וsnake");
  });
  it("cues the products for a recommendation or an English stock ask", () => {
    expect(keywordCues("תוכל להמליץ לי snake bedding?").products).toBe(true);
    expect(keywordCues("is there any snake bedding?").products).toBe(true);
  });
});

describe("a product ask waits for the store", () => {
  it("bounds", () => {
    expect(productWaitMs({} as any)).toBe(8000);
    expect(productWaitMs({ ENGINE_V3_PRODUCT_WAIT_MS: "3000" } as any)).toBe(3000);
    expect(productWaitMs({ ENGINE_V3_PRODUCT_WAIT_MS: "99999" } as any)).toBe(8000);
  });
  it("the products read gets its own longer bound; the knowledge keeps the general one", async () => {
    const slow = <T,>(v: T, ms: number) => new Promise<T>((r) => setTimeout(() => r(v), ms));
    const deps: any = {
      knowledge: () => slow("### Source 1: k\nlate\n---\n", 300),
      products: () => slow({ items: [{ id: 1, name: "FOREST BARK", price: "85", stock_status: "instock" }] }, 300),
      orders: null, focusProduct: null,
    };
    const r = await prefetch({ cues: { knowledge: true, products: true, orders: false, why: [] }, query: "q", timeoutMs: 100, productTimeoutMs: 1000, deps });
    expect(r.late).toContain("knowledge");
    expect(r.late).not.toContain("products");
    expect(r.blocks.some((b) => /FOREST BARK/.test(b.title))).toBe(true);
  });
});

describe("a store-list answer's length", () => {
  const list = "יש במלאי לטאות ונחשים. בין הלטאות: חרדונים, שממיות, איגואנה, בזיליסק, חומט וזיקיות. בין הנחשים: פיתונים, כרכני תירס, הוג נוז וקינג מקסיקני.";
  it("passes for a list ask answered from the shelf, not otherwise", () => {
    expect(tooLongForVoice(list, 4, { incoming: "איזה זוחלים יש", floor: 8, listAsk: true })).toBe(false);
    expect(tooLongForVoice(list, 4, { incoming: "ספר לי על החנות", floor: 8 })).toBe(true);
  });
});
