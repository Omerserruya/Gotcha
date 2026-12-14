/**
 * ★ The comment judge's rules and decision (P4, 2026-12-14): rules first, the model otherwise, Meta's window after.
 */
import { describe, it, expect, vi } from "vitest";
vi.mock("@chatcenter/shared", () => ({ prisma: {}, getInternalServiceKey: () => "k" }));
import { firstRule, intentsOf } from "../services/comment-judge-rules";
import { decideComment } from "../services/comment-judge";

const facts = (o: any = {}) => ({ text: "price please", postId: "p1", knownCustomer: false, openDm: false, hour: 12, ...o });
const NOW = Date.parse("2026-12-14T10:00:00Z");
const db = (convs: any[] = [], content: any = null) => ({ conversation: { findMany: vi.fn(async () => convs) }, instagramContent: { findFirst: vi.fn(async () => content) } });
const model = (o: any) => { const calls: any[] = []; const f = vi.fn(async (_u: string, init: any) => { calls.push(JSON.parse(init.body)); return { ok: true, json: async () => o } as any; }); return { f, calls }; };
const args = (data: any = {}, c: any = {}) => ({ tenantId: "T", channelAccountId: "ca1", accountExternalId: "ig-biz", postCaption: "New drop", node: { data }, comment: { commentId: "c1", postId: "p1", text: "כמה עולה?", fromUserId: "ig-dana", timestamp: new Date(NOW - 3600_000).toISOString(), ...c } });

describe("★ rules", () => {
  it("intents in Hebrew and English", () => {
    expect(intentsOf("כמה עולה במידה M?")).toEqual(["price", "size"]);
    expect(intentsOf("check my profile for free followers")).toEqual(["spam"]);
    expect(intentsOf("😍😍")).toEqual([]);
  });
  it("the first rule whose conditions all hold; malformed rules are skipped; none gives null", () => {
    const rules = [
      { id: "bad" },
      { id: "vip", when: { intents: ["price"], knownCustomer: true }, then: { action: "dm_to_ai" } },
      { id: "price", when: { intents: ["price"] }, then: { outcome: "public_dm" } },
    ];
    expect(firstRule(rules, facts())).toEqual({ ruleId: "price", outcome: "public_dm" });
    expect(firstRule(rules, facts({ knownCustomer: true }))).toEqual({ ruleId: "vip", action: "dm_to_ai" });
    expect(firstRule(rules, facts({ text: "😍" }))).toBeNull();
    expect(firstRule("nope", facts())).toBeNull();
  });
  it("post, keywords, open DM and hours past midnight", () => {
    const r = [{ id: "night", when: { hours: { from: 22, to: 7 }, keywords: ["משלוח"], postIds: ["p1"], openDm: false }, then: { outcome: "dm" } }];
    expect(firstRule(r, facts({ text: "מה עם משלוח", hour: 23 }))?.ruleId).toBe("night");
    expect(firstRule(r, facts({ text: "מה עם משלוח", hour: 3 }))?.ruleId).toBe("night");
    expect(firstRule(r, facts({ text: "מה עם משלוח", hour: 12 }))).toBeNull();
    expect(firstRule(r, facts({ text: "מה עם משלוח", hour: 23, postId: "p2" }))).toBeNull();
    expect(firstRule(r, facts({ text: "מה עם משלוח", hour: 23, openDm: true }))).toBeNull();
  });
});

