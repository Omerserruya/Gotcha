/**
 * A store's rate budget and its customer lookups (2026-12-15, Support's audit: one Shopify store answered 2,721
 * phone lookups for about 1,000 numbers in 7 days, and 77 lookups, 20 search_products and 18 update_customer calls
 * were refused by the adapters' own 10-burst, 1-a-second limiter).
 *
 * Shopify has its own bucket at Shopify's limit, calls WAIT for a token instead of being refused, a background
 * call (an import's lookup, the per-inbound identity link) leaves a share to live calls, and a lookup's answer is
 * kept for a while and forgotten on any write.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const P = vi.hoisted(() => ({
  auditLog: { create: vi.fn(async () => ({})) },
  tenantIntegration: {
    findFirst: vi.fn(async () => ({ id: "ti1", status: "CONNECTED", credentials: { accessToken: "x" }, config: { shopDomain: "s.myshopify.com" }, integration: { slug: "shopify" } })),
    update: vi.fn(async () => ({})),
    updateMany: vi.fn(async () => ({ count: 0 })),
  },
}));
vi.mock("@chatcenter/shared", () => ({
  prisma: P,
  encryptCredentials: (x: any) => x,
  decryptCredentials: (x: any) => x,
  isShopifyAuthorized: async () => true,
  shopifyCapabilityForTool: () => "customers",
}));

import {
  executeAdapterTool, registerAdapter, __lookupsInflight,
  acquireStoreToken, hasStoreLimit, lookupCacheKey, cachedLookup, rememberLookup, forgetLookups,
  __resetRateLimits, LIVE_WAIT_MS, BACKGROUND_WAIT_MS, LOOKUP_HIT_TTL_MS, LOOKUP_MISS_TTL_MS,
} from "../services/connectors/integration-framework";

/** Virtual time: sleeping advances the clock. */
function clock() {
  let t = 1_000_000;
  return { now: () => t, sleep: vi.fn(async (ms: number) => { t += ms; }), advance: (ms: number) => { t += ms; } };
}

beforeEach(() => __resetRateLimits());

describe("the store's bucket", () => {
  it("Shopify has one; other providers keep the default limiter", () => {
    expect(hasStoreLimit("shopify")).toBe(true);
    expect(hasStoreLimit("airtable")).toBe(false);
  });

  it("40 at once go straight through; the 41st waits for the leak (2 a second), it is not refused", async () => {
    const c = clock();
    for (let i = 0; i < 40; i++) expect((await acquireStoreToken("T", "shopify", c)).waitedMs).toBe(0);
    const r = await acquireStoreToken("T", "shopify", c);
    expect(r.allowed).toBe(true);
    expect(r.waitedMs).toBeGreaterThanOrEqual(500);
    expect(r.waitedMs).toBeLessThan(1000);
  });

  it("many live calls at once against an empty bucket: each is served as the bucket leaks, or refused past its wait", async () => {
    let t = 0;
    const now = () => t;
    // Real interleaving: every sleeper yields, and time moves only as fast as the slowest wait.
    const sleep = async (ms: number) => { await new Promise((r) => setImmediate(r)); t += ms / 30; };
    for (let i = 0; i < 40; i++) await acquireStoreToken("T", "shopify", { now, sleep });
    const results = await Promise.all(Array.from({ length: 60 }, () => acquireStoreToken("T", "shopify", { now, sleep })));
    const allowed = results.filter((r) => r.allowed);
    const refused = results.filter((r) => !r.allowed);
    // Never more than the bucket refilled in the time that passed.
    expect(allowed.length).toBeLessThanOrEqual(Math.floor(t / 500) + 1);
    expect(refused.length).toBeGreaterThan(0);
    for (const r of refused) { expect(r.retryAfterMs).toBeGreaterThan(0); expect(r.waitedMs).toBeLessThanOrEqual(LIVE_WAIT_MS); }
  });

  it("★ background calls leave the live share: they stop at the reserve, a live call still goes straight through", async () => {
    const c = clock();
    for (let i = 0; i < 20; i++) expect((await acquireStoreToken("T", "shopify", { ...c, background: true })).waitedMs).toBe(0);
    // The 21st background call must wait: 20 tokens are kept for live calls.
    const bg = await acquireStoreToken("T", "shopify", { ...c, background: true });
    expect(bg.allowed).toBe(true);
    expect(bg.waitedMs).toBeGreaterThan(0);
    const t0 = c.now();
    for (let i = 0; i < 19; i++) expect((await acquireStoreToken("T", "shopify", c)).allowed).toBe(true);
    expect(c.now()).toBe(t0);
    expect(BACKGROUND_WAIT_MS).toBeGreaterThan(LIVE_WAIT_MS);
  });

  it("each store has its own budget", async () => {
    const c = clock();
    for (let i = 0; i < 40; i++) await acquireStoreToken("A", "shopify", c);
    expect((await acquireStoreToken("B", "shopify", c)).waitedMs).toBe(0);
  });
});

