/**
 * The index sync's store reads and the product webhooks' requests run in the background lane (2026-12-08, prod on
 * 0c85a804: only the variations did; the catalogue pages, the category list and the currency ran as a customer's
 * reads, while one store's 1401 products took 47 minutes beside its customers' reads).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("@chatcenter/shared", async (importOriginal) => ({ ...((await importOriginal()) as any), assertPublicUrl: vi.fn(async () => undefined) }));
vi.mock("../services/product-index.service", async (importOriginal) => ({ ...((await importOriginal()) as any), copyColumnsReady: async () => true }));

import { readWooCatalogueForIndex, wooStoreRequest, storeSlotState } from "../services/connectors/woocommerce.adapter";

let n = 0;
const body = (x: any) => ({ ok: true, status: 200, headers: new Headers({ "content-type": "application/json" }), json: async () => x, text: async () => JSON.stringify(x) }) as any;
/** A store that records, for each request, whether it held a background slot. */
function laneStore(seen: Array<{ path: string; bg: boolean }>) {
  return vi.fn(async (url: string) => {
    const u = new URL(url);
    seen.push({ path: u.pathname.replace(/^.*\/wc\/v3/, "") + (u.searchParams.get("category") ? "?category" : ""), bg: storeSlotState(url).bg > 0 });
    if (u.pathname.endsWith("/variations")) return body([{ id: 11, price: "10" }]);
    if (u.pathname.includes("/settings/")) return body({ value: "ILS" });
    if (u.pathname.endsWith("/products")) return body(u.searchParams.get("page") === "1" || u.searchParams.get("category") ? [{ id: 1, name: "p", status: "publish", type: "variable", variations: [11], categories: [{ id: 5 }] }] : []);
    return body([]);
  });
}

beforeEach(() => { vi.unstubAllGlobals(); });
afterEach(() => { vi.restoreAllMocks(); });

describe("★ the index sync reads in the background lane", () => {
  it("★ every request of a store's catalogue read: pages, the allowed categories, variations, currency", async () => {
    const seen: Array<{ path: string; bg: boolean }> = [];
    vi.stubGlobal("fetch", laneStore(seen));
    const out = await readWooCatalogueForIndex({ consumerKey: "ck", consumerSecret: "cs" }, { storeUrl: `https://idxlane${++n}.example.com`, productCategoryIds: ["5"] });
    expect(out?.products.length).toBe(1);
    expect(out?.currency).toBe("ILS");
    expect(seen.some((s) => s.path === "/products")).toBe(true);
    expect(seen.some((s) => s.path.endsWith("/variations"))).toBe(true);
    expect(seen.some((s) => s.path.includes("/settings/"))).toBe(true);
    expect(seen.filter((s) => !s.bg)).toEqual([]);
  });
  it("★ the product webhooks' requests too", async () => {
    const seen: Array<{ path: string; bg: boolean }> = [];
    vi.stubGlobal("fetch", laneStore(seen));
    await wooStoreRequest("Basic x", "GET", `https://idxlane${++n}.example.com/wp-json/wc/v3/products/1`);
    expect(seen).toEqual([{ path: "/products/1", bg: true }]);
  });
});
