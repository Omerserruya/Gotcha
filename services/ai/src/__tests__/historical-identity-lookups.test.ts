/**
 * The identity stage's store lookups (2026-12-07, prod &soul): 22 lookups fired in ~80ms, the connector
 * limiter (burst 10, then about 1 a second) refused 12, and all 22 were reported as "not in Shopify".
 * Lookups are now paced, a rate refusal is retried honouring retry_after_ms, the adapter's { ok, contacts }
 * shape is read correctly, and a lookup that still fails is "not checked", never "no match".
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const { prisma, sot, recordEvent } = vi.hoisted(() => ({
  prisma: {
    historicalCustomer: { findMany: vi.fn(), update: vi.fn(), findUnique: vi.fn() },
    historicalImport: { findUnique: vi.fn(), update: vi.fn() },
    contact: { findFirst: vi.fn(), updateMany: vi.fn() },
    message: { findMany: vi.fn() },
  },
  sot: { current: null as any },
  recordEvent: vi.fn(),
}));

vi.mock("@chatcenter/shared", () => ({
  prisma,
  normalizePhone: (v: string) => (!v ? "" : v.startsWith("+") ? v : `+${v}`),
  withHistoricalRecords: <T,>(fn: () => Promise<T>) => fn(),
  resolveContactByChannelId: vi.fn().mockResolvedValue(null),
}));
vi.mock("../services/connectors/source-of-truth", () => ({ getSourceOfTruth: vi.fn(async () => sot.current) }));
vi.mock("../services/historical-intelligence/stage-utils", () => ({ recordEvent }));

import { runIdentityStage, identifyWithRetry, RATE_RETRY_BUDGET_MS } from "../services/historical-intelligence/identity.stage";
import { adapterBackgroundLane } from "../services/run-lane";

const customers = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ id: `hc${i}`, externalId: `97254000${String(i).padStart(4, "0")}`, normalizedPhone: null, contactId: null }));

/** The connector framework's limiter: burst 10, 1 a second, refusing with retry_after_ms. Virtual time. */
function limitedStore(inStore: (phone: string) => boolean) {
  const clock = { now: 0 };
  let tokens = 10;
  let last = 0;
  const calls: string[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const provider = {
    vendor: "shopify",
    supports: (c: string) => c === "identify_customer",
    identifyCustomer: vi.fn(async ({ phone }: { phone: string }) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await Promise.resolve();
      inFlight -= 1;
      tokens = Math.min(10, tokens + (clock.now - last) / 1000);
      last = clock.now;
      calls.push(phone);
      if (tokens < 1) return { ok: false, contacts: [], reason: `rate_limited:shopify:retry_after_ms=${Math.ceil((1 - tokens) * 1000)}` };
      tokens -= 1;
      return inStore(phone) ? { ok: true, contacts: [{ id: `gid-${phone}` }] } : { ok: true, contacts: [] };
    }),
  };
  const sleep = vi.fn(async (ms: number) => { clock.now += ms; });
  return { provider, sleep, calls, clock, maxInFlight: () => maxInFlight };
}

beforeEach(() => {
  vi.clearAllMocks();
  prisma.historicalCustomer.update.mockResolvedValue({});
  prisma.historicalImport.update.mockResolvedValue({});
  prisma.historicalImport.findUnique.mockResolvedValue({ sourceMetadata: { glassix: { v: 1 } } });
  prisma.contact.findFirst.mockResolvedValue(null);
});

const importUpdate = () => prisma.historicalImport.update.mock.calls[0][0].data;
const event = () => recordEvent.mock.calls[0];

describe("★ every customer gets an answer from the store, despite its rate limit (prod &soul 2026-12-07)", () => {
  it("22 customers against burst 10: all checked, every one in the store matched", async () => {
    const s = limitedStore((p) => Number(p.slice(-2)) % 2 === 0);
    sot.current = s.provider;
    prisma.historicalCustomer.findMany.mockResolvedValue(customers(22));
    await runIdentityStage({ tenantId: "t1", importId: "imp1", sleep: s.sleep, lookupGapMs: 0 });

    const d = importUpdate();
    expect(d.matchedSourceOfTruth).toBe(11);
    expect(d.sourceMetadata).toEqual({
      glassix: { v: 1 },
      sourceOfTruthLookup: { vendor: "shopify", attempted: true, checked: 22, matched: 11, notChecked: 0, notCheckedReasons: {} },
    });
    expect(event()[2]).toBe("SUCCESS");
    // Some were refused at first and retried after the wait they were given.
    expect(s.calls.length).toBeGreaterThan(22);
    const matched = prisma.historicalCustomer.update.mock.calls.map((c: any) => c[0].data).filter((x: any) => x.sourceOfTruthCustomerId);
    expect(matched).toHaveLength(11);
    expect(matched[0]).toMatchObject({ sourceOfTruthVendor: "shopify", sourceOfTruthCustomerId: expect.stringMatching(/^gid-\+/), sourceOfTruthMatchedAt: expect.any(Date) });
  });

  it("the lookups go one at a time, spaced by the gap", async () => {
    const s = limitedStore(() => false);
    sot.current = s.provider;
    prisma.historicalCustomer.findMany.mockResolvedValue(customers(5));
    await runIdentityStage({ tenantId: "t1", importId: "imp1", sleep: s.sleep, lookupGapMs: 1200 });
    expect(s.maxInFlight()).toBe(1);
    const gaps = s.sleep.mock.calls.map((c: any) => c[0]);
    expect(gaps).toHaveLength(4);
    for (const g of gaps) expect(g).toBeGreaterThan(1100);
  });
});

