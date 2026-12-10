/**
 * Tehila (One Of A Kind, prod 2026-11-01..04): her product titles are NAMES
 * ("אנה", "פרינט- קרואלה"), so no title holds "מטפחת" and every scarf ask
 * ended in "לא מצאתי". Her 83 scarves are reachable only by her Hebrew
 * categories, which the category fallback never matched (Latin words only).
 *
 *   - a Hebrew ask resolves her category by stem: מטפחה / מטפחת / מטפחות are one;
 *   - the narrowest category that holds all the words: "מטפחה חגיגית" is
 *     "מטפחות חגיגיות", not every scarf;
 *   - "הקולקציה החדשה" is her "new in";
 *   - a name with a kind ("מטפחת אנה") puts Anna first;
 *   - an empty ask retries the word's other forms (סיכה -> סיכת);
 *   - in stock first; the English "scarf" on her Hebrew store finds the scarves;
 *   - the urban (English) store's searches are unchanged (their own tests).
 */
import { describe, it, expect, vi, afterEach } from "vitest";

vi.mock("@chatcenter/shared", async (importOriginal) => {
  const actual: any = await importOriginal();
  return { ...actual, assertPublicUrl: vi.fn(async () => undefined) };
});

import Woo, { hebrewStem, hebrewVariants, queryStems, recentlyListedWooProduct } from "../services/connectors/woocommerce.adapter";

// These tests read categories on a cold cache in the turn lane, as before 2026-12-09 (turn-prefetch-store-reads.test.ts
// covers the default: a turn never waits on that read).
process.env.WOO_TURN_CATEGORIES = "live";

// Her category tree as her store serves it (public Store API, 2026-11-04), entities and all.
const TREE = [
  { id: 139, name: "2 ב250", count: 1 }, { id: 35, name: "new in", count: 27 }, { id: 15, name: "Uncategorized", count: 10 },
  { id: 19, name: "מטפחות", count: 83 }, { id: 123, name: "מטפחות &#8211; NEW", count: 27 },
  { id: 20, name: "מטפחות חגיגיות", count: 73 }, { id: 24, name: "מטפחות יומיום", count: 71 },
  { id: 30, name: "עגילים", count: 12 }, { id: 28, name: "שרשראות", count: 23 }, { id: 27, name: "תכשיטים", count: 39 },
  { id: 126, name: "עד 99 ש&quot;ח", count: 43 },
];
const p = (id: number, name: string, cats: number[], stock = "instock") =>
  ({ id, name, status: "publish", catalog_visibility: "visible", stock_status: stock, categories: cats.map((c) => ({ id: c, name: TREE.find((t) => t.id === c)?.name })) });
const PRODUCTS = [
  p(25563, "פרינט- קרואלה", [19, 20, 35, 123]), p(25493, "אנה", [19, 20]), p(25473, "טיאנה", [19, 20], "outofstock"),
  p(25454, "פוקהונטס", [19, 24]), p(25439, "מיראבל", [19, 24, 35]),
  p(31001, "עגילי פרח", [27, 30]), p(31002, "סיכת פטנט למטפחת", [27]),
];

let n = 0;
function store() {
  const base = `https://tehila${++n}.example.com`;
  const calls: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    calls.push(decodeURIComponent(url));
    const u = new URL(url);
    let body: any = [];
    if (u.pathname.endsWith("/products/categories")) body = TREE;
    else if (u.pathname.endsWith("/products")) {
      const q = u.searchParams.get("search") ?? "";
      const cat = u.searchParams.get("category");
      // Woo: a substring of the title (her titles never hold "מטפחת" alone).
      body = cat ? PRODUCTS.filter((x) => x.categories.some((c) => String(c.id) === cat)) : q ? PRODUCTS.filter((x) => x.name.includes(q)) : PRODUCTS;
      // Woo's search also reads descriptions: "במלאי" is in the sold-out Tiana's copy.
      if (q === "במלאי" || q === "מה יש כרגע במלאי") body = PRODUCTS.filter((x) => x.id === 25473);
      if (u.searchParams.get("stock_status") === "instock") body = body.filter((x: any) => x.stock_status === "instock");
    }
    return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
  }));
  const run = (args: Record<string, unknown>) =>
    Woo.execute({ toolName: "list_products", args, credentials: { consumerKey: "ck", consumerSecret: "cs" }, config: { storeUrl: base } } as any) as Promise<any[]>;
  return { run, calls };
}
afterEach(() => vi.unstubAllGlobals());