describe("★ decideComment", () => {
  it("no rule: the model decides with the post's products, the commenter's facts and the policy", async () => {
    const m = model({ outcome: "public_dm", publicText: "שלחתי הודעה", dmText: "היי", reason: "price" });
    const d = await decideComment(args({ instruction: "תמיד בחום", noPricesInPublic: false }), { db: db([{ status: "OPEN" }], { caption: "saved", matches: [{ title: "Cloud סווטשירט" }] }), fetch: m.f as any, now: () => NOW });
    expect(d).toMatchObject({ outcome: "public_dm", decidedBy: "model", mode: "watch", proposedOnly: true, intents: ["price"] });
    expect(m.calls[0]).toMatchObject({ postCaption: "New drop", products: ["Cloud סווטשירט"], knownCustomer: true, openDm: true, instruction: "תמיד בחום", policy: { noPricesInPublic: false } });
  });
  it("a rule forces public_dm: the model only writes its texts (forcedOutcome)", async () => {
    const m = model({ outcome: "public_dm", publicText: "a", dmText: "b", reason: "r" });
    const d = await decideComment(args({ mode: "live", rules: [{ id: "p", when: { intents: ["price"] }, then: { outcome: "public_dm" } }] }), { db: db(), fetch: m.f as any, now: () => NOW });
    expect(m.calls[0].forcedOutcome).toBe("public_dm");
    expect(d).toMatchObject({ decidedBy: "rule", ruleId: "p", proposedOnly: false });
  });
  it("never_public: a public answer becomes a DM", async () => {
    const m = model({ outcome: "public", publicText: "יש במידה 38", dmText: null, reason: "size" });
    const d = await decideComment(args({ mode: "live", rules: [{ id: "np", then: { action: "never_public" } }] }), { db: db(), fetch: m.f as any, now: () => NOW });
    expect(d).toMatchObject({ outcome: "dm", publicText: null, dmText: "יש במידה 38", policy: ["rule_never_public"] });
  });
  it("dm_to_ai with no employee on the step: a person, not a silent drop", async () => {
    const d = await decideComment(args({ mode: "live", rules: [{ id: "x", then: { action: "dm_to_ai" } }] }), { db: db(), fetch: vi.fn() as any, now: () => NOW });
    expect(d).toMatchObject({ outcome: "person", decidedBy: "rule" });
  });
  it("older than 7 days: no private reply (public_dm to public, dm to person)", async () => {
    const old = { timestamp: new Date(NOW - 8 * 24 * 3600_000).toISOString() };
    const a = await decideComment(args({ mode: "live" }, old), { db: db(), fetch: model({ outcome: "public_dm", publicText: "תודה!", dmText: "היי", reason: "r" }).f as any, now: () => NOW });
    expect(a).toMatchObject({ outcome: "public", dmText: null, policy: ["older_than_7_days"] });
    const b = await decideComment(args({ mode: "live" }, old), { db: db(), fetch: model({ outcome: "dm", publicText: null, dmText: "היי", reason: "r" }).f as any, now: () => NOW });
    expect(b).toMatchObject({ outcome: "person", dmText: null });
  });
  it("an unreadable comment time: logged and marked, never silently skipped", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const d = await decideComment(args({ mode: "live" }, { timestamp: "garbage" }), { db: db(), fetch: model({ outcome: "dm", publicText: null, dmText: "היי", reason: "r" }).f as any, now: () => NOW });
    expect(d).toMatchObject({ outcome: "dm", policy: ["comment_time_unknown"] });
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
  it("the judge errs (status, error flag, junk) or the DB throws: none, decidedBy error", async () => {
    const bad = vi.fn(async () => ({ ok: false, status: 500, json: async () => ({}) })) as any;
    expect((await decideComment(args(), { db: db(), fetch: bad, now: () => NOW })).decidedBy).toBe("error");
    expect((await decideComment(args(), { db: db(), fetch: model({ outcome: "none", error: true, reason: "judge_unavailable" }).f as any, now: () => NOW })).outcome).toBe("none");
    expect((await decideComment(args(), { db: db(), fetch: model({ outcome: "dance" }).f as any, now: () => NOW })).decidedBy).toBe("error");
    expect((await decideComment(args(), { db: { conversation: { findMany: () => { throw new Error("db"); } } }, fetch: vi.fn() as any, now: () => NOW })).decidedBy).toBe("error");
  });
});
