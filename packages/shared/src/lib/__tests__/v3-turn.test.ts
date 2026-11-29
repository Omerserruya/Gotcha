import { describe, expect, it } from "vitest";
import { fakeRedis } from "./fake-v3-redis";
import {
  V3TurnCancelled,
  acquireConversationLock,
  acquireTenantSlot,
  clearActiveTurn,
  createTurnRecord,
  drainPendingInbounds,
  looksUnfinished,
  markV3SideEffect,
  pushPendingInbound,
  readActiveTurn,
  readTurnRecord,
  releaseConversationLock,
  releaseTenantSlot,
  renewConversationLock,
  renewTenantSlot,
  requestCancel,
  restorePendingInbounds,
  setActiveTurn,
  v3CoalesceMs,
  v3Enabled,
  v3QueueEnabled,
  v3InflightKey,
  setV3Label,
  awaitV3Label,
  V3TurnHidden,
  v3InflightMaxMs,
  markInboundInflight,
  clearInboundInflight,
  countInboundInflight,
  v3TenantCap,
  v3TurnConcurrency,
  type V3Redis,
} from "../v3-turn";

describe("v3Enabled: every tenant, unless excluded (2026-11-29, Omer)", () => {
  it("★ a fresh tenant id in no list runs v3; ENGINE_V3_EXCLUDE keeps a tenant off, '*' everyone", () => {
    expect(v3Enabled("cm_fresh_tenant", {})).toBe(true);
    expect(v3Enabled("t1", { ENGINE_V3_EXCLUDE: "" })).toBe(true);
    expect(v3Enabled("t1", { ENGINE_V3_EXCLUDE: " t0 , t1 " })).toBe(false);
    expect(v3Enabled("t2", { ENGINE_V3_EXCLUDE: "t0,t1" })).toBe(true);
    expect(v3Enabled("t1", { ENGINE_V3_EXCLUDE: "*" })).toBe(false);
    expect(v3Enabled("", {})).toBe(false);
    // The old allow-list is not read: a tenant outside it still runs v3.
    expect(v3Enabled("t9", { ENGINE_V3_TENANTS: "t1" })).toBe(true);
  });
});

describe("v3QueueEnabled: the queue path, every v3 tenant unless excluded", () => {
  it("★ a fresh tenant goes to the queue; ENGINE_V3_QUEUE_EXCLUDE keeps it inline; never outside v3", () => {
    expect(v3QueueEnabled("cm_fresh_tenant", {})).toBe(true);
    expect(v3QueueEnabled("t1", { ENGINE_V3_QUEUE_EXCLUDE: "t1" })).toBe(false);
    expect(v3QueueEnabled("t1", { ENGINE_V3_QUEUE_EXCLUDE: "*" })).toBe(false);
    expect(v3QueueEnabled("t1", { ENGINE_V3_QUEUE_EXCLUDE: "t2" })).toBe(true);
    expect(v3QueueEnabled("t1", { ENGINE_V3_EXCLUDE: "t1" })).toBe(false);
    expect(v3QueueEnabled("t9", { ENGINE_V3_QUEUE_TENANTS: "t1" })).toBe(true);
  });
});

describe("knobs", () => {
  it("default to 20 turns, 5 per tenant, 1000 ms; a bad value falls back", () => {
    expect(v3TurnConcurrency({})).toBe(20);
    expect(v3TenantCap({})).toBe(5);
    expect(v3CoalesceMs({})).toBe(1000);
    expect(v3TurnConcurrency({ ENGINE_V3_CONCURRENCY: "40" })).toBe(40);
    expect(v3TurnConcurrency({ ENGINE_V3_CONCURRENCY: "0" })).toBe(20);
    expect(v3TenantCap({ ENGINE_V3_TENANT_CAP: "abc" })).toBe(5);
    expect(v3CoalesceMs({ ENGINE_V3_COALESCE_MS: "0" })).toBe(0);
    expect(v3CoalesceMs({ ENGINE_V3_COALESCE_MS: "9000" })).toBe(1000);
  });
});

describe("looksUnfinished", () => {
  it("a short line with no question or full stop waits; a question or a closed sentence does not", () => {
    expect(looksUnfinished("היי")).toBe(true);
    expect(looksUnfinished("I want to ask about")).toBe(true);
    expect(looksUnfinished("")).toBe(true);
    expect(looksUnfinished(null)).toBe(true);
    expect(looksUnfinished("מה שעות הפעילות?")).toBe(false);
    expect(looksUnfinished("Thanks.")).toBe(false);
    expect(looksUnfinished("I ordered a shirt last week and it still has not arrived at my house")).toBe(false);
  });
});

