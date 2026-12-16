/**
 * "We don't have it" only on evidence (2026-12-15, AMITTA prod 12-14 09:42): ten English searches at once on a Hebrew
 * store; "אוהבת" throttled five times (rate_limited:shopify:retry_after_ms=545..798), "graphic design" past the 3 s
 * bound, "ocean" zero hits, "winter" found "צ׳ארם Summer", "Taurus" a bull terrier; the reply said
 * "לא מצאתי בחיפוש צ׳ארם שמתאים במיוחד למזל שור, לים או לחורף". Every rule generic.
 */
import { describe, it, expect } from "vitest";
import { runToolRound, newTurnTools, rateLimitedMs, titledBy, SEARCH_CONCURRENCY, TRANSLATED_SEARCH_FLOOR_MS } from "../services/reply-engine/tools";
import { saysNotCarried, unbackedNotCarried, withoutNotCarried } from "../services/reply-engine/v3/engine";

const REAL_REPLY = "הכסף שאת כבר הולכת איתו נשמע לי הכי נכון לך, ואפשר לשלב בו גם צ׳ארמים בזהב. לצילום הייתי בוחרת ב״צ׳ארם מצלמה חריטה״, לחתולים ״צ׳ארם I Love My Cat״, לכלבים ״צ׳ארם I Love My Dog״, ולטיולים ״צ׳ארם כפול Travel חריטה״ או למוזיקה ״צ׳ארם מוזיקה״. לא מצאתי בחיפוש צ׳ארם שמתאים במיוחד למזל שור, לים או לחורף.";
const CATALOGUE: Record<string, string[]> = {
  winter: ["צ׳ארם Summer"], Taurus: ["צ׳ארם בול טרייר מציץ"], ocean: [], cat: ["צ׳ארם I Love My Cat"],
  "חורף": ["צ׳ארם חורף מושלג"], "שור": ["צ׳ארם מזל שור"], "ים": ["צ׳ארם אונייה בים"],
};
const ok = (titles: string[]) => JSON.stringify({ ok: true, result: titles.map((t, i) => ({ id: String(i + 1), title: t })) });
const ground = async ({ rawContent }: any) => {
  const v = JSON.parse(String(rawContent));
  const candidates = v.ok ? v.result.map((r: any) => ({ id: r.id, title: r.title, url: null, unknownAttributes: [], inventoryState: "unknown" })) : [];
  return { status: v.ok ? "ok" : "error", candidates, unavailableFilters: [], appliedFilters: [] } as any;
};
const call = (id: string, query: string) => ({ id, function: { name: "shopify.search_products", arguments: JSON.stringify({ query, limit: 5 }) } });
const env = (dispatch: (q: string) => Promise<string>, extra: any = {}): any => ({
  tenantId: "T", conversationId: "C", aiAgentId: "A", lane: "replay", locale: "he", cardChannel: false, ctx: {}, skills: [],
  toolTimeoutMs: 300, turn: newTurnTools(),
  deps: {
    evaluate: async () => ({ decision: "ALLOW" }), ground,
    dispatch: async (c: any) => ({ toolCallId: c.id, content: await dispatch(JSON.parse(c.function.arguments).query) }),
    sleep: async () => {}, translate: async () => null, translated: () => null, ...extra,
  },
});

