/**
 * ★ The product card's button line (Omer 2026-12-14): the brand's voice, 20 characters at most, the title cut to 20
 * as the fallback, cached per product.
 */
import { describe, it, expect, vi } from "vitest";
vi.mock("../services/ai.service", () => ({ generateResponse: vi.fn() }));
import { cardButtonLines, acceptLine, fallbackLine, lineSystemPrompt, CARD_LINE_MAX } from "../services/card-button-line.service";

const fakeRedis = () => {
  const m = new Map<string, string>();
  return { m, get: vi.fn(async (k: string) => m.get(k) ?? null), set: vi.fn(async (k: string, v: string) => { m.set(k, v); return "OK"; }) };
};
const db = (voice: string | null) => ({ businessProfile: { findUnique: vi.fn(async () => ({ observedVoice: voice })) } });
const EMOJI_VOICE = "- Tone: warm\n- Emoji: in 40% of their replies.";
const P = [{ productId: "11", title: "מכנסי נטה נייבי" }, { productId: "12", title: "סווטשירט קלאוד צווארון גבוה אפור מלאנז'" }];
const len = (s: string) => Array.from(s).length;

describe("★ acceptLine", () => {
  it("20 characters is the hard limit: a longer line is refused, never cut", () => {
    expect(acceptLine("א".repeat(CARD_LINE_MAX), false)).toBe("א".repeat(20));
    expect(acceptLine("א".repeat(CARD_LINE_MAX + 1), false)).toBeNull();
  });
  it("an emoji counts, and is kept only when the voice uses them", () => {
    expect(acceptLine("מכנסי נטה נייבי 💙", true)).toBe("מכנסי נטה נייבי 💙");
    expect(acceptLine("מכנסי נטה נייבי 💙", false)).toBe("מכנסי נטה נייבי");
  });
  it("no facts and no dashes: a digit, a currency or a percent refuses it; a dash becomes a space", () => {
    expect(acceptLine("רק 99 ₪", false)).toBeNull();
    expect(acceptLine("50% הנחה", false)).toBeNull();
    expect(acceptLine("נטה – נייבי", false)).toBe("נטה נייבי");
    expect(acceptLine("", false)).toBeNull();
    expect(acceptLine(42 as any, false)).toBeNull();
  });
  it("the fallback is the title cut to 20, by code point", () => {
    expect(fallbackLine(P[1].title)).toBe(Array.from(P[1].title).slice(0, 20).join("").trim());
    expect(len(fallbackLine(P[1].title))).toBeLessThanOrEqual(20);
    expect(fallbackLine("  short  ")).toBe("short");
  });
});