describe("Hebrew stems", () => {
  it("one stem for a word's forms", () => {
    for (const w of ["מטפחה", "מטפחת", "מטפחות"]) expect(hebrewStem(w)).toBe("מטפח");
    expect(hebrewStem("חגיגית")).toBe(hebrewStem("חגיגיות"));
    expect(hebrewStem("החדשה")).toBe("חדש");
    expect(hebrewStem("עגילים")).toBe(hebrewStem("עגיל"));
    expect(hebrewStem("שרשראות")).toBe(hebrewStem("שרשרת"));
  });
  it("the other forms of a word, for a retry", () => {
    expect(hebrewVariants("סיכה")).toEqual(expect.arrayContaining(["סיכת", "סיכות"]));
    expect(hebrewVariants("סיכה")).not.toContain("סיכה");
  });
  it("store words only: 'יש לכם' and 'עד' name nothing", () => {
    expect(queryStems("יש לכם עד")).toEqual([]);
    expect(queryStems("הקולקציה החדשה")).toContain("new");
  });
});

describe("her asks, from the prod conversations", () => {
  it("\"מטפחה חגיגית\" is her festive scarves, in stock first", async () => {
    const s = store();
    const ids = (await s.run({ query: "מטפחה חגיגית" })).map((x) => x.id);
    expect(s.calls.some((u) => /[?&]category=20(&|$)/.test(u))).toBe(true);
    expect(ids.slice(0, 2)).toEqual(expect.arrayContaining([25563, 25493]));
    expect(ids.indexOf(25473)).toBeGreaterThan(ids.indexOf(25493)); // out of stock after
    expect(ids).not.toContain(25454); // an everyday scarf is not festive
  });
  it("\"מטפחת\" / \"מטפחות\" / \"מטפחה\" is all her scarves", async () => {
    for (const query of ["מטפחת", "מטפחות", "מטפחה", "יש לכם מטפחות?"]) {
      const s = store();
      const ids = (await s.run({ query })).map((x) => x.id);
      expect(s.calls.some((u) => /[?&]category=19(&|$)/.test(u))).toBe(true);
      expect(ids).toEqual(expect.arrayContaining([25563, 25493, 25454, 25439]));
    }
  });
  it("\"הקולקציה החדשה\" is her new-in", async () => {
    const s = store();
    const ids = (await s.run({ query: "הקולקציה החדשה" })).map((x) => x.id);
    expect(s.calls.some((u) => /[?&]category=35(&|$)/.test(u))).toBe(true);
    expect(ids).toEqual([25563, 25439]);
  });
  it("\"מטפחת אנה\": Anna first", async () => {
    const ids = (await store().run({ query: "מטפחת אנה" })).map((x) => x.id);
    expect(ids[0]).toBe(25493);
  });
  it("\"עגילים\" is her earrings", async () => {
    expect((await store().run({ query: "עגילים" })).map((x) => x.id)).toEqual([31001]);
  });
  it("no category, no title: the word's other form (סיכה -> סיכת)", async () => {
    const s = store();
    const ids = (await s.run({ query: "סיכה" })).map((x) => x.id);
    expect(ids).toEqual([31002]);
  });
  it("nothing anywhere: empty, never a wrong product", async () => {
    expect(await store().run({ query: "מעיל" })).toEqual([]);
  });
  it("the English \"scarf\" on her Hebrew store finds the scarves", async () => {
    const s = store();
    const ids = (await s.run({ query: "scarf" })).map((x) => x.id);
    expect(s.calls.some((u) => /[?&]category=19(&|$)/.test(u))).toBe(true);
    expect(ids.length).toBeGreaterThanOrEqual(4);
  });
});

describe("a general stock ask (cmw11vyau / cmw1s1vit: \"מה יש כרגע במלאי\")", () => {
  it("is a browse of what is in stock, a scarf and a piece of jewellery, never a title search for במלאי", async () => {
    for (const query of ["מה יש כרגע במלאי", "במלאי", "מה יש"]) {
      const s = store();
      const got = await s.run({ query });
      expect(got.length).toBeGreaterThan(0);
      expect(got.every((x) => x.stock_status === "instock")).toBe(true);
      expect(got.map((x) => x.id)).not.toContain(25473);
      // Different kinds near the top, not only scarves.
      expect(got.slice(0, 3).some((x) => x.categories.some((c: any) => [27, 30].includes(c.id)))).toBe(true);
      expect(s.calls.some((u) => /[?&]search=/.test(u))).toBe(false);
      expect(s.calls.some((u) => /stock_status=instock/.test(u))).toBe(true);
    }
  });
  it("a stock ask that names a kind is that kind's category, in stock first", async () => {
    const s = store();
    const ids = (await s.run({ query: "אילו מטפחות יש במלאי" })).map((x) => x.id);
    expect(s.calls.some((u) => /[?&]category=19(&|$)/.test(u))).toBe(true);
    expect(ids).not.toContain(25473); // sold out, and "במלאי" in its copy is not a match
    expect(ids).toEqual(expect.arrayContaining([25563, 25493, 25454, 25439]));
    expect(s.calls.some((u) => /search=במלאי/.test(u))).toBe(false);
  });
});