describe("conversation lock", () => {
  it("one owner at a time; only the owner renews or releases; it expires on its own", async () => {
    let now = 0;
    const r = fakeRedis(() => now);
    expect(await acquireConversationLock("c1", "a", r, 1000)).toBe(true);
    expect(await acquireConversationLock("c1", "b", r, 1000)).toBe(false);
    expect(await renewConversationLock("c1", "b", r, 1000)).toBe(false);
    expect(await releaseConversationLock("c1", "b", r)).toBe(false);
    expect(await renewConversationLock("c1", "a", r, 1000)).toBe(true);
    now = 999;
    expect(await acquireConversationLock("c1", "b", r, 1000)).toBe(false);
    now = 2000;
    expect(await acquireConversationLock("c1", "b", r, 1000)).toBe(true);
    expect(await releaseConversationLock("c1", "a", r)).toBe(false);
    expect(await releaseConversationLock("c1", "b", r)).toBe(true);
    expect(await acquireConversationLock("c1", "a", r, 1000)).toBe(true);
  });
});

describe("tenant slots", () => {
  it("caps active turns per tenant, frees on release and on expiry, never counts one turn twice", async () => {
    const r = fakeRedis();
    expect(await acquireTenantSlot("t", "a", 2, r, 0, 1000)).toBe(true);
    expect(await acquireTenantSlot("t", "a", 2, r, 0, 1000)).toBe(true);
    expect(await acquireTenantSlot("t", "b", 2, r, 0, 1000)).toBe(true);
    expect(await acquireTenantSlot("t", "c", 2, r, 0, 1000)).toBe(false);
    expect(await acquireTenantSlot("other", "c", 2, r, 0, 1000)).toBe(true);
    await releaseTenantSlot("t", "a", r);
    expect(await acquireTenantSlot("t", "c", 2, r, 10, 1000)).toBe(true);
    expect(await renewTenantSlot("t", "b", r, 900, 1000)).toBe(true);
    // c expires at 1010, b was renewed to 1900.
    expect(await acquireTenantSlot("t", "d", 2, r, 1500, 1000)).toBe(true);
    expect(await acquireTenantSlot("t", "e", 2, r, 1500, 1000)).toBe(false);
    expect(await renewTenantSlot("t", "zzz", r, 1500, 1000)).toBe(false);
  });
});

describe("pending inbounds", () => {
  it("drains all at once, oldest first; a cancelled turn's ids go back in front of newer ones", async () => {
    const r = fakeRedis();
    expect(await pushPendingInbound("c", "m1", r)).toBe(1);
    expect(await pushPendingInbound("c", "m2", r)).toBe(2);
    const taken = await drainPendingInbounds("c", r);
    expect(taken).toEqual(["m1", "m2"]);
    expect(await drainPendingInbounds("c", r)).toEqual([]);
    await pushPendingInbound("c", "m3", r);
    await restorePendingInbounds("c", taken, r);
    expect(await drainPendingInbounds("c", r)).toEqual(["m1", "m2", "m3"]);
    await restorePendingInbounds("c", [], r);
    expect(await drainPendingInbounds("c", r)).toEqual([]);
  });
});

describe("inbounds in flight", () => {
  it("count until cleared, and an entry past its TTL (a crashed job) stops counting", async () => {
    const r = fakeRedis();
    const key = v3InflightKey("t", "acc", "972500000000");
    expect(key).toBe("v3:inflight:t:acc:972500000000");
    await markInboundInflight(key, "wamid.1", r, 1000);
    await markInboundInflight(key, "wamid.2", r, 1000);
    expect(await countInboundInflight(key, r, 1500)).toBe(2);
    await clearInboundInflight(key, "wamid.1", r);
    expect(await countInboundInflight(key, r, 1500)).toBe(1);
    expect(await countInboundInflight(key, r, 1000 + 15_000)).toBe(0);
    expect(v3InflightMaxMs({})).toBe(6000);
    expect(v3InflightMaxMs({ ENGINE_V3_INFLIGHT_MAX_MS: "0" })).toBe(0);
  });
});

