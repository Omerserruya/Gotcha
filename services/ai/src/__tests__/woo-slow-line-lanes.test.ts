/**
 * The slow-read line counts what a customer waited on (2026-11-27, prod after 138cd52a: ~110 "slow" warm reads an
 * hour, every one a whole-catalogue page at 3-6 s, the planned refresh, off any turn). A turn's read is slow over
 * 3 s; a warm or background read only over 8 s.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
const R = vi.hoisted(() => { const kv = new Map<string, string>(); return { kv, redis: { get: async (k: string) => kv.get(k) ?? null, set: async (k: string, v: string) => { kv.set(k, v); return "OK"; } } }; });
vi.mock("@chatcenter/shared", async (importOriginal) => ({ ...((await importOriginal()) as any), assertPublicUrl: vi.fn(async () => undefined), getRedis: () => R.redis }));
import { warmWooCatalog, loadWooCatalogue, slowReadMs, __resetWarmRest, asWooCaller, inBackgroundLane } from "../services/connectors/woocommerce.adapter";

let n = 0;
const STORE = () => `https://slowline${++n}.example.com`;
const creds = { consumerKey: "ck", consumerSecret: "cs" };

let offset = 0;
const realNow = Date.now.bind(Date);
/**
 * A store whose first whole-catalogue page (no language) takes `pageMs` on a moved clock; every other read is instant.
 * One slow page only: the clock is shared, so a read that overlaps it measures at most `pageMs`.
 */
function fakeStore(pageMs: number) {
  return vi.fn(async (url: string) => {
    const u = new URL(url);
    const body = (x: any) => ({ ok: true, status: 200, headers: new Headers({ "content-type": "application/json" }), json: async () => x, text: async () => JSON.stringify(x) }) as any;
    if (u.pathname.endsWith("/products") && !u.searchParams.get("category")) {
      if (u.searchParams.get("page") === "1" && !u.searchParams.has("lang")) offset += pageMs;
      return body(u.searchParams.get("page") === "1" ? [{ id: 1, name: "p", status: "publish" }] : []);
    }
    return body([]);
  });
}
const slowLines = (spy: ReturnType<typeof vi.spyOn>) => spy.mock.calls.map((c: any[]) => String(c[0])).filter((l: string) => l.startsWith("[woo-request] slow"));

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  __resetWarmRest(); vi.unstubAllGlobals(); R.kv.clear(); offset = 0;
  vi.spyOn(Date, "now").mockImplementation(() => realNow() + offset);
  warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => { vi.restoreAllMocks(); });

describe("★ the slow-read line by lane", () => {
  it("the thresholds: a turn over 3 s, warm and background over 8 s", () => {
    expect(slowReadMs("turn")).toBe(3_000);
    expect(slowReadMs("warm")).toBe(8_000);
    expect(slowReadMs("bg")).toBe(8_000);
  });
  it("★ a warm pass's catalogue page at 5 s is not called slow", async () => {
    vi.stubGlobal("fetch", fakeStore(5_000));
    await asWooCaller({ tenantId: "t1", caller: "warm" }, () => inBackgroundLane(() => warmWooCatalog(creds, { storeUrl: STORE() })));
    expect(slowLines(warn)).toEqual([]);
  });
  it("★ a warm pass's catalogue page at 9 s is", async () => {
    vi.stubGlobal("fetch", fakeStore(9_000));
    await asWooCaller({ tenantId: "t1", caller: "warm" }, () => inBackgroundLane(() => warmWooCatalog(creds, { storeUrl: STORE() })));
    const lines = slowLines(warn);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.every((l: string) => l.includes("lane=warm"))).toBe(true);
  });
  it("★ a turn's read at 5 s is called slow", async () => {
    vi.stubGlobal("fetch", fakeStore(5_000));
    await asWooCaller({ tenantId: "t1", caller: "turn" } as any, () => loadWooCatalogue(creds, { storeUrl: STORE() }, null));
    const lines = slowLines(warn);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.every((l: string) => l.includes("lane=turn"))).toBe(true);
  });
});

/**
 * The line timed the wait for a store slot as the store's time (2026-11-28, prod on d1ea42f2: warm catalogue pages
 * at 8-21 s; every language's pages queue on the one background slot per store, so the later ones summed the earlier).
 */
