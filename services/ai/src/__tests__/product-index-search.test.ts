/**
 * Product search by meaning as the main path (2026-11-30): the persistent store index, keyword AND meaning fused on
 * every search, a category ask from the index (no whole-catalogue page), the sync's change detection, and the
 * switch (PRODUCT_INDEX_SEARCH off = the old path, unchanged).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../services/ai.service", () => ({ generateEmbeddings: vi.fn(async () => []) }));
vi.mock("@chatcenter/shared", async (importOriginal) => {
  const actual: any = await importOriginal();
  return { ...actual, assertPublicUrl: vi.fn(async () => undefined) };
});
const semanticSpy = vi.hoisted(() => vi.fn(async () => [] as any[]));
vi.mock("../services/catalog-semantic.service", async (importOriginal) => {
  const actual: any = await importOriginal();
  return { ...actual, semanticProductSearch: semanticSpy };
});

import {
  fuseRankings, hybridProductSearch, syncProductIndex, upsertIndexedProduct, categoryCandidates, isCategoryAsk,
  _setProductIndexDeps, type IndexDb, type IndexRow, soundKey, keepMeaningNearKeyword, rewrittenMatches, storeVocabulary,
} from "../services/product-index.service";
import Woo from "../services/connectors/woocommerce.adapter";

// A stand-in for the multilingual embedding model: concept words on axes, so a Hebrew word and its Latin product
// text land on the same axis (what the real model does for meaning, transliteration and synonyms).
const AXES: Record<string, string[]> = {
  scarf: ["scarf", "מטפחה", "מטפחת", "headscarf"],
  festive: ["festive", "חגיגי", "evening", "party"],
  infinity: ["infinity", "אינפיניטי"],
  blanched: ["blanched", "קלופים", "מולבנים"],
  reptile: ["reptile", "זוחל", "gecko", "snake", "lizard"],
  shirt: ["tee", "shirt", "חולצה"],
};
const KEYS = Object.keys(AXES);
let embedded = 0;
const fakeEmbed = async (_t: string, inputs: string[]) => {
  embedded += inputs.length;
  return inputs.map((text) => {
    const low = text.toLowerCase();
    return [...KEYS.map((k) => (AXES[k].some((w) => low.includes(w)) ? 1 : 0)), 0.05];
  });
};

function memoryDb() {
  const rows = new Map<string, IndexRow & { tenantId: string; storeKey: string }>();
  const k = (t: string, s: string, p: string) => `${t}|${s}|${p}`;
  const of = (t: string, s: string) => [...rows.values()].filter((r) => r.tenantId === t && r.storeKey === s);
  const db: IndexDb & { rows: typeof rows } = {
    rows,
    list: vi.fn(async (t, s) => of(t, s).map((r) => ({ ...r }))),
    hashes: vi.fn(async (t, s) => of(t, s).map((r) => ({ productId: r.productId, docHash: r.docHash, priceSnapshot: r.priceSnapshot, stockSnapshot: r.stockSnapshot }))),
    upsert: vi.fn(async (t, s, row) => { rows.set(k(t, s, row.productId), { ...row, tenantId: t, storeKey: s }); }),
    updateSnapshots: vi.fn(async (t, s, p, price, stock) => { const r = rows.get(k(t, s, p)); if (r) { r.priceSnapshot = price; r.stockSnapshot = stock; } }),
    remove: vi.fn(async (t, s, ids) => { let n = 0; for (const id of ids) if (rows.delete(k(t, s, id))) n++; return n; }),
  };
  return db;
}

const P = (id: number, name: string, extra: Record<string, any> = {}) => ({ id, name, status: "publish", catalog_visibility: "visible", stock_status: "instock", price: "100", ...extra });
const CATALOGUE = [
  P(1, "Infinity", { categories: [{ name: "Rings" }] }),
  P(2, "Soho", { categories: [{ name: "Scarves" }], short_description: "A festive silk headscarf" }),
  P(3, "Noting", { categories: [{ name: "Scarves" }], short_description: "An evening scarf for a party" }),
  P(4, "Basic Tee", { categories: [{ name: "Shirts" }] }),
  P(5, "שקדים מולבנים", { categories: [{ name: "פיצוחים" }] }),
  P(6, "Everyday Scarf Tee", { categories: [{ name: "Shirts" }] }),
];

let db: ReturnType<typeof memoryDb>;
beforeEach(() => {
  db = memoryDb();
  embedded = 0;
  _setProductIndexDeps({ db, embed: fakeEmbed });
  semanticSpy.mockClear();
});
afterEach(() => {
  delete process.env.PRODUCT_INDEX_SEARCH;
  delete process.env.PRODUCT_QUERY_REWRITE;
  vi.unstubAllGlobals();
  _setProductIndexDeps();
});

describe("fusion ranking", () => {
  it("★ an exact keyword hit stays first; meaning hits are included; a product in every list outranks one in a single list", () => {
    const r = fuseRankings({ keywordLists: [["k1", "k2"], ["k2", "k3"]], meaning: ["m1", "k2"], exactIds: ["k1"], limit: 10 });
    expect(r[0]).toMatchObject({ productId: "k1", exact: true, via: "keyword" });
    expect(r[1]).toMatchObject({ productId: "k2", via: "both" });
    expect(r.map((x) => x.productId)).toContain("m1");
    expect(r.find((x) => x.productId === "m1")?.via).toBe("meaning");
  });
  it("exact first even when meaning ranks another product higher", () => {
    const r = fuseRankings({ keywordLists: [["x", "exact"]], meaning: ["x", "y"], exactIds: ["exact"], limit: 3 });
    expect(r.map((x) => x.productId)).toEqual(["exact", "x", "y"]);
  });
});

describe("hybrid search over the index (fake embeddings)", () => {
  beforeEach(async () => { await syncProductIndex({ tenantId: "t", storeKey: "s", products: CATALOGUE, complete: true }); });

  it("★ transliteration: 'אינפיניטי' finds the product named Infinity, with no store keyword hit (by meaning, and since 2026-11-30 by its sound too)", async () => {
    const r = await hybridProductSearch({ tenantId: "t", storeKey: "s", query: "אינפיניטי", keywordIds: [] });
    expect(r?.[0]).toMatchObject({ productId: "1", via: "both" });
  });
  it("★ Hebrew meaning vs Latin names: 'מטפחה חגיגית' finds the festive scarves named Soho and Noting, never the tee", async () => {
    const r = await hybridProductSearch({ tenantId: "t", storeKey: "s", query: "מטפחה חגיגית", keywordIds: [] });
    const ids = r!.map((x) => x.productId);
    expect(ids.slice(0, 2).sort()).toEqual(["2", "3"]);
    expect(ids).not.toContain("4");
  });
  it("★ synonym: 'קלופים' finds the product titled 'מולבנים'", async () => {
    const r = await hybridProductSearch({ tenantId: "t", storeKey: "s", query: "שקדים קלופים", keywordIds: [] });
    expect(r?.[0]?.productId).toBe("5");
  });
  it("★ the store's exact keyword hit stays first, and meaning hits come after it", async () => {
    const r = await hybridProductSearch({ tenantId: "t", storeKey: "s", query: "Basic Tee", keywordIds: ["4"], keywordTitles: { 4: "Basic Tee" } });
    expect(r?.[0]).toMatchObject({ productId: "4", exact: true });
    expect(r!.map((x) => x.productId)).toContain("6");
  });
  it("no index for the store: null (the caller keeps its old path)", async () => {
    expect(await hybridProductSearch({ tenantId: "t", storeKey: "other", query: "scarf", keywordIds: [] })).toBeNull();
  });
  it("a failed query embedding keeps the keyword lists", async () => {
    _setProductIndexDeps({ db, embed: async () => { throw new Error("down"); } });
    const r = await hybridProductSearch({ tenantId: "t", storeKey: "s", query: "Basic Tee", keywordIds: ["4"] });
    expect(r?.[0]?.productId).toBe("4");
  });
});

describe("sync change detection", () => {
  it("★ re-embeds only rows whose doc changed, and removes products gone from a complete listing", async () => {
    const first = await syncProductIndex({ tenantId: "t", storeKey: "s", products: CATALOGUE, complete: true });
    expect(first.embedded).toBe(CATALOGUE.length);
    expect(embedded).toBe(CATALOGUE.length);

    embedded = 0;
    const same = await syncProductIndex({ tenantId: "t", storeKey: "s", products: CATALOGUE, complete: true });
    expect(same).toMatchObject({ embedded: 0, unchanged: CATALOGUE.length, removed: 0 });
    expect(embedded).toBe(0);

    const next = CATALOGUE.filter((p) => p.id !== 3).map((p) => (p.id === 2 ? { ...p, name: "Soho Festive" } : p.id === 4 ? { ...p, price: "80", stock_status: "outofstock" } : p));
    const r = await syncProductIndex({ tenantId: "t", storeKey: "s", products: next, complete: true });
    expect(r).toMatchObject({ embedded: 1, removed: 1, snapshots: 1 });
    expect(embedded).toBe(1);
    expect([...db.rows.values()].map((x) => x.productId).sort()).toEqual(["1", "2", "4", "5", "6"]);
    expect([...db.rows.values()].find((x) => x.productId === "4")).toMatchObject({ priceSnapshot: "80", stockSnapshot: "outofstock" });
  });
  it("an incomplete listing (read cut short) never deletes", async () => {
    await syncProductIndex({ tenantId: "t", storeKey: "s", products: CATALOGUE, complete: true });
    const r = await syncProductIndex({ tenantId: "t", storeKey: "s", products: CATALOGUE.slice(0, 2), complete: false });
    expect(r.removed).toBe(0);
    expect(db.rows.size).toBe(CATALOGUE.length);
  });
  it("one product (the webhook entry point): embedded, then unchanged, then removed when unpublished", async () => {
    expect(await upsertIndexedProduct({ tenantId: "t", storeKey: "s", product: CATALOGUE[0] })).toBe("embedded");
    expect(await upsertIndexedProduct({ tenantId: "t", storeKey: "s", product: CATALOGUE[0] })).toBe("unchanged");
    expect(await upsertIndexedProduct({ tenantId: "t", storeKey: "s", product: { ...CATALOGUE[0], status: "draft" } })).toBe("removed");
    expect(db.rows.size).toBe(0);
  });
});

// ── Through the WooCommerce adapter ─────────────────────────────────────

let storeN = 0;
function wooStore(products: any[]) {
  const storeUrl = `https://index-store${++storeN}.example.com`;
  const urls: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    urls.push(url);
    const u = new URL(url);
    let body: any = [];
    if (u.pathname.endsWith("/products/categories")) body = [];
    else if (u.pathname.endsWith("/products")) {
      const inc = u.searchParams.get("include");
      const q = (u.searchParams.get("search") ?? "").toLowerCase();
      if (inc) { const ids = new Set(inc.split(",")); body = products.filter((p) => ids.has(String(p.id))); }
      else if (q) body = products.filter((p) => p.name.toLowerCase().includes(q));
      else { const per = Number(u.searchParams.get("per_page") ?? 10); const page = Number(u.searchParams.get("page") ?? 1); body = products.slice((page - 1) * per, page * per); }
    }
    return { ok: true, status: 200, headers: new Map(), json: async () => body, text: async () => JSON.stringify(body) };
  }));
  const run = (args: Record<string, unknown>) => Woo.execute({ toolName: "list_products", args, credentials: { consumerKey: "ck", consumerSecret: "cs" }, config: { storeUrl }, ctx: { tenantId: "t" } } as any) as Promise<any[]>;
  return { storeUrl, urls, run };
}

describe("category ask through the adapter (PRODUCT_INDEX_SEARCH on)", () => {
  // 130 products: 60 reptiles (every other one sold out), 70 others. Over the old 100-product page.
  const BIG = [
    ...Array.from({ length: 60 }, (_, i) => P(1000 + i, `${["Gecko", "Snake", "Lizard"][i % 3]} ${i}`, { categories: [{ name: "Reptiles" }], stock_status: i % 2 ? "outofstock" : "instock" })),
    ...Array.from({ length: 70 }, (_, i) => P(2000 + i, `Cage ${i}`, { categories: [{ name: "Equipment" }] })),
  ];

  it("★ 'which reptiles are in stock' over 130 products: from the index, read live by id, in stock only, no per_page=100 page", async () => {
    process.env.PRODUCT_INDEX_SEARCH = "on";
    const s = wooStore(BIG);
    await syncProductIndex({ tenantId: "t", storeKey: s.storeUrl, products: BIG, complete: true });
    expect(await isCategoryAsk("t", s.storeUrl, "which reptiles are in stock")).toBe(true);
    const out = await s.run({ query: "which reptiles are in stock", in_stock: true, per_page: 10 });
    expect(out.length).toBe(10);
    expect(out.every((p: any) => p.stock_status === "instock" && p.categories[0].name === "Reptiles")).toBe(true);
    expect(s.urls.some((u) => /[?&]per_page=100\b/.test(u))).toBe(false);
    expect(s.urls.some((u) => /[?&]include=/.test(u))).toBe(true);
    expect(semanticSpy).not.toHaveBeenCalled();
  });

  it("candidates put the in-stock snapshot first", async () => {
    await syncProductIndex({ tenantId: "t", storeKey: "cat", products: BIG, complete: true });
    const c = await categoryCandidates({ tenantId: "t", storeKey: "cat", query: "זוחלים reptiles", limit: 30 });
    expect(c.slice(0, 30).every((x) => Number(x.productId) % 2 === 0 && Number(x.productId) < 2000)).toBe(true);
  });
});

describe("the switch", () => {
  const SMALL = [P(1, "Infinity", { categories: [{ name: "Rings" }] }), P(4, "Basic Tee", { categories: [{ name: "Shirts" }] })];

  it("★ off (default): the old path runs unchanged: keyword first, the semantic fallback on an empty search, the index never read", async () => {
    const s = wooStore(SMALL);
    await syncProductIndex({ tenantId: "t", storeKey: s.storeUrl, products: SMALL, complete: true });
    (db.list as any).mockClear();
    semanticSpy.mockResolvedValueOnce([{ product: SMALL[0], score: 0.9 }]);
    const out = await s.run({ query: "אינפיניטי" });
    expect(semanticSpy).toHaveBeenCalledTimes(1);
    expect(out.map((p: any) => [p.id, p.matched_in])).toEqual([[1, "related"]]);
    expect(db.list).not.toHaveBeenCalled();
  });

  it("on: a meaning hit is added beside the keyword results, the old fallback is not called", async () => {
    process.env.PRODUCT_INDEX_SEARCH = "on";
    const s = wooStore(SMALL);
    await syncProductIndex({ tenantId: "t", storeKey: s.storeUrl, products: SMALL, complete: true });
    const out = await s.run({ query: "אינפיניטי" });
    // Found by its name's sound in the index (2026-11-30), so it is a match, not "related".
    expect(out.map((p: any) => [p.id, p.matched_in])).toEqual([[1, undefined]]);
    expect(semanticSpy).not.toHaveBeenCalled();
  });

  it("on, but the store has no index yet: the old path this time, and the first build starts in the background", async () => {
    process.env.PRODUCT_INDEX_SEARCH = "on";
    const s = wooStore(SMALL);
    semanticSpy.mockResolvedValueOnce([]);
    await s.run({ query: "Basic Tee" });
    await vi.waitFor(() => expect(db.rows.size).toBe(SMALL.length));
  });
});

describe("★ the harness round on real catalogues (2026-11-30)", () => {
  it("a Hebrew transliteration sounds like the Latin name: NE'A \"אינפיניטי\" is Infinite", () => {
    expect(soundKey("אינפיניטי")).toBe("NPNT");
    expect(soundKey("infinite")).toBe("NPNT");
    expect(soundKey("infinity")).toBe("NPNT");
    expect(soundKey("soho")).toBeNull();
    expect(soundKey("אינפיניטי")).not.toBe(soundKey("noting"));
  });
  it("finds the Latin-named product by the Hebrew sound with no embedding at all", async () => {
    const products = [P(11, "Infinite Lip Balm", { categories: [{ name: "Lips" }] }), P(12, "Miss liner", { categories: [{ name: "Eyes" }] })];
    _setProductIndexDeps({ db, embed: async (_t, inputs) => inputs.map(() => [0, 0, 0]) });
    await syncProductIndex({ tenantId: "t", storeKey: "n", products, complete: true });
    const r = await hybridProductSearch({ tenantId: "t", storeKey: "n", query: "אינפיניטי", keywordIds: [] });
    expect(r?.[0]?.productId).toBe("11");
    expect(r?.some((x) => x.productId === "12")).toBe(false);
  });
  it("a category answer gives the things themselves before what is for them (Amazonas reptiles)", async () => {
    const products = [
      P(21, "ערסל גדול לזוחלים", { categories: [{ name: "זוחלים" }, { name: "ציוד לזוחלים" }] }),
      P(22, "מצע זוחלים 8L", { categories: [{ name: "זוחלים" }, { name: "מצעים" }, { name: "ציוד לזוחלים" }] }),
      P(23, "פיתון מתכדר + טרריום", { categories: [{ name: "זוחלים" }, { name: "נחשים" }] }),
      P(24, "איגואנה ירוקה", { categories: [{ name: "זוחלים" }, { name: "לטאות" }] }),
    ];
    await syncProductIndex({ tenantId: "t", storeKey: "a", products, complete: true });
    const r = await categoryCandidates({ tenantId: "t", storeKey: "a", query: "איזה זוחלים יש במלאי" });
    expect(r.slice(0, 2).map((x) => x.productId).sort()).toEqual(["23", "24"]);
    expect(r.slice(2).map((x) => x.productId).sort()).toEqual(["21", "22"]);
  });
  it("a meaning-only hit weaker than every keyword-confirmed one is dropped (Teva \"מולבנים\")", () => {
    const ranked = [{ productId: "almond", score: 0.6 }, { productId: "hazel", score: 0.45 }, { productId: "kebab", score: 0.5 }, { productId: "near", score: 0.58 }];
    // Half the band (0.06) below the best confirmed (0.6): "near" stays, "kebab" goes, the confirmed ones always stay.
    expect(keepMeaningNearKeyword(ranked, new Set(["almond", "hazel"]))).toEqual(["almond", "hazel", "near"]);
    expect(keepMeaningNearKeyword(ranked, new Set())).toEqual(["almond", "hazel", "kebab", "near"]);
    // And in a category a confirmed hit is in: a spice next to the nuts goes even with a near score.
    const cats: Record<string, string[]> = { almond: ["nuts"], hazel: ["nuts"], kebab: ["spices"], near: ["nuts"] };
    const close = [{ productId: "almond", score: 0.6 }, { productId: "kebab", score: 0.59 }, { productId: "near", score: 0.58 }];
    expect(keepMeaningNearKeyword(close, new Set(["almond"]), (id) => cats[id] ?? [])).toEqual(["almond", "near"]);
  });
});

describe("★ the dev end-to-end round on a bridal store (2026-12-01)", () => {
  it("vowels between doubled sounds keep them apart: \"ויויאן\" is VIVIENNE; the old keys do not move", () => {
    expect(soundKey("ויויאן")).toBe("BBN");
    expect(soundKey("vivienne")).toBe("BBN");
    expect(soundKey("גליאנו")).toBe(soundKey("galliano"));
    expect(soundKey("אינפיניטי")).toBe("NPNT");
    expect(soundKey("infinite")).toBe("NPNT");
  });
  it("a Hebrew word that sounds like the whole Latin name comes first, even inside a sentence", async () => {
    const products = [P(31, "AVY", { categories: [{ name: "שמלות כלה" }], short_description: "שמלת כלה" }), P(32, "VIVIENNE", { categories: [{ name: "שמלות כלה" }], short_description: "שמלת כלה" })];
    _setProductIndexDeps({ db, embed: async (_t, inputs) => inputs.map((t) => (/AVY/.test(t) ? [1, 0, 0] : [0.6, 0.8, 0])) });
    await syncProductIndex({ tenantId: "t", storeKey: "b", products, complete: true });
    _setProductIndexDeps({ db, embed: async () => [[1, 0, 0]] });
    const r = await hybridProductSearch({ tenantId: "t", storeKey: "b", query: "אפשר פרטים על שמלת ויויאן", keywordIds: [] });
    expect(r?.[0]?.productId).toBe("32");
  });
  it("a category ask whose every word one category holds lists that category alone, not its neighbours sharing a word", async () => {
    const products = [
      P(41, "Adele", { categories: [{ name: "שמלות ערב" }] }),
      P(42, "Aria", { categories: [{ name: "שמלות ערב" }] }),
      P(43, "LIEL", { categories: [{ name: "שמלות כלה" }] }),
      P(44, "AVY", { categories: [{ name: "שמלות כלה" }] }),
    ];
    await syncProductIndex({ tenantId: "t", storeKey: "c", products, complete: true });
    const r = await categoryCandidates({ tenantId: "t", storeKey: "c", query: "אילו שמלות ערב יש במלאי" });
    expect(r.map((x) => x.productId).sort()).toEqual(["41", "42"]);
    // One word every dress category holds: all of them, as before.
    const all = await categoryCandidates({ tenantId: "t", storeKey: "c", query: "שמלות" });
    expect(all.map((x) => x.productId).sort()).toEqual(["41", "42", "43", "44"]);
  });
});

describe("★ the ask in the store's own words (PRODUCT_QUERY_REWRITE, 2026-12-01)", () => {
  const BRIDAL = [
    P(51, "עליונית טול עם שרוולים", { categories: [{ name: "הינומות" }], short_description: "נשפכת עד הרצפה עם פתחים לידיים" }),
    P(52, "שכמייה", { categories: [{ name: "הינומות" }] }),
    P(53, "הינומה קלאסית קצרה", { categories: [{ name: "הינומות" }] }),
    P(54, "LIBI", { categories: [{ name: "שמלות כלה" }], short_description: "שמלת מיני עם כתפיות" }),
  ];
  it("the vocabulary is the store's categories and title words; a term with any word outside it is dropped; at most 3", async () => {
    const rewrite = vi.fn(async () => ["עליונית", "שכמייה", "בולרו", "הינומה קלאסית", "הינומות"]);
    _setProductIndexDeps({ db, embed: fakeEmbed, rewrite });
    await syncProductIndex({ tenantId: "t", storeKey: "r", products: BRIDAL, complete: true });
    const vocabulary = storeVocabulary(BRIDAL.map((p: any) => ({ title: p.name, categories: p.categories.map((c: any) => c.name) })));
    expect(vocabulary).toEqual(expect.arrayContaining(["הינומות", "שמלות כלה", "עליונית", "שכמייה", "libi"]));
    const r = await rewrittenMatches({ tenantId: "t", storeKey: "r", query: "כיסוי לכתפיים לחתונה" });
    expect(rewrite).toHaveBeenCalledWith("t", "כיסוי לכתפיים לחתונה", expect.arrayContaining(["הינומות", "עליונית"]));
    // "בולרו" is not a word of this store: never a term.
    expect(r.terms).toEqual(["עליונית", "שכמייה", "הינומה קלאסית"]);
    expect(r.hits.slice(0, 2)).toEqual([{ productId: "51", term: "עליונית" }, { productId: "52", term: "שכמייה" }]);
    expect(r.hits.some((h) => h.productId === "54")).toBe(false);
    // The same ask again: from the cache, no second call.
    await rewrittenMatches({ tenantId: "t", storeKey: "r", query: "כיסוי לכתפיים לחתונה" });
    expect(rewrite).toHaveBeenCalledTimes(1);
  });
  it("a slow rewrite never holds the search: late = this read without it; the next read of the ask has it, one call only", async () => {
    process.env.PRODUCT_QUERY_REWRITE_WAIT_MS = "30";
    let release!: (t: string[]) => void;
    const rewrite = vi.fn(() => new Promise<string[]>((r) => { release = r; }));
    _setProductIndexDeps({ db, embed: fakeEmbed, rewrite });
    await syncProductIndex({ tenantId: "t", storeKey: "slow", products: BRIDAL, complete: true });
    expect(await rewrittenMatches({ tenantId: "t", storeKey: "slow", query: "כיסוי לכתפיים" })).toEqual({ terms: [], hits: [] });
    release(["שכמייה"]);
    await new Promise((r) => setTimeout(r, 0));
    const again = await rewrittenMatches({ tenantId: "t", storeKey: "slow", query: "כיסוי לכתפיים" });
    expect(again.terms).toEqual(["שכמייה"]);
    expect(again.hits[0]).toEqual({ productId: "52", term: "שכמייה" });
    expect(rewrite).toHaveBeenCalledTimes(1);
    delete process.env.PRODUCT_QUERY_REWRITE_WAIT_MS;
  });
  it("a rewrite that fails or names nothing in the store: no terms, no products, never throws", async () => {
    _setProductIndexDeps({ db, embed: fakeEmbed, rewrite: async () => { throw new Error("timeout"); } });
    await syncProductIndex({ tenantId: "t", storeKey: "r2", products: BRIDAL, complete: true });
    expect(await rewrittenMatches({ tenantId: "t", storeKey: "r2", query: "נעלי כלה" })).toEqual({ terms: [], hits: [] });
    _setProductIndexDeps({ db, embed: fakeEmbed, rewrite: async () => ["נעליים"] });
    await syncProductIndex({ tenantId: "t", storeKey: "r3", products: BRIDAL, complete: true });
    expect(await rewrittenMatches({ tenantId: "t", storeKey: "r3", query: "נעלי כלה" })).toEqual({ terms: [], hits: [] });
  });
  it("through the adapter: only when the store's own search found 0 or 1, its products right after that hit, each with its term; off = never called", async () => {
    const rewrite = vi.fn(async () => ["עליונית", "שכמייה"]);
    _setProductIndexDeps({ db, embed: fakeEmbed, rewrite });
    process.env.PRODUCT_INDEX_SEARCH = "on";
    const s = wooStore(BRIDAL);
    await syncProductIndex({ tenantId: "t", storeKey: s.storeUrl, products: BRIDAL, complete: true });
    await s.run({ query: "כיסוי לכתפיים", per_page: 6 });
    expect(rewrite).not.toHaveBeenCalled();
    process.env.PRODUCT_QUERY_REWRITE = "on";
    const out = await s.run({ query: "כיסוי לכתפיים", per_page: 6 });
    // The store found LIBI only in its copy: that is no name hit, so the rewrite runs and its products come first.
    expect(out.slice(0, 3).map((p: any) => [p.id, p.matched_in ?? null, p.matched_term ?? null])).toEqual([[51, "rewrite", "עליונית"], [52, "rewrite", "שכמייה"], [54, "description", null]]);
    // Two keyword hits from the store's own search: no rewrite.
    rewrite.mockClear();
    await s.run({ query: "ה", per_page: 6 });
    expect(rewrite).toHaveBeenCalledTimes(0);
  });
});

describe("★ the index path never waits on a slow store past its budget (2026-12-01, prod replay, Tehila: every product prefetch late)", () => {
  const SCARVES = [
    // Copy the store's own Hebrew search cannot match: only meaning connects "מטפחת חגיגית" to them.
    P(61, "נוטינג", { categories: [{ name: "Scarves" }], short_description: "A festive silk headscarf" }),
    P(62, "סוהו", { categories: [{ name: "Scarves" }], short_description: "An evening scarf for a party" }),
  ];
  it("a shown-products read later than the budget: the products from the index, with no price or stock", async () => {
    process.env.PRODUCT_INDEX_SEARCH = "on";
    process.env.PRODUCT_INDEX_LIVE_BUDGET_MS = "50";
    const s = wooStore(SCARVES);
    const fast = (globalThis.fetch as any).getMockImplementation();
    // The store's search answers at once with nothing; reading products by id takes 2 s.
    (globalThis.fetch as any).mockImplementation(async (url: string) => (/[?&]include=/.test(url) ? new Promise((r) => setTimeout(() => r(fast(url)), 2000)) : fast(url)));
    await syncProductIndex({ tenantId: "t", storeKey: s.storeUrl, products: SCARVES, complete: true });
    const t0 = Date.now();
    const out = await s.run({ query: "מטפחת חגיגית לחתונה", per_page: 6 });
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(out.length).toBeGreaterThan(0);
    expect(out.every((p: any) => p.from_index === true && p.price === undefined && p.stock_status === undefined)).toBe(true);
    expect(out.map((p: any) => p.name)).toContain("נוטינג");
    delete process.env.PRODUCT_INDEX_LIVE_BUDGET_MS;
  });
  it("inside the budget: the store's live products, as before", async () => {
    process.env.PRODUCT_INDEX_SEARCH = "on";
    const s = wooStore(SCARVES);
    await syncProductIndex({ tenantId: "t", storeKey: s.storeUrl, products: SCARVES, complete: true });
    const out = await s.run({ query: "מטפחת חגיגית לחתונה", per_page: 6 });
    expect(out.length).toBeGreaterThan(0);
    expect(out.every((p: any) => !p.from_index && p.price === "100")).toBe(true);
  });
});


describe("★ a sound-alike spelling finds the index's own word (2026-12-01, Smoovee by voice: 'טמי 4' for 'תמי 4')", () => {
  it("the keyword match over the index folds ט/ת and the others", async () => {
    const STANDS = [P(81, "Alexa", { short_description: "מתאים ל: תמי 4" }), P(82, "Ariel", { short_description: "מתאים ל: מיקרוגל" })];
    _setProductIndexDeps({ db, embed: async (_t, inputs) => inputs.map(() => [0, 1]) });
    await syncProductIndex({ tenantId: "t", storeKey: "sound", products: STANDS, complete: true });
    _setProductIndexDeps({ db, embed: async () => [[1, 0]] });
    const r = await hybridProductSearch({ tenantId: "t", storeKey: "sound", query: "משטח לטמי", keywordIds: [] });
    expect((r ?? []).map((x) => x.productId)).toEqual(["81"]);
  });
});