describe("the cancel protocol", () => {
  async function running(r: V3Redis) {
    await createTurnRecord({ turnId: "T", tenantId: "t", conversationId: "c", inboundIds: ["m1"] }, r, 5);
    await setActiveTurn("c", "T", r);
  }

  it("a newer inbound cancels a turn with no side effect, and the brain's next write is refused", async () => {
    const r = fakeRedis();
    await running(r);
    expect(await requestCancel("c", r)).toBe("cancelled");
    expect((await readTurnRecord("T", r))?.cancel).toBe(true);
    await expect(markV3SideEffect("T", "tool_write", r)).rejects.toBeInstanceOf(V3TurnCancelled);
    expect((await readTurnRecord("T", r))?.sideEffect).toBeNull();
  });

  it("once the turn wrote something it is committed: the cancel is refused and the flag stays", async () => {
    const r = fakeRedis();
    await running(r);
    await markV3SideEffect("T", "approval", r, 7);
    expect(await requestCancel("c", r)).toBe("committed");
    const rec = await readTurnRecord("T", r);
    expect(rec?.cancel).toBe(false);
    expect(rec?.sideEffect).toBe("approval");
    // A second write keeps the first kind.
    await markV3SideEffect("T", "tool_write", r);
    expect((await readTurnRecord("T", r))?.sideEffect).toBe("approval");
  });

  it("no running turn: nothing to cancel; the pointer clears only for its own turn", async () => {
    const r = fakeRedis();
    expect(await requestCancel("c", r)).toBe("none");
    await running(r);
    await clearActiveTurn("c", "other", r);
    expect(await readActiveTurn("c", r)).toBe("T");
    await clearActiveTurn("c", "T", r);
    expect(await readActiveTurn("c", r)).toBeNull();
    expect(await requestCancel("c", r)).toBe("none");
  });

  it("the record reads back what was written", async () => {
    const r = fakeRedis();
    await running(r);
    expect(await readTurnRecord("T", r)).toEqual({
      turnId: "T",
      tenantId: "t",
      conversationId: "c",
      inboundIds: ["m1"],
      stage: "started",
      sideEffect: null,
      cancel: false,
      hidden: false,
      createdAt: 5,
    });
    expect(await readTurnRecord("missing", r)).toBeNull();
  });
});

describe("a relevance label still being made", () => {
  async function turn(r: V3Redis) {
    await createTurnRecord({ turnId: "T", tenantId: "t", conversationId: "c", inboundIds: ["m1"] }, r);
  }
  const fastSleep = (r: V3Redis, then: () => Promise<void>) => {
    let n = 0;
    return async () => {
      if (++n === 3) await then();
    };
  };

  it("★ the first write waits while the label is pending, and is refused when it lands hidden", async () => {
    const r = fakeRedis();
    await turn(r);
    await setV3Label("c", "pending", r);
    const sleep = fastSleep(r, () => setV3Label("c", "hidden", r));
    await expect(markV3SideEffect("T", "tool_write", r, 0, { sleep, maxMs: 60_000 })).rejects.toBeInstanceOf(V3TurnHidden);
    const rec = await readTurnRecord("T", r);
    expect(rec?.hidden).toBe(true);
    expect(rec?.sideEffect).toBeNull();
    // A hidden refusal is a cancel to the brain: it writes nothing either way.
    await expect(markV3SideEffect("T", "tool_write", r, 0, { sleep })).rejects.toBeInstanceOf(V3TurnCancelled);
  });

  it("lands shown: the write goes ahead", async () => {
    const r = fakeRedis();
    await turn(r);
    await setV3Label("c", "pending", r);
    await markV3SideEffect("T", "send", r, 0, { sleep: fastSleep(r, () => setV3Label("c", "shown", r)), maxMs: 60_000 });
    expect((await readTurnRecord("T", r))?.sideEffect).toBe("send");
  });

  it("no label pending: no wait at all; a label that never lands stops the wait at its bound", async () => {
    const r = fakeRedis();
    await turn(r);
    let slept = 0;
    await markV3SideEffect("T", "send", r, 0, { sleep: async () => { slept++; } });
    expect(slept).toBe(0);
    let t = 0;
    await setV3Label("c", "pending", r);
    expect(await awaitV3Label("c", { r, maxMs: 1000, sleep: async (ms) => { t += ms; }, now: () => t })).toBe("pending");
    expect(t).toBeGreaterThanOrEqual(1000);
  });
});
