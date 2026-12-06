/**
 * The AI's cross-sell pick (2026-11-24, Omer: the add-ons "threw random products in the air"): only the store's own
 * candidates, at most three, an empty answer is none, a timeout is the caller's fallback, one call per product a day.
 */
import { describe, it, expect, vi } from "vitest";
import { aiRelatedPick, validPicks, pickPrompt, pickCacheKey, CROSS_SELL_PICK_TIMEOUT_MS, type PickInput } from "../services/cross-sell-pick.service";

const input = (): PickInput => ({
  tenantId: "T",
  anchor: { id: "1433", name: "סמובי אלכסה - משטח הזזה 35*28 ס\"מ", categories: ["משטחי הזזה"], short: "<p>משטח הזזה למכונות קפה</p>" },
  candidates: [
    { id: "3614", name: "גלגלים", categories: ["אביזרים"] },
    { id: "3630", name: "מעצור", categories: ["אביזרים"] },
    { id: "36399", name: "גיפט קארד", categories: ["כללי"] },
  ],
  lang: "he",
});
function memRedis() {
  const kv = new Map<string, string>();
  return { kv, get: async (k: string) => kv.get(k) ?? null, set: async (k: string, v: string) => { kv.set(k, v); return "OK"; } };
}

describe("★ the pick", () => {
  it("only candidate ids, in the model's order, each once, at most three; anything else dropped", () => {
    const c = input().candidates;
    expect(validPicks(JSON.stringify({ items: [{ id: "3630", reason: "x" }, { id: "9999" }, { id: "3614" }, { id: "3630" }] }), c)).toEqual(["3630", "3614"]);
    expect(validPicks("{\"items\":[]}", c)).toEqual([]);
    expect(validPicks("not json", c)).toEqual([]);
  });
  it("★ the model's pick, validated, and cached: the second add of the same product makes no call", async () => {
    const redis = memRedis();
    const generate = vi.fn(async () => ({ content: JSON.stringify({ items: [{ id: "3614", reason: "גלגלים למשטח" }, { id: "1111", reason: "invented" }] }) }));
    expect(await aiRelatedPick(input(), { generate: generate as any, redis })).toEqual({ ids: ["3614"], source: "ai" });
    expect(await aiRelatedPick(input(), { generate: generate as any, redis })).toEqual({ ids: ["3614"], source: "cache" });
    expect(generate).toHaveBeenCalledTimes(1);
    expect(JSON.parse(redis.kv.get(pickCacheKey("T", "1433", "he"))!)).toEqual(["3614"]);
    // Logged as its own kind of AI call, on a small model, with a hard timeout and JSON only.
    const call: any = (generate.mock.calls[0] as any)[0];
    expect(call.metadata.type).toBe("cross_sell_pick");
    expect(call.responseFormat).toEqual({ type: "json_object" });
    expect(call.signal).toBeInstanceOf(AbortSignal);
    expect(CROSS_SELL_PICK_TIMEOUT_MS).toBe(2000);
  });
  it("an empty answer is none, and is cached as none", async () => {
    const redis = memRedis();
    const generate = vi.fn(async () => ({ content: "{\"items\":[]}" }));
    expect(await aiRelatedPick(input(), { generate: generate as any, redis })).toEqual({ ids: [], source: "ai" });
    expect(await aiRelatedPick(input(), { generate: generate as any, redis })).toEqual({ ids: [], source: "cache" });
  });
  it("★ a call that times out or fails: null (the caller's fallback), never a throw, nothing cached", async () => {
    const redis = memRedis();
    const slow = vi.fn((o: any) => new Promise((_, rej) => o.signal.addEventListener("abort", () => rej(Object.assign(new Error("aborted"), { name: "AbortError" })))));
    const t0 = Date.now();
    expect(await aiRelatedPick(input(), { generate: slow as any, redis, timeoutMs: 30 })).toBeNull();
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(redis.kv.size).toBe(0);
    expect(await aiRelatedPick(input(), { generate: vi.fn(async () => { throw new Error("rate limited"); }) as any, redis })).toBeNull();
  });
  it("a cached pick keeps only this conversation's candidates", async () => {
    const redis = memRedis();
    redis.kv.set(pickCacheKey("T", "1433", "he"), JSON.stringify(["3614", "3630"]));
    const i = { ...input(), candidates: input().candidates.filter((c) => c.id !== "3614") };
    expect(await aiRelatedPick(i, { generate: vi.fn() as any, redis })).toEqual({ ids: ["3630"], source: "cache" });
  });
  it("no candidates: none, no call", async () => {
    const generate = vi.fn();
    expect(await aiRelatedPick({ ...input(), candidates: [] }, { generate: generate as any, redis: memRedis() })).toEqual({ ids: [], source: "ai" });
    expect(generate).not.toHaveBeenCalled();
  });
  it("the prompt: the added product and the candidates by id; used WITH it, never a substitute, none is none", () => {
    const [sys, user] = pickPrompt(input());
    expect(sys.content).toContain("never another product of the same kind".replace("never", "Never"));
    expect(sys.content).toContain("return an empty list");
    expect(user.content).toContain("ADDED: 1433 | סמובי אלכסה");
    expect(user.content).toContain("3614 | גלגלים | אביזרים");
    expect(user.content).not.toContain("<p>");
  });
});
