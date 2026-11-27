/**
 * The warm pass no longer hammers a store (2026-11-27, prod: 633 slow category reads in 2 h, p50 14 s, p95 117 s):
 * category members read one at a time, only when past six hours, and a slow read rests the store.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
const R = vi.hoisted(() => { const kv = new Map<string, string>(); return { kv, redis: { get: async (k: string) => kv.get(k) ?? null, set: async (k: string, v: string) => { kv.set(k, v); return "OK"; } } }; });
vi.mock("@chatcenter/shared", async (importOriginal) => ({ ...((await importOriginal()) as any), assertPublicUrl: vi.fn(async () => undefined), getRedis: () => R.redis }));
import { warmWooCatalog, primeCategoryIds, categoryIdsStale, storeResting, restStore, __resetWarmRest, WARM_SLOW_READ_MS, WARM_CATS_PER_PASS, __forgetCategoryIdsInMemory } from "../services/connectors/woocommerce.adapter";

let n = 0;
const STORE = () => `https://warm${++n}.example.com`;
const creds = { consumerKey: "ck", consumerSecret: "cs" };

function fakeStore(cats: number, slowAt: number | null = null) {
  let inFlight = 0, maxInFlight = 0;
  const catReads: string[] = [];
  const f = vi.fn(async (url: string) => {
    const u = new URL(url);
    const body = (x: any) => ({ ok: true, status: 200, headers: new Headers({ "content-type": "application/json" }), json: async () => x, text: async () => JSON.stringify(x) }) as any;
    if (u.pathname.endsWith("/products/categories")) return body(Array.from({ length: cats }, (_, i) => ({ id: i + 1, name: `c${i + 1}`, count: 3 })));
    if (u.pathname.endsWith("/products") && u.searchParams.get("category")) {
      inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
      catReads.push(u.searchParams.get("category")!);
      const slow = slowAt != null && catReads.length === slowAt;
      await new Promise((r) => setTimeout(r, slow ? WARM_SLOW_READ_MS + 50 : 1));
      inFlight--;
      return body([{ id: 1 }]);
    }
    return body([]);
  });
  return { f, catReads, max: () => maxInFlight };
}

beforeEach(() => { __resetWarmRest(); vi.unstubAllGlobals(); R.kv.clear(); });

describe("★ the warm pass is gentle with a store", () => {
  it("★ category members one at a time, never several at once", async () => {
    const s = fakeStore(8);
    vi.stubGlobal("fetch", s.f);
    const url = STORE();
    await warmWooCatalog(creds, { storeUrl: url });
    expect(s.catReads.length).toBeGreaterThanOrEqual(8);
    expect(s.max()).toBe(1);
  });
  it("★ a category read within six hours is not read again", async () => {
    const s = fakeStore(4);
    vi.stubGlobal("fetch", s.f);
    const url = STORE();
    const base = `${url}/wp-json/wc/v3`;
    for (const l of ["", "he"]) for (const c of ["1", "2", "3", "4"]) primeCategoryIds(base, l, c, ["1"], Date.now() - 5 * 60 * 60_000);
    await warmWooCatalog(creds, { storeUrl: url });
    expect(s.catReads).toEqual([]);
    expect(categoryIdsStale(base, "", "1", Date.now() + 2 * 60 * 60_000)).toBe(true);
  });
  it("★ a read slower than 5 s stops the pass's category reads and rests the store; the next pass skips them", async () => {
    const s = fakeStore(10, 2);
    vi.stubGlobal("fetch", s.f);
    const url = STORE();
    await warmWooCatalog(creds, { storeUrl: url });
    expect(s.catReads.length).toBe(2);
    expect(storeResting(`${url}/wp-json/wc/v3`)).toBe(true);
    s.catReads.length = 0;
    await warmWooCatalog(creds, { storeUrl: url });
    expect(s.catReads).toEqual([]);
  }, 20_000);
  it("the rest ends after its time", () => {
    const url = STORE();
    restStore(url, 0);
    expect(storeResting(url, 29 * 60_000)).toBe(true);
    expect(storeResting(url, 31 * 60_000)).toBe(false);
  });
});

describe("★ after a deploy (2026-11-27, prod after 30e59072: ~100 slow warm reads an hour)", () => {
  it("★ at most WARM_CATS_PER_PASS category reads a pass: a cold store is spread over passes", async () => {
    const s = fakeStore(30);
    vi.stubGlobal("fetch", s.f);
    const url = STORE();
    await warmWooCatalog(creds, { storeUrl: url });
    expect(s.catReads.length).toBe(WARM_CATS_PER_PASS);
    s.catReads.length = 0;
    await warmWooCatalog(creds, { storeUrl: url });
    expect(s.catReads.length).toBe(WARM_CATS_PER_PASS);
    expect(new Set(s.catReads).size).toBe(WARM_CATS_PER_PASS);
  });
  it("★ a restart starts warm: the lists come back from Redis, nothing is re-read", async () => {
    const s = fakeStore(4);
    vi.stubGlobal("fetch", s.f);
    const url = STORE();
    await warmWooCatalog(creds, { storeUrl: url });
    await new Promise((r) => setTimeout(r, 5));
    expect(s.catReads.length).toBe(WARM_CATS_PER_PASS);
    __forgetCategoryIdsInMemory();
    s.catReads.length = 0;
    await warmWooCatalog(creds, { storeUrl: url });
    expect(s.catReads).toEqual([]);
  });
});
