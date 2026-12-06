/**
 * A customer's store read is never queued behind reads nobody waits on (2026-11-24, Smoovee: list_products ran past
 * the engine's 3 s window in both engines; every 8 minutes the warm pass put its catalogue pages and up to 60
 * categories per language, three languages, in the same three-slot queue as the customer's search). Background reads
 * (the warm pass, a stale refresh, a category learnt) never take the last free slot and never pass a waiting
 * customer read; each search's slot wait and store time are in the [woo-perf] line, so prod says which it was.
 */
import { describe, it, expect, vi, afterEach } from "vitest";

vi.mock("@chatcenter/shared", async (importOriginal) => {
  const actual: any = await importOriginal();
  return { ...actual, assertPublicUrl: vi.fn(async () => undefined) };
});

import { withStoreSlot, inBackgroundLane, storeSlotState, wooPerfLine, recordWooPerf, flushWooPerf, runInSearchScope, type SearchScope } from "../services/connectors/woocommerce.adapter";
import { warmWooCachesOnce } from "../services/woo-cache-warmer.service";

afterEach(() => { vi.restoreAllMocks(); delete process.env.WOO_STORE_CONCURRENCY; });

let n = 0;
const store = () => `https://lanes${++n}.example.com/wp-json/wc/v3/products?search=x`;
/** A read that holds its slot until released. */
function held(url: string, order: string[], name: string) {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const done = withStoreSlot(url, async () => { order.push(`start:${name}`); await gate; return name; });
  return { done, release };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("★ store slots: a customer read before background reads", () => {
  // One background read per store at a time since 2026-11-27 (merchants' stores answered in 14 s at the median).
  it("three background reads take one slot at a time: the other slots stay for customer reads", async () => {
    const url = store();
    const order: string[] = [];
    const bg = [1, 2, 3].map((i) => inBackgroundLane(async () => held(url, order, `bg${i}`)));
    const bgHeld = await Promise.all(bg);
    await tick();
    expect(storeSlotState(url)).toMatchObject({ active: 1, bg: 1, waitingBg: 2 });
    const customer = held(url, order, "customer");
    await tick();
    expect(order).toContain("start:customer");
    expect(order).not.toContain("start:bg3");
    customer.release(); bgHeld.forEach((h) => h.release());
    await Promise.all([customer.done, ...bgHeld.map((h) => h.done)]);
    expect(order).toContain("start:bg3");
    expect(storeSlotState(url)).toMatchObject({ active: 0, bg: 0, waiting: 0, waitingBg: 0 });
  });
  it("every slot busy: a freed slot goes to the waiting customer read, not the background one queued before it", async () => {
    const url = store();
    const order: string[] = [];
    const busy = [1, 2, 3].map((i) => held(url, order, `c${i}`));
    await tick();
    const bg = await inBackgroundLane(async () => held(url, order, "bg"));
    const late = held(url, order, "customer");
    await tick();
    busy[0].release();
    await busy[0].done;
    await tick();
    expect(order.indexOf("start:customer")).toBeGreaterThan(-1);
    expect(order).not.toContain("start:bg");
    late.release(); busy.slice(1).forEach((h) => h.release());
    await tick();
    expect(order).toContain("start:bg");
    bg.release();
    await Promise.all([late.done, bg.done, ...busy.map((h) => h.done)]);
  });
  it("one slot (WOO_STORE_CONCURRENCY=1): background reads still run, one at a time", async () => {
    process.env.WOO_STORE_CONCURRENCY = "1";
    const url = store();
    const order: string[] = [];
    const a = await inBackgroundLane(async () => held(url, order, "bg"));
    await tick();
    expect(order).toEqual(["start:bg"]);
    a.release();
    expect(await a.done).toBe("bg");
  });
});

describe("★ the warm pass runs in the background lane", () => {
  it("its reads yield to a customer read", async () => {
    const url = store();
    const order: string[] = [];
    let holds: Array<{ release: () => void; done: Promise<string> }> = [];
    const pass = warmWooCachesOnce({
      tenants: async () => ["t1"],
      load: (async () => ({ credentials: {}, config: {} })) as any,
      warm: (async () => { holds = [1, 2, 3].map((i) => held(url, order, `warm${i}`)); await Promise.all(holds.map((h) => h.done)); return { ms: 1, ok: true }; }) as any,
    });
    await tick(); await tick();
    expect(storeSlotState(url)).toMatchObject({ bg: 1, waitingBg: 2 });
    const customer = held(url, order, "customer");
    await tick();
    expect(order).toContain("start:customer");
    customer.release(); holds.forEach((h) => h.release());
    await tick();
    holds.forEach((h) => h.release());
    await customer.done;
    expect(await pass).toEqual([{ tenantId: "t1", ms: 1, ok: true }]);
  });
});

describe("★ store or us: the [woo-perf] line", () => {
  it("a search that waited for a slot counts the wait, and the store's own time per request", async () => {
    const url = store();
    const order: string[] = [];
    const busy = [1, 2, 3].map((i) => held(url, order, `c${i}`));
    await tick();
    const scope: SearchScope = { local: 0, live: 0, capped: 0, kinds: {}, timeouts: 0 };
    const search = runInSearchScope(scope, () => withStoreSlot(url, async () => { await new Promise((r) => setTimeout(r, 15)); return "ok"; }));
    await new Promise((r) => setTimeout(r, 30));
    busy.forEach((h) => h.release());
    expect(await search).toBe("ok");
    expect(scope.slotWaitMs ?? 0).toBeGreaterThanOrEqual(25);
    expect(scope.storeMs).toHaveLength(1);
    expect(scope.storeMs![0]).toBeGreaterThanOrEqual(10);
    // A background read inside a search scope is not the customer's wait.
    const bgScope: SearchScope = { local: 0, live: 0, capped: 0, kinds: {}, timeouts: 0 };
    await runInSearchScope(bgScope, () => inBackgroundLane(() => withStoreSlot(url, async () => "bg")));
    expect(bgScope.slotWaitMs).toBeUndefined();
  });
  it("names the slot wait and the store's own time", () => {
    const now = Date.parse("2026-11-24T10:30:00Z");
    recordWooPerf("tw", 3100, { local: 0, live: 2, capped: 0, kinds: { search: 2 }, timeouts: 1, slotWaitMs: 2600, storeMs: [400, 450] }, now);
    const [line] = flushWooPerf(now + 60 * 60_000).filter((l) => l.includes("tenant=tw"));
    expect(line).toContain("wait_p95=2600");
    expect(line).toContain("store_p95=450");
    expect(wooPerfLine("x", { hour: "h", ms: [], timeouts: 0, local: 0, live: 0, capped: 0, kinds: {} })).toContain("wait_p95=0 store_p95=0");
  });
});