describe("a lookup that still fails is not checked, never 'no match'", () => {
  function store(answer: (n: number) => any) {
    let n = 0;
    return { vendor: "shopify", supports: () => true, identifyCustomer: vi.fn(async () => answer(++n)) };
  }

  it("refused for rate until the rate budget is spent: not checked, counted by reason, the stage is PARTIAL", async () => {
    sot.current = store(() => ({ ok: false, contacts: [], reason: "rate_limited:shopify:retry_after_ms=240" }));
    prisma.historicalCustomer.findMany.mockResolvedValue(customers(3));
    const sleep = vi.fn(async () => undefined);
    await runIdentityStage({ tenantId: "t1", importId: "imp1", sleep, lookupGapMs: 0 });
    // 2026-12-15: a rate refusal is never the end of a lookup until 30 minutes of waiting are spent (not 4 tries).
    const waited = sleep.mock.calls.reduce((n: number, c: any) => n + c[0], 0);
    expect(waited).toBeGreaterThan(3 * (RATE_RETRY_BUDGET_MS - 15_000));
    expect(waited).toBeLessThanOrEqual(3 * RATE_RETRY_BUDGET_MS);
    expect(sot.current.identifyCustomer.mock.calls.length).toBeGreaterThan(3 * 100);
    const d = importUpdate();
    expect(d.matchedSourceOfTruth).toBe(0);
    expect(d.sourceMetadata.sourceOfTruthLookup).toMatchObject({ checked: 0, matched: 0, notChecked: 3, notCheckedReasons: { rate_limited: 3 } });
    expect(event()[2]).toBe("PARTIAL");
    expect(event()[4]).toMatchObject({ sourceOfTruthChecked: 0, sourceOfTruthNotChecked: 3, lookupFailures: 3 });
  });

  it("found nothing is an answer: checked, not matched", async () => {
    sot.current = store(() => ({ ok: true, contacts: [] }));
    prisma.historicalCustomer.findMany.mockResolvedValue(customers(2));
    await runIdentityStage({ tenantId: "t1", importId: "imp1", sleep: vi.fn(), lookupGapMs: 0 });
    expect(importUpdate().sourceMetadata.sourceOfTruthLookup).toMatchObject({ checked: 2, matched: 0, notChecked: 0 });
    expect(event()[2]).toBe("SUCCESS");
  });

  it("a paused quota, a disconnected store or an error is not retried", async () => {
    for (const reason of ["quota_exhausted:shopify:retry_after_ms=3600000", "not_connected:shopify"]) {
      const sleep = vi.fn();
      const out = await identifyWithRetry(async () => ({ ok: false, contacts: [], reason }), sleep);
      expect(out).toEqual({ checked: false, reason: reason.split(":")[0] });
      expect(sleep).not.toHaveBeenCalled();
    }
    const thrown = await identifyWithRetry(async () => { throw new Error("lookup timed out"); }, vi.fn());
    expect(thrown).toEqual({ checked: false, reason: "timeout" });
  });

  it("the wait honours retry_after_ms, with a growing floor and a cap", async () => {
    const sleep = vi.fn(async () => undefined);
    let n = 0;
    const out = await identifyWithRetry(async () => (++n < 4 ? { ok: false, reason: n === 1 ? "rate_limited:shopify:retry_after_ms=240" : n === 2 ? "rate_limited:shopify:retry_after_ms=3000" : "shopify_429: Throttled" } : { ok: true, contacts: [{ id: 7 }] }), sleep);
    expect(out).toEqual({ checked: true, id: "7" });
    expect(sleep.mock.calls.map((c: any) => c[0])).toEqual([500, 3050, 2050]);
  });

  it("no phone number never reaches the counters", async () => {
    const s = limitedStore(() => true);
    sot.current = s.provider;
    prisma.historicalCustomer.findMany.mockResolvedValue([{ id: "x", externalId: "", normalizedPhone: null, contactId: null }]);
    await runIdentityStage({ tenantId: "t1", importId: "imp1", sleep: s.sleep, lookupGapMs: 0 });
    expect(importUpdate().sourceMetadata.sourceOfTruthLookup).toMatchObject({ checked: 0, notChecked: 0 });
  });
});

describe("2026-12-15: throttled, never skipped, and in the background lane", () => {
  it("six rate refusals in a row still end in an answer (it used to give up after four)", async () => {
    let n = 0;
    const out = await identifyWithRetry(async () => (++n <= 6 ? { ok: false, reason: "rate_limited:shopify:retry_after_ms=1000" } : { ok: true, contacts: [] }), vi.fn(async () => undefined));
    expect(out).toEqual({ checked: true, id: null });
    expect(n).toBe(7);
  });
  it("the import's lookups run in the adapters' background lane", async () => {
    let lane: unknown = "unset";
    sot.current = { vendor: "shopify", supports: () => true, identifyCustomer: vi.fn(async () => { lane = adapterBackgroundLane.getStore(); return { ok: true, contacts: [] }; }) };
    prisma.historicalCustomer.findMany.mockResolvedValue(customers(1));
    await runIdentityStage({ tenantId: "t1", importId: "imp1", sleep: vi.fn(), lookupGapMs: 0 });
    expect(lane).toEqual({ reason: "historical_import" });
  });
});