describe("★ the store's time apart from the wait for a slot", () => {
  /** Every whole-catalogue page takes `pageMs` on the store (a real timer, faked); every other read 10 ms. */
  function timedStore(pageMs: number) {
    return vi.fn(async (url: string) => {
      const u = new URL(url);
      const body = (x: any) => ({ ok: true, status: 200, headers: new Headers({ "content-type": "application/json" }), json: async () => x, text: async () => JSON.stringify(x) }) as any;
      const isPage = u.pathname.endsWith("/products") && !u.searchParams.get("category");
      await new Promise((r) => setTimeout(r, isPage ? pageMs : 10));
      return body(isPage && u.searchParams.get("page") === "1" ? [{ id: 1, name: "p", status: "publish" }] : []);
    });
  }
  async function run<T>(p: Promise<T>): Promise<T> {
    let done = false;
    const out = p.finally(() => { done = true; });
    while (!done) await vi.advanceTimersByTimeAsync(250);
    return out;
  }
  beforeEach(() => { vi.restoreAllMocks(); warn = vi.spyOn(console, "warn").mockImplementation(() => undefined); vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }); });
  afterEach(() => { vi.useRealTimers(); });
  it("★ a warm pass of 5 s pages, queued one behind another, is not called slow", async () => {
    vi.stubGlobal("fetch", timedStore(5_000));
    await run(asWooCaller({ tenantId: "t1", caller: "warm" }, () => inBackgroundLane(() => warmWooCatalog(creds, { storeUrl: STORE() }))));
    expect(slowLines(warn)).toEqual([]);
  });
  it("★ a slow warm line gives the store's own time and, apart, the wait for the slot", async () => {
    vi.stubGlobal("fetch", timedStore(9_000));
    await run(asWooCaller({ tenantId: "t1", caller: "warm" }, () => inBackgroundLane(() => warmWooCatalog(creds, { storeUrl: STORE() }))));
    const lines = slowLines(warn);
    expect(lines.length).toBeGreaterThan(1);
    expect(lines.every((l: string) => / 9\d{3}ms .* wait=\d+ms/.test(l))).toBe(true);
    expect(lines.some((l: string) => /wait=([89]|\d{2})\d{3}ms/.test(l))).toBe(true);
  });
  it("★ a turn's read counts its wait: 2 s in the queue and 2 s on the store is slow", async () => {
    vi.stubEnv("WOO_STORE_CONCURRENCY", "1");
    vi.stubGlobal("fetch", timedStore(2_000));
    await run(asWooCaller({ tenantId: "t1", caller: "turn" } as any, () => loadWooCatalogue(creds, { storeUrl: STORE() }, null)));
    const lines = slowLines(warn);
    expect(lines.length).toBe(1);
    expect(lines[0]).toMatch(/ 2\d{3}ms .*wait=2\d{3}ms .*lane=turn/);
    vi.unstubAllEnvs();
  });
});

describe("★ the warm timer does not double a pass", () => {
  it("★ a tick while the previous pass runs is skipped", async () => {
    const { warmTick } = await import("../services/woo-cache-warmer.service");
    let release!: () => void;
    const once = vi.fn(() => new Promise<Array<{ tenantId: string; ok: boolean; ms: number }>>((r) => { release = () => r([]); }));
    const first = warmTick(once);
    expect(await warmTick(once)).toBe("skipped");
    expect(once).toHaveBeenCalledTimes(1);
    release();
    expect(await first).toBe("ran");
    expect(await warmTick(async () => [])).toBe("ran");
  });
});

describe("★ a slow list_products call is logged whole (2026-11-28, prod, Amazonas: cut at 3 s, no slow line)", () => {
  it("the line: its time, its reads, the store's own time and our queue's apart, no customer words", async () => {
    const { wooCallLine } = await import("../services/connectors/woocommerce.adapter");
    const l = wooCallLine(3400, { local: 0, live: 2, capped: 0, kinds: {}, timeouts: 0, slotWaitMs: 900, storeMs: [1200, 1300] }, { query: "זוחלים", in_stock: true, per_page: 20 }, "t1");
    expect(l).toBe("[woo-request] slow call list_products 3400ms per_page=20 query in_stock live=2 local=0 capped=0 timeouts=0 store=2500ms store_max=1300ms wait=900ms tenant=t1");
    expect(l).not.toContain("זוחלים");
  });
  it("★ two reads under the mark each, over it together: the call is logged", async () => {
    vi.restoreAllMocks(); warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      vi.stubGlobal("fetch", vi.fn(async (url: string) => {
        await new Promise((r) => setTimeout(r, 2000));
        const body = (x: any) => ({ ok: true, status: 200, headers: new Headers({ "content-type": "application/json" }), json: async () => x, text: async () => JSON.stringify(x) }) as any;
        return body(new URL(url).pathname.endsWith("/categories") ? [] : [{ id: 1, name: "p" }]);
      }));
      const Woo = (await import("../services/connectors/woocommerce.adapter")).default as any;
      let done = false;
      const p = Woo.execute({ toolName: "list_products", args: { query: "חרדון", per_page: 20 }, credentials: creds, config: { storeUrl: STORE() }, ctx: { tenantId: "t1" } }).catch(() => null).finally(() => { done = true; });
      while (!done) await vi.advanceTimersByTimeAsync(250);
      await p;
      expect(warn.mock.calls.map((c: any[]) => String(c[0])).some((l: string) => l.startsWith("[woo-request] slow call list_products"))).toBe(true);
    } finally { vi.useRealTimers(); }
  });
});
