import { describe, expect, it } from "vitest";
import {
  V3_SCRIPTS,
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
  v3TenantCap,
  v3TurnConcurrency,
  type V3Redis,
} from "../v3-turn";

/**
 * An in-memory Redis for exactly the commands and scripts v3-turn uses. Each Lua body is matched by identity
 * and run as JS with the same semantics, so a test exercises the protocol, not a mock's guess at it.
 */
export function fakeRedis(clock: () => number = () => 0) {
  const str = new Map<string, { v: string; exp: number | null }>();
  const hashes = new Map<string, Map<string, string>>();
  const lists = new Map<string, string[]>();
  const zsets = new Map<string, Map<string, number>>();
  const alive = (k: string) => {
    const e = str.get(k);
    if (e && e.exp !== null && e.exp <= clock()) str.delete(k);
    return str.get(k);
  };
  const hash = (k: string) => {
    if (!hashes.has(k)) hashes.set(k, new Map());
    return hashes.get(k)!;
  };
  const zset = (k: string) => {
    if (!zsets.has(k)) zsets.set(k, new Map());
    return zsets.get(k)!;
  };
  const r: V3Redis & { dump: () => unknown } = {
    async set(key: string, value: string, _px: "PX", ttl: number, nx?: "NX") {
      if (nx === "NX" && alive(key)) return null;
      str.set(key, { v: value, exp: clock() + ttl });
      return "OK";
    },
    async get(key) {
      return alive(key)?.v ?? null;
    },
    async hset(key, ...fv) {
      const h = hash(key);
      for (let i = 0; i < fv.length; i += 2) h.set(fv[i], fv[i + 1]);
      return fv.length / 2;
    },
    async hgetall(key) {
      return Object.fromEntries(hashes.get(key) ?? new Map());
    },
    async expire() {
      return 1;
    },
    async pexpire() {
      return 1;
    },
    async rpush(key, ...values) {
      const l = lists.get(key) ?? [];
      l.push(...values);
      lists.set(key, l);
      return l.length;
    },
    async zrem(key, member) {
      return zset(key).delete(member) ? 1 : 0;
    },
    async eval(script, _n, ...args) {
      const [key, ...a] = args.map(String);
      switch (script) {
        case V3_SCRIPTS.renewIfOwner: {
          const e = alive(key);
          if (e?.v !== a[0]) return 0;
          e.exp = clock() + Number(a[1]);
          return 1;
        }
        case V3_SCRIPTS.deleteIfOwner:
          if (alive(key)?.v !== a[0]) return 0;
          str.delete(key);
          return 1;
        case V3_SCRIPTS.tenantSlot: {
          const z = zset(key);
          for (const [m, s] of [...z]) if (s <= Number(a[2])) z.delete(m);
          if (z.has(a[0]) || z.size < Number(a[1])) {
            z.set(a[0], Number(a[3]));
            return 1;
          }
          return 0;
        }
        case V3_SCRIPTS.tenantRenew: {
          const z = zset(key);
          if (!z.has(a[0])) return 0;
          z.set(a[0], Number(a[1]));
          return 1;
        }
        case V3_SCRIPTS.drain: {
          const l = lists.get(key) ?? [];
          lists.delete(key);
          return l;
        }
        case V3_SCRIPTS.restore: {
          const ids = a.slice(0, -1);
          const l = lists.get(key) ?? [];
          lists.set(key, [...ids, ...l]);
          return ids.length + l.length;
        }
        case V3_SCRIPTS.requestCancel: {
          const id = alive(key)?.v;
          if (!id) return "none";
          const h = hash(a[0] + id);
          if (h.has("sideEffect")) return "committed";
          h.set("cancel", "1");
          return "cancelled";
        }
        case V3_SCRIPTS.markSideEffect: {
          const h = hash(key);
          if (h.get("cancel") === "1") return 0;
          if (!h.has("sideEffect")) {
            h.set("sideEffect", a[0]);
            h.set("sideEffectAt", a[1]);
          }
          return 1;
        }
        default:
          throw new Error("fakeRedis: unknown script");
      }
    },
    dump: () => ({ str, hashes, lists, zsets }),
  };
  return r;
}

describe("v3Enabled: explicit ids only", () => {
  it("is off when unset, empty or '*', and on only for a listed id", () => {
    expect(v3Enabled("t1", {})).toBe(false);
    expect(v3Enabled("t1", { ENGINE_V3_TENANTS: "" })).toBe(false);
    expect(v3Enabled("t1", { ENGINE_V3_TENANTS: "*" })).toBe(false);
    expect(v3Enabled("t1", { ENGINE_V3_TENANTS: " t0 , t1 " })).toBe(true);
    expect(v3Enabled("t2", { ENGINE_V3_TENANTS: "t0,t1" })).toBe(false);
    expect(v3Enabled("", { ENGINE_V3_TENANTS: "t1" })).toBe(false);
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
      createdAt: 5,
    });
    expect(await readTurnRecord("missing", r)).toBeNull();
  });
});