describe("the 12-14 reply", () => {
  it("★ its last sentence is a not-carried claim; the rest stands without it", () => {
    expect(saysNotCarried(REAL_REPLY)).toBe(true);
    const left = withoutNotCarried(REAL_REPLY);
    expect(left).not.toMatch(/לא מצאתי/);
    expect(left).toContain("צ׳ארם מוזיקה");
    expect(saysNotCarried("יש לנו את צ׳ארם I Love My Cat בכסף.")).toBe(false);
    expect(saysNotCarried("We don't carry Taurus charms.")).toBe(true);
    expect(saysNotCarried("המידה 17 לא קיימת במלאי כרגע.")).toBe(false);
    // Dev web chat 12-16 (conv c8b99ddfcee89b49c44e248bb): the model ran no product search and said this.
    expect(saysNotCarried("מעילי חורף הם הכי קרובים שיש לנו ל-winter coat. מסכת שנורקל לא מופיעה בין המוצרים בחנות.")).toBe(true);
    expect(saysNotCarried("A snorkel mask is not in our catalogue.")).toBe(true);
    expect(saysNotCarried("We don't seem to carry snorkel masks.")).toBe(true);
    expect(saysNotCarried("הצבע הזה לא מופיע בתמונה.")).toBe(false);
    expect(saysNotCarried("מסכת שנורקל לא קיימת אצלנו.")).toBe(true);
    expect(saysNotCarried("אין בקטלוג מסכות שנורקל.")).toBe(true);
    expect(saysNotCarried("We don't stock snorkel masks.")).toBe(true);
    expect(saysNotCarried("Snorkel masks aren't available in our store.")).toBe(true);
  });
  it("★ per item: backed only by a search about that item that came back with results, none titled with it", () => {
    const LAST = "לא מצאתי בחיפוש צ׳ארם שמתאים במיוחד למזל שור, לים או לחורף.";
    // The 12-14 turn: English searches, nothing in the store's script: no search was about שור, ים or חורף.
    expect(unbackedNotCarried(REAL_REPLY, [{ queries: ["Taurus"], state: "miss" }, { queries: ["ocean"], state: "empty" }, { queries: ["winter"], state: "miss" }])).toEqual([LAST]);
    // With the store-script query: "Taurus" read as "מזל שור", results, none titled so: backed.
    expect(unbackedNotCarried(REAL_REPLY, [{ queries: ["Taurus", "מזל שור"], state: "miss" }])).toEqual([]);
    // A search about it that was throttled or found nothing: not backed, even beside a miss.
    expect(unbackedNotCarried(REAL_REPLY, [{ queries: ["Taurus", "מזל שור"], state: "miss" }, { queries: ["חורף"], state: "unknown" }])).toEqual([LAST]);
    expect(unbackedNotCarried(REAL_REPLY, [{ queries: ["ים"], state: "empty" }])).toEqual([LAST]);
    // A hit is a product titled with her words: it contradicts "we don't have it".
    expect(unbackedNotCarried(REAL_REPLY, [{ queries: ["שור"], state: "hit" }])).toEqual([LAST]);
    // A miss for another item backs nothing.
    expect(unbackedNotCarried(REAL_REPLY, [{ queries: ["שמלה"], state: "miss" }])).toEqual([LAST]);
  });
  it("★ the dev web chat turn of 12-16 (c8b99ddf): no search for the snorkel mask; the mixed prefetch is left out by the engine", () => {
    const R = "מעילי חורף הם הכי קרובים שיש לנו ל-winter coat. מסכת שנורקל לא מופיעה בין המוצרים בחנות.";
    expect(unbackedNotCarried(R, [])).toEqual(["מסכת שנורקל לא מופיעה בין המוצרים בחנות."]);
    expect(unbackedNotCarried(R, [{ queries: ["מסכת שנורקל"], state: "miss" }])).toEqual([]);
    expect(unbackedNotCarried("A snorkel mask is not in our catalogue.", [{ queries: ["snorkel mask"], state: "miss" }])).toEqual([]);
    // Not an item, and a variant beside a product read this turn: other rules answer them.
    expect(unbackedNotCarried("כרגע אין באתר קוד קופון פעיל.", [])).toEqual([]);
    expect(unbackedNotCarried("יש קמח תורמוס במשקל, לבן מתוק לא מופיע אצלנו כרגע.", [], (x) => /קמח תורמוס/.test(x))).toEqual([]);
  });

});