describe("★ cardButtonLines", () => {
  it("one call for the products not cached; good lines are cached, a too long one falls back to the title", async () => {
    const redis = fakeRedis();
    const model = vi.fn(async () => JSON.stringify({ lines: { "11": "מכנסי נטה נייבי 💙", "12": "הסווטשירט הכי נעים שיש בחורף" } }));
    const out = await cardButtonLines("t1", P, { redis, db: db(EMOJI_VOICE), model });
    expect(model).toHaveBeenCalledTimes(1);
    expect(out.get("11")).toBe("מכנסי נטה נייבי 💙");
    expect(out.get("12")).toBe(fallbackLine(P[1].title));
    for (const v of out.values()) expect(len(v)).toBeLessThanOrEqual(20);
    expect(redis.m.size).toBe(1);
    const again = vi.fn(async () => JSON.stringify({ lines: {} }));
    const out2 = await cardButtonLines("t1", [P[0]], { redis, db: db(EMOJI_VOICE), model: again });
    expect(again).not.toHaveBeenCalled();
    expect(out2.get("11")).toBe("מכנסי נטה נייבי 💙");
  });
  it("a voice with no emoji: the prompt says no emoji and an emoji is taken off", async () => {
    const model = vi.fn(async (a: any) => { expect(a.system).toContain("No emoji."); return JSON.stringify({ lines: { "11": "נטה נייבי 💙" } }); });
    const out = await cardButtonLines("t1", [P[0]], { redis: fakeRedis(), db: db("- Tone: dry"), model });
    expect(out.get("11")).toBe("נטה נייבי");
    expect(lineSystemPrompt(null, true)).toContain("At most one emoji");
  });
  it("the model fails or answers junk: every card gets its title cut to 20, nothing is cached, never a throw", async () => {
    const redis = fakeRedis();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const out = await cardButtonLines("t1", P, { redis, db: db(null), model: async () => { throw new Error("card_line_timeout"); } });
    expect([...out.values()]).toEqual(P.map((p) => fallbackLine(p.title)));
    const out2 = await cardButtonLines("t1", P, { redis, db: db(null), model: async () => "not json" });
    expect(out2.get("11")).toBe("מכנסי נטה נייבי");
    expect(redis.m.size).toBe(0);
    warn.mockRestore();
  });
  it("a renamed product gets a new line (the cache key holds its title); no products, no call", async () => {
    const redis = fakeRedis();
    await cardButtonLines("t1", [P[0]], { redis, db: db(null), model: async () => JSON.stringify({ lines: { "11": "נטה נייבי" } }) });
    const model = vi.fn(async () => JSON.stringify({ lines: { "11": "נטה שחור" } }));
    expect((await cardButtonLines("t1", [{ productId: "11", title: "מכנסי נטה שחור" }], { redis, db: db(null), model })).get("11")).toBe("נטה שחור");
    expect(model).toHaveBeenCalledTimes(1);
    const none = vi.fn();
    expect((await cardButtonLines("t1", [], { redis, db: db(null), model: none as any })).size).toBe(0);
    expect(none).not.toHaveBeenCalled();
  });
});

describe("★ precomputeCardLines: the first card already has its line", () => {
  const indexDb = (rows: Array<{ productId: string; title: string }>, voice: string | null = null) => ({
    productIndex: { findMany: vi.fn(async () => rows) },
    businessProfile: { findUnique: vi.fn(async () => ({ observedVoice: voice })) },
  });
  const many = (n: number) => Array.from({ length: n }, (_, i) => ({ productId: String(100 + i), title: `מוצר ${i}` }));
  const echo = vi.fn(async (a: any) => JSON.stringify({ lines: Object.fromEntries(JSON.parse(a.user).products.map((p: any) => [p.id, `שורה ${p.id}`.replace(/\d/g, "")])) }));

  it("uncached products, 20 per call; cached ones skipped; a later card reads the line with no call", async () => {
    const redis = fakeRedis();
    const model = vi.fn(async (a: any) => JSON.stringify({ lines: Object.fromEntries(JSON.parse(a.user).products.map((p: any) => [p.id, "שורה יפה"])) }));
    const { precomputeCardLines } = await import("../services/card-button-line.service");
    const r = await precomputeCardLines("t1", 500, { redis, db: indexDb(many(25)), model });
    expect(r).toEqual({ candidates: 25, made: 25, capped: false });
    expect(model).toHaveBeenCalledTimes(2);
    const again = await precomputeCardLines("t1", 500, { redis, db: indexDb(many(25)), model });
    expect(again).toEqual({ candidates: 0, made: 0, capped: false });
    const live = vi.fn();
    expect((await cardButtonLines("t1", [many(1)[0]], { redis, db: indexDb([]), model: live as any })).get("100")).toBe("שורה יפה");
    expect(live).not.toHaveBeenCalled();
  });
  it("the daily cap: a batch that would pass it is not made; the count is per tenant and day", async () => {
    const redis = fakeRedis();
    const { precomputeCardLines } = await import("../services/card-button-line.service");
    const r = await precomputeCardLines("t1", 30, { redis, db: indexDb(many(45)), model: echo, now: () => Date.parse("2026-12-14T10:00:00Z") });
    expect(r).toEqual({ candidates: 45, made: 20, capped: true });
    expect(redis.m.get("card:btn:day:t1:2026-12-14")).toBe("20");
    const next = await precomputeCardLines("t1", 30, { redis, db: indexDb(many(45)), model: echo, now: () => Date.parse("2026-12-15T10:00:00Z") });
    // The next day: the 25 not yet made (20 are cached), all under the cap.
    expect(next).toEqual({ candidates: 25, made: 25, capped: false });
  });
});
