/**
 * The index path's time (2026-12-07, prod: woocommerce.list_products slower after the index; measured on dev: the
 * index read, the query embedding, the store search and the live read ran one after another, and every row with its
 * embedding was read again every 5 minutes). Rows stay until their fingerprint changes; the embedding starts early
 * and is never asked twice.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../services/ai.service", () => ({ generateEmbeddings: vi.fn(async () => []) }));

import { _setProductIndexDeps, prepareIndexSearch, hybridProductSearch, indexedCount, syncProductIndex, type IndexDb, type IndexRow } from "../services/product-index.service";

const row = (productId: string, title: string, embedding = [1, 0]): IndexRow =>
  ({ productId, title, categories: [], docText: title, docHash: `h${productId}`, embedding, priceSnapshot: null, stockSnapshot: null });

function db(withVersion = true) {
  const state = { rows: [row("1", "Blue dress"), row("2", "Red scarf", [0, 1])], version: "2|a" };
  const d: IndexDb & { state: typeof state } = {
    state,
    list: vi.fn(async () => state.rows.map((r) => ({ ...r }))),
    hashes: vi.fn(async () => state.rows.map((r) => ({ productId: r.productId, docHash: r.docHash, priceSnapshot: r.priceSnapshot, stockSnapshot: r.stockSnapshot }))),
    upsert: vi.fn(async (_t, _s, r) => { state.rows = [...state.rows.filter((x) => x.productId !== r.productId), r]; state.version = `${state.rows.length}|b`; }),
    updateSnapshots: vi.fn(async () => undefined),
    remove: vi.fn(async () => 0),
    ...(withVersion ? { version: vi.fn(async () => state.version) } : {}),
  };
  return d;
}

let now = 1_000_000;
beforeEach(() => { now = 1_000_000; vi.spyOn(Date, "now").mockImplementation(() => now); });
afterEach(() => { vi.restoreAllMocks(); _setProductIndexDeps(); });

describe("★ rows stay in process until they change", () => {
  it("past 5 minutes, an unchanged fingerprint keeps the rows: no second read of every embedding", async () => {
    const d = db();
    _setProductIndexDeps({ db: d, embed: async () => [[1, 0]] });
    expect(await indexedCount("t", "s")).toBe(2);
    now += 20 * 60_000;
    expect(await indexedCount("t", "s")).toBe(2);
    expect(d.list).toHaveBeenCalledTimes(1);
    expect(d.version).toHaveBeenCalledTimes(2);
  });

  it("inside the recheck window, not even the fingerprint is read", async () => {
    const d = db();
    _setProductIndexDeps({ db: d, embed: async () => [[1, 0]] });
    await indexedCount("t", "s");
    now += 10_000;
    await indexedCount("t", "s");
    expect(d.version).toHaveBeenCalledTimes(1);
  });

  it("a changed fingerprint (another process synced) reloads", async () => {
    const d = db();
    _setProductIndexDeps({ db: d, embed: async () => [[1, 0]] });
    await indexedCount("t", "s");
    d.state.rows.push(row("3", "Green hat"));
    d.state.version = "3|c";
    now += 31_000;
    expect(await indexedCount("t", "s")).toBe(3);
    expect(d.list).toHaveBeenCalledTimes(2);
  });

  it("a storage without a fingerprint keeps the old 5-minute expiry", async () => {
    const d = db(false);
    _setProductIndexDeps({ db: d, embed: async () => [[1, 0]] });
    await indexedCount("t", "s");
    now += 4 * 60_000;
    await indexedCount("t", "s");
    expect(d.list).toHaveBeenCalledTimes(1);
    now += 2 * 60_000;
    await indexedCount("t", "s");
    expect(d.list).toHaveBeenCalledTimes(2);
  });

  it("two reads at once share one load", async () => {
    const d = db();
    _setProductIndexDeps({ db: d, embed: async () => [[1, 0]] });
    await Promise.all([indexedCount("t", "s"), indexedCount("t", "s"), indexedCount("t", "s")]);
    expect(d.list).toHaveBeenCalledTimes(1);
  });

  it("a sync of a store in use reloads it off the turn; one never searched is not loaded", async () => {
    const d = db();
    _setProductIndexDeps({ db: d, embed: async (_t, inputs) => inputs.map(() => [0, 1]) });
    await syncProductIndex({ tenantId: "t", storeKey: "cold", products: [{ id: 9, name: "Hat", status: "publish" }], complete: false });
    expect(d.list).not.toHaveBeenCalled();
    await indexedCount("t", "s");
    await syncProductIndex({ tenantId: "t", storeKey: "s", products: [{ id: 9, name: "Hat", status: "publish" }], complete: false });
    await new Promise((r) => setTimeout(r, 0));
    expect(d.list).toHaveBeenCalledTimes(2);
    expect(await indexedCount("t", "s")).toBe(3);
    expect(d.list).toHaveBeenCalledTimes(2);
  });
});

describe("★ the query's embedding starts early and is asked once", () => {
  it("prepared while the store searches, the search awaits it instead of asking again", async () => {
    let release!: (v: number[][]) => void;
    const embed = vi.fn(() => new Promise<number[][]>((r) => { release = r; }));
    _setProductIndexDeps({ db: db(), embed });
    await indexedCount("t", "s");
    prepareIndexSearch("t", "s", "blue dress");
    expect(embed).toHaveBeenCalledTimes(1);
    const search = hybridProductSearch({ tenantId: "t", storeKey: "s", query: "blue dress", keywordIds: [] });
    release([[1, 0]]);
    const ranked = await search;
    expect(embed).toHaveBeenCalledTimes(1);
    expect(ranked?.[0]?.productId).toBe("1");
  });

  it("a failed early embedding never throws; the search keeps its keyword results", async () => {
    _setProductIndexDeps({ db: db(), embed: async () => { throw new Error("down"); } });
    await indexedCount("t", "s");
    expect(() => prepareIndexSearch("t", "s", "red scarf")).not.toThrow();
    const ranked = await hybridProductSearch({ tenantId: "t", storeKey: "s", query: "red scarf", keywordIds: [] });
    expect(ranked?.map((r) => r.productId)).toEqual(["2"]);
  });

  it("an empty query starts no embedding", async () => {
    const embed = vi.fn(async () => [[1, 0]]);
    _setProductIndexDeps({ db: db(), embed });
    prepareIndexSearch("t", "s", "  ");
    expect(embed).not.toHaveBeenCalled();
  });
});