describe("the search runner", () => {
  it("★ the store's throttle is read with its retry-after", () => {
    expect(rateLimitedMs(JSON.stringify({ ok: false, failure: "refused", reason: "rate_limited:shopify:retry_after_ms=545" }))).toBe(545);
    expect(rateLimitedMs(ok(["x"]))).toBeNull();
  });
  it("★ at most three searches at once (ten were sent at once)", async () => {
    let now = 0, peak = 0;
    const e = env(async () => { now++; peak = Math.max(peak, now); await new Promise((r) => setTimeout(r, 15)); now--; return ok(["צ׳ארם"]); });
    const recs = await runToolRound(e, ["winter", "music", "bracelet", "ocean", "Taurus", "camera", "travel", "cat", "dog", "graphic design"].map((q, i) => call(`c${i}`, q)) as any);
    expect(recs).toHaveLength(10);
    expect(peak).toBe(SEARCH_CONCURRENCY);
  });
  it("★ throttled: once more after its retry-after; throttled again: unknown, never \"no results\"", async () => {
    let n = 0, waited = 0;
    const once = env(async () => (n++ === 0 ? JSON.stringify({ ok: false, failure: "refused", reason: "rate_limited:shopify:retry_after_ms=545" }) : ok(["צ׳ארם אונייה בים"])), { sleep: async (ms: number) => { waited = ms; } });
    once.toolTimeoutMs = 3000;
    const [a]: any[] = await runToolRound(once, [call("a", "אוהבת")] as any);
    expect(waited).toBe(545);
    expect(a.retried).toBe(true);
    expect(a.outcome).toBe("ok");
    const always = env(async () => JSON.stringify({ ok: false, failure: "refused", reason: "rate_limited:shopify:retry_after_ms=796" }));
    const [b]: any[] = await runToolRound(always, [call("b", "אוהבת")] as any);
    expect(b.searchState).toBe("unknown");
    expect(b.content).toMatch(/never say the store does not have it/);
    expect(b.content).not.toMatch(/0 products|no results/i);
  });
  it("★ past the bound: unknown", async () => {
    const e = env(async () => new Promise((r) => setTimeout(() => r(ok(["x"])), 1000)));
    const [r]: any[] = await runToolRound(e, [call("g", "graphic design")] as any);
    expect(r.outcome).toBe("timeout");
    expect(r.searchState).toBe("unknown");
  });
  it("★ zero hits is \"empty\"; results titled with none of the words is \"miss\"", async () => {
    const e = env(async (q) => ok(CATALOGUE[q] ?? []));
    const [o, w, c]: any[] = await runToolRound(e, [call("o", "ocean"), call("w", "winter"), call("c", "cat")] as any);
    expect(o.searchState).toBe("empty");
    expect(w.searchState).toBe("miss");
    expect(c.searchState).toBe("hit");
    expect(titledBy([{ title: "צ׳ארם Summer" }], "winter")).toBe(false);
  });
  it("★ an English query on a Hebrew store that hit nothing of it: once more in Hebrew (winter, Taurus, ocean), from the cache", async () => {
    const asked: string[] = [];
    const tr: Record<string, string> = { winter: "חורף", Taurus: "שור", ocean: "ים" };
    const e = env(async (q) => { asked.push(q); return ok(CATALOGUE[q] ?? []); }, { translated: (_t: string, q: string, to: string) => (to === "hebrew" ? tr[q] ?? null : null) });
    e.toolTimeoutMs = 3000;
    const recs: any[] = await runToolRound(e, [call("w", "winter"), call("t", "Taurus"), call("o", "ocean"), call("c", "cat")] as any);
    expect(recs.map((r) => r.translatedQuery ?? null)).toEqual(["חורף", "שור", "ים", null]);
    expect(recs[0].content).toContain("צ׳ארם חורף מושלג");
    expect(recs[1].content).toContain("צ׳ארם מזל שור");
    expect(asked).not.toContain(undefined);
    // "cat" hit its own word: never translated.
    expect(asked.filter((q) => q === "cat")).toHaveLength(1);
  });
  it("★ the translation refused or failed: the first result stands", async () => {
    const e = env(async (q) => ok(CATALOGUE[q] ?? []), { translate: async () => { throw new Error("no credits"); }, translated: () => { throw new Error("broken"); } });
    const [w]: any[] = await runToolRound(e, [call("w", "winter")] as any);
    expect(w.translatedQuery).toBeUndefined();
    expect(w.searchState).toBe("miss");
  });
  it("★ not cached: the turn never waits on the model; the translation is made in the background (dev seam 12-16: 2.8 s per empty search)", async () => {
    let started = 0;
    const e = env(async (q) => ok(CATALOGUE[q] ?? []), { translate: () => { started++; return new Promise((r) => setTimeout(() => r("חורף"), 4300)); } });
    e.toolTimeoutMs = 3500;
    const t = Date.now();
    const [w]: any[] = await runToolRound(e, [call("w", "winter")] as any);
    expect(Date.now() - t).toBeLessThan(200);
    expect(started).toBe(1);
    expect(w.translatedQuery).toBeUndefined();
    expect(w.searchState).toBe("miss");
  });
  it("★ cached, but no room left after the first search: no second search", async () => {
    const asked: string[] = [];
    const e = env(async (q) => { asked.push(q); await new Promise((r) => setTimeout(r, 1500 - TRANSLATED_SEARCH_FLOOR_MS + 50)); return ok(CATALOGUE[q] ?? []); }, { translated: () => "חורף" });
    e.toolTimeoutMs = 1500;
    await runToolRound(e, [call("w", "winter")] as any);
    expect(asked).toEqual(["winter"]);
  });
  it("★ a throttle retry stays inside the call's bound (dev seam 12-16: 4.8 s on a 3.5 s bound)", async () => {
    let n = 0;
    const e = env(async () => { n++; return JSON.stringify({ ok: false, failure: "refused", reason: "rate_limited:shopify:retry_after_ms=1400" }); });
    e.toolTimeoutMs = 1500;
    const [r]: any[] = await runToolRound(e, [call("b", "אוהבת")] as any);
    expect(n).toBe(1);
    expect(r.searchState).toBe("unknown");
  });
});
