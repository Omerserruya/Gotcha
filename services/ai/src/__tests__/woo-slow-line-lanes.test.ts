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