describe("the lookup cache", () => {
  it("only customer lookups, keyed by store and value", () => {
    expect(lookupCacheKey("T", "shopify", "get_customer_by_phone", { phone: " +972501234567 " })).toBe("T:shopify:get_customer_by_phone:+972501234567");
    expect(lookupCacheKey("T", "shopify", "get_customer_by_email", { email: "A@B.co" })).toBe("T:shopify:get_customer_by_email:a@b.co");
    expect(lookupCacheKey("T", "shopify", "search_products", { query: "x" })).toBeNull();
    expect(lookupCacheKey("T", "hubspot", "get_customer_by_phone", { phone: "1" })).toBeNull();
    expect(lookupCacheKey("T", "shopify", "get_customer_by_phone", {})).toBeNull();
  });

  it("a hit and a miss are both kept, each for its own time", () => {
    const k1 = "T:shopify:get_customer_by_phone:1";
    const k2 = "T:shopify:get_customer_by_phone:2";
    rememberLookup(k1, { id: 7 }, 0);
    rememberLookup(k2, null, 0);
    expect(cachedLookup(k1, LOOKUP_MISS_TTL_MS + 1)).toEqual({ value: { id: 7 } });
    expect(cachedLookup(k2, LOOKUP_MISS_TTL_MS - 1)).toEqual({ value: null });
    expect(cachedLookup(k2, LOOKUP_MISS_TTL_MS + 1)).toBeNull();
    expect(cachedLookup(k1, LOOKUP_HIT_TTL_MS + 1)).toBeNull();
  });

  it("a write to the store forgets that store's lookups, and only that store's", () => {
    rememberLookup("T:shopify:get_customer_by_phone:1", { id: 1 });
    rememberLookup("U:shopify:get_customer_by_phone:1", { id: 2 });
    forgetLookups("T", "shopify");
    expect(cachedLookup("T:shopify:get_customer_by_phone:1")).toBeNull();
    expect(cachedLookup("U:shopify:get_customer_by_phone:1")).toEqual({ value: { id: 2 } });
  });
});

describe("★ through executeAdapterTool", () => {
  const execute = vi.fn(async ({ toolName, args }: any) => (toolName === "get_customer_by_phone" ? (args.phone === "+1" ? { id: "gid-1" } : null) : { ok: true }));
  registerAdapter({
    slug: "shopify",
    tools: () => [
      { name: "shopify.get_customer_by_phone", description: "", parameters: {}, category: "READ", riskLevel: "LOW" } as any,
      { name: "shopify.update_customer", description: "", parameters: {}, category: "WRITE", riskLevel: "MEDIUM" } as any,
    ],
    execute,
  } as any);
  const lookup = (phone: string) => executeAdapterTool({ tenantId: "T", toolFunctionName: "shopify.get_customer_by_phone", args: { phone } });
  const audits = () => P.auditLog.create.mock.calls.filter((c: any) => String(c[0]?.data?.action ?? "").startsWith("adapter.")).length;

  beforeEach(() => { execute.mockClear(); P.auditLog.create.mockClear(); });

  it("the same customer looked up again is answered from memory: one provider call, one audit row", async () => {
    expect(await lookup("+1")).toEqual({ ok: true, result: { id: "gid-1" } });
    expect(await lookup("+1")).toEqual({ ok: true, result: { id: "gid-1" } });
    expect(await lookup("+2")).toEqual({ ok: true, result: null });
    expect(await lookup("+2")).toEqual({ ok: true, result: null });
    expect(execute).toHaveBeenCalledTimes(2);
    expect(audits()).toBe(2);
  });

  it("a write to the store makes the next lookup read the store again", async () => {
    await lookup("+1");
    await executeAdapterTool({ tenantId: "T", toolFunctionName: "shopify.update_customer", args: { customer_id: "1" } });
    await lookup("+1");
    expect(execute.mock.calls.map((c: any) => c[0].toolName)).toEqual(["get_customer_by_phone", "update_customer", "get_customer_by_phone"]);
  });

  it("★ the same lookup in flight together shares one provider call (store + value); a different value does not", async () => {
    const out = await Promise.all([lookup("+77"), lookup("+77"), lookup("+77"), lookup("+78")]);
    expect(out.every((r) => r.ok)).toBe(true);
    expect(execute.mock.calls.map((c: any) => c[0].args.phone).sort()).toEqual(["+77", "+78"]);
    expect(audits()).toBe(2);
    expect(__lookupsInflight()).toBe(0);
  });

  it("★ the shared call failed: the ones that waited make their own call, and nothing is left in flight", async () => {
    let n = 0;
    execute.mockImplementation((async ({ args }: any) => { n++; if (n === 1) throw new Error("shopify_500: boom"); return { id: args.phone }; }) as any);
    try {
      const out = await Promise.all([lookup("+66"), lookup("+66")]);
      expect(out[0]).toMatchObject({ ok: false });
      expect(out[1]).toEqual({ ok: true, result: { id: "+66" } });
      expect(execute).toHaveBeenCalledTimes(2);
      expect(__lookupsInflight()).toBe(0);
    } finally {
      execute.mockReset();
      execute.mockImplementation((async ({ toolName, args }: any) => (toolName === "get_customer_by_phone" ? (args.phone === "+1" ? { id: "gid-1" } : null) : { ok: true })) as any);
    }
  });

  it("★ 50 lookups at once (40 is the bucket) are never refused: the last 10 wait for the store's leak", async () => {
    vi.useFakeTimers();
    try {
      const all = Promise.all(Array.from({ length: 50 }, (_, i) => lookup(`+9${i}`)));
      await vi.advanceTimersByTimeAsync(LIVE_WAIT_MS);
      const out = await all;
      expect(out.filter((r) => !r.ok)).toHaveLength(0);
      expect(execute).toHaveBeenCalledTimes(50);
    } finally {
      vi.useRealTimers();
    }
  });
});