describe("a card for a product the store just listed costs no more reads", () => {
  it("the listing is kept two minutes, by store and id; another store's is not", async () => {
    const s = store();
    await s.run({ query: "מטפחה חגיגית" });
    const base = new URL(s.calls.find((u) => u.includes("/products?"))!).origin;
    expect(recentlyListedWooProduct(base, "25493")?.name).toBe("אנה");
    expect(recentlyListedWooProduct(base + "/", "25493")?.name).toBe("אנה");
    expect(recentlyListedWooProduct("https://other.example.com", "25493")).toBeNull();
    expect(recentlyListedWooProduct(base, "99999")).toBeNull();
    vi.useFakeTimers({ now: Date.now() + 3 * 60_000 });
    try { expect(recentlyListedWooProduct(base, "25493")).toBeNull(); } finally { vi.useRealTimers(); }
  });
});

describe("the model searched in Latin; the customer wrote Hebrew (walk 2026-11-08: \"מטפחה חגיגית\" sent as \"scarf\")", () => {
  it("on her Hebrew catalogue the customer's words run too, and the festive category comes first", async () => {
    const s = store();
    const ids = (await s.run({ query: "scarf", customer_query: "מטפחה חגיגית" })).map((x) => x.id);
    expect(s.calls.some((u) => /[?&]category=20(&|$)/.test(u))).toBe(true);
    expect(ids.slice(0, 2)).toEqual(expect.arrayContaining([25563, 25493]));
    expect(ids.indexOf(25454)).toBeGreaterThan(ids.indexOf(25493)); // an everyday scarf after the festive ones
  });
  it("without the customer's words: the model's query as before (all scarves)", async () => {
    const s = store();
    await s.run({ query: "scarf" });
    expect(s.calls.some((u) => /[?&]category=20(&|$)/.test(u))).toBe(false);
  });
  it("an English-title store (urban) keeps the model's translation exactly", async () => {
    const base = `https://urban${++n}.example.com`;
    const calls: string[] = [];
    const CATS = [{ id: 1, name: "Jackets & Coats", count: 6 }, { id: 2, name: "Shirts", count: 8 }, { id: 3, name: "Uncategorized", count: 1 }];
    const COATS = [{ id: 11, name: "Wool Overcoat", status: "publish", catalog_visibility: "visible", stock_status: "instock", categories: [{ id: 1 }] }];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      calls.push(decodeURIComponent(url));
      const u = new URL(url);
      const body = u.pathname.endsWith("/categories") ? CATS : u.searchParams.get("search") === "coat" ? COATS : [];
      return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
    }));
    const run = (args: any) => Woo.execute({ toolName: "list_products", args, credentials: { consumerKey: "ck", consumerSecret: "cs" }, config: { storeUrl: base } } as any) as Promise<any[]>;
    const withOwn = await run({ query: "coat", customer_query: "מעיל לגברים" });
    const callsWith = calls.length; calls.length = 0;
    const without = await run({ query: "coat" });
    expect(withOwn.map((p) => p.id)).toEqual(without.map((p) => p.id));
    expect(calls.filter((u) => /search=/.test(u))).toEqual([expect.stringMatching(/search=coat/)]);
    expect(callsWith).toBeGreaterThanOrEqual(calls.length); // only the categories read is added
  });
});

describe("the bot passes the customer's Hebrew words with a Latin search", () => {
  it("only on list_products, only when the model's query has no Hebrew or names nothing", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const src = readFileSync(join(__dirname, "../services/ai-bot.service.ts"), "utf8");
    // On every channel since 2026-11-13 (Smoovee on WhatsApp), not only the widget's turn.
    // ...and since 2026-11-15 when the model's Hebrew query names nothing ("משטח").
    expect(src).toContain(`if (toolFunctionName === "woocommerce.list_products" && (!/[א-ת]/.test(String(effectiveArgs?.query ?? "")) || genericStoreQuery(effectiveArgs?.query))) {`);
    expect(src).toContain("if (own && /[א-ת]/.test(own)) effectiveArgs = { ...effectiveArgs, customer_query: own };");
  });
});
