import { V3_SCRIPTS, type V3Redis } from "../v3-turn";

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
    async zadd(key, score, member) {
      zset(key).set(member, Number(score));
      return 1;
    },
    async zcount(key, min, max) {
      const lo = String(min);
      const exclusive = lo.startsWith("(");
      const a = Number(exclusive ? lo.slice(1) : lo);
      const b = String(max) === "+inf" ? Infinity : Number(max);
      return [...zset(key).values()].filter((s) => (exclusive ? s > a : s >= a) && s <= b).length;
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
