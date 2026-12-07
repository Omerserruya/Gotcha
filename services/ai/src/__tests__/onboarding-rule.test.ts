/**
 * Onboarding fact cards (2026-12-06): the owner's free text as a rule for the AI employee. The classifier (fail safe,
 * the owner's own words only), the write to the go-live employee (once, replaced, kept in the go-live fingerprint),
 * and the internal routes. A fake model and in-memory rows: no database, no model.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import request from "supertest";
import express from "express";

const H = vi.hoisted(() => ({
  setting: new Map<string, string>(),
  agents: [] as any[],
  audits: [] as any[],
  content: "" as string,
  fail: null as null | Error,
  calls: [] as any[],
}));

vi.mock("@chatcenter/shared", async (importOriginal) => {
  const actual: any = await importOriginal();
  const pick = (row: any, select: any) => (select ? Object.fromEntries(Object.keys(select).map((k) => [k, row[k]])) : row);
  return {
    ...actual,
    requireInternalKey: (req: any, res: any, next: any) => (req.headers["x-internal-key"] === "k" ? next() : res.status(403).json({ error: "Forbidden" })),
    readDurableSetting: async (_t: string, k: string) => H.setting.get(k) ?? null,
    writeDurableSetting: async (_t: string, k: string, v: string) => { H.setting.set(k, v); },
    prisma: {
      aIAgent: {
        findFirst: async ({ where, select }: any) => { const a = H.agents.find((x) => x.id === where.id && x.tenantId === where.tenantId); return a ? pick(a, select) : null; },
        update: async ({ where, data, select }: any) => {
          const a = H.agents.find((x) => x.id === where.id);
          Object.assign(a, { ...data, customGuardrails: data.customGuardrails === actual.Prisma?.DbNull ? null : data.customGuardrails });
          return pick(a, select);
        },
      },
    },
  };
});
vi.mock("../services/audit.service", () => ({ logAudit: async (e: any) => { H.audits.push(e); } }));
vi.mock("../services/ai.service", async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    getDefaultModel: () => "gpt-test",
    generateResponse: async (p: any) => { H.calls.push(p); if (H.fail) throw H.fail; return { content: H.content }; },
  };
});

import { classifyRule, applyEmployeeRule, ruleFromModel, prefilterRule, ownerSentences, topicFromModel, classifyPrompt, RULE_AI_TYPE } from "../services/onboarding-rule.service";
import { EMPLOYEE_SETTING, EMPLOYEE_HASH_SETTING, employeeFingerprint, factRulesOf, withOwnerRules } from "../services/onboarding-employee.service";
import { PLATFORM_PAID_AI_TYPES } from "../services/ai.service";
import routes from "../routes/onboarding-rules-internal";

const app = express();
app.use(express.json());
app.use("/api/internal/onboarding", routes);
const post = (path: string, body: any, key = "k") => request(app).post(`/api/internal/onboarding/${path}`).set("X-Internal-Key", key).set("x-tenant-id", "T").send(body);
const model = (v: any) => { H.content = JSON.stringify(v); };
const agent = (extra: any = {}) => {
  const a = { id: "ag1", tenantId: "T", name: "Noa", role: "customer_support", departmentId: "d", identity: {}, goals: [], goal: null, successCriteria: null, toneConfig: {}, behavioral: {}, persona: null, customGuardrails: null, status: "ACTIVE", ...extra };
  H.agents.push(a);
  H.setting.set(EMPLOYEE_SETTING, a.id);
  H.setting.set(EMPLOYEE_HASH_SETTING, employeeFingerprint(a));
  return a;
};

beforeEach(() => {
  H.setting = new Map(); H.agents = []; H.audits = []; H.content = ""; H.fail = null; H.calls = [];
});

describe("classify", () => {
  it("★ a rule: the owner's own words, its kind, one logged platform-paid model call", async () => {
    model({ isRule: true, type: "never", text: "never promise delivery dates" });
    const v = await classifyRule({ tenantId: "T", text: "Shipping takes 3 days. Never promise delivery dates!", language: "en" });
    expect(v).toEqual({ isRule: true, rule: { type: "never", text: "never promise delivery dates" }, topic: null, source: "model" });
    expect(H.calls).toHaveLength(1);
    expect(H.calls[0]).toMatchObject({ tenantId: "T", model: "gpt-test", responseFormat: { type: "json_object" }, metadata: { type: RULE_AI_TYPE } });
    expect(PLATFORM_PAID_AI_TYPES.has(RULE_AI_TYPE)).toBe(true);
  });
  it("a handover rule in Hebrew stays in Hebrew", async () => {
    model({ isRule: true, type: "handover", text: "החזרים תמיד להעביר לנציג" });
    expect((await classifyRule({ tenantId: "T", text: "החזרים תמיד להעביר לנציג", language: "he" })).rule).toEqual({ type: "handover", text: "החזרים תמיד להעביר לנציג" });
  });
  it("a fact is not a rule", async () => {
    model({ isRule: false, type: null, text: null });
    expect(await classifyRule({ tenantId: "T", text: "Free delivery over 300 shekels." })).toEqual({ isRule: false, topic: null, source: "model" });
  });
  it("★ fail safe: a model error, a timeout, or bad JSON is not a rule", async () => {
    H.fail = new Error("boom");
    expect(await classifyRule({ tenantId: "T", text: "never give discounts to anyone" })).toEqual({ isRule: false, source: "error" });
    H.fail = null;
    const slow = (() => new Promise(() => undefined)) as any;
    expect(await classifyRule({ tenantId: "T", text: "never give discounts to anyone" }, { generate: slow, timeoutMs: 20 })).toEqual({ isRule: false, source: "error" });
    H.content = "not json";
    expect(await classifyRule({ tenantId: "T", text: "never give discounts to anyone" })).toEqual({ isRule: false, topic: null, source: "model" });
  });
  it("the pre-filter: empty, very short or one word costs no call", async () => {
    for (const t of ["", "   ", "no", "nope.", "Never!!!!!!!"]) expect((await classifyRule({ tenantId: "T", text: t })).source).toBe("prefilter");
    expect(H.calls).toHaveLength(0);
    expect(prefilterRule("never discount")).toBe(true);
  });
  it("★ never invented: words the owner did not write become the owner's whole text, or no rule when that is too long", () => {
    expect(ruleFromModel({ isRule: true, type: "never", text: "Do not commit to delivery dates" }, "don't promise dates please"))
      .toEqual({ type: "never", text: "don't promise dates please" });
    expect(ruleFromModel({ isRule: true, type: "never", text: "Do not commit to delivery dates" }, `${"x ".repeat(200)} don't promise dates`)).toBeNull();
    expect(ruleFromModel({ isRule: true, type: "always", text: "x" }, "x y")).toBeNull();
    // Case and punctuation aside, the owner's words count as theirs.
    expect(ruleFromModel({ isRule: true, type: "handover", text: "Refunds go to a person" }, "Our policy: refunds - go to a person.")).toEqual({ type: "handover", text: "Refunds go to a person" });
  });
});

describe("★ the whole instruction survives, in the owner's words (Smoovee dev walk 2026-12-07)", () => {
  const SMOOVEE = "לא מבטיחים ללקוח תאריך הגעה מדויק. אם שואלים מתי יגיע, אומרים שזמן המשלוח הרגיל הוא עד 5 ימי עסקים ומפנים לשירות הלקוחות לבירור.";

  it("the model names the sentences; code copies them whole, so the 'what to say instead' is kept", async () => {
    model({ isRule: true, type: "never", sentences: [1, 2], topic: "shipping" });
    const v = await classifyRule({ tenantId: "T", text: SMOOVEE, language: "he" });
    expect(v).toEqual({ isRule: true, rule: { type: "never", text: SMOOVEE }, topic: "shipping", source: "model" });
  });
  it("the prompt numbers the owner's sentences and asks for every sentence of the rule, and the topic", () => {
    const [sys, user] = classifyPrompt(SMOOVEE, "he");
    expect(user!.content).toContain("1. לא מבטיחים ללקוח תאריך הגעה מדויק.");
    expect(user!.content).toContain("2. אם שואלים מתי יגיע");
    expect(sys!.content).toContain("what to do or say instead");
    expect(sys!.content).toContain('"topic"');
  });
  it("sentences: split at . ! ? and line breaks, never inside a number", () => {
    expect(ownerSentences("Ships in 2.5 days. Never promise a date!\nAsk Dana? ok")).toEqual(["Ships in 2.5 days.", "Never promise a date!", "Ask Dana?", "ok"]);
  });
  it("only the picked sentences, in the owner's order; an unrelated fact is left out", () => {
    expect(ruleFromModel({ isRule: true, type: "never", sentences: [3, 2] }, "Free shipping over 300. Never promise a date. If asked, say up to 5 days.")).toEqual({ type: "never", text: "Never promise a date. If asked, say up to 5 days." });
  });
  it("never a sentence cut: what does not fit one rule is left out whole", () => {
    const long = `${"word ".repeat(60).trim()}.`; // ~300 chars
    expect(ruleFromModel({ isRule: true, type: "never", sentences: [1, 2] }, `Never promise dates. ${long}`)).toEqual({ type: "never", text: "Never promise dates." });
  });
  it("sentence numbers out of range or not numbers fall back to the text check", () => {
    expect(ruleFromModel({ isRule: true, type: "never", sentences: [9, "x"], text: "never promise dates" }, "Ships fast. never promise dates")).toEqual({ type: "never", text: "never promise dates" });
  });
  it("the topic: one of the card categories, else none", () => {
    expect(topicFromModel({ topic: "Shipping" })).toBe("shipping");
    expect(topicFromModel({ topic: "delivery" })).toBeNull();
    expect(topicFromModel("not json")).toBeNull();
  });
});

describe("the employee's rules", () => {
  it("★ appended once; the go-live fingerprint follows, so it is not 'customized'", async () => {
    const a = agent({ customGuardrails: ["Be kind"] });
    expect(await applyEmployeeRule({ tenantId: "T", rule: { type: "never", text: "Never promise delivery dates" } })).toBe("created");
    expect(a.customGuardrails).toEqual(["Be kind", "Never promise delivery dates"]);
    expect(H.setting.get(EMPLOYEE_HASH_SETTING)).toBe(employeeFingerprint(a));
    expect(await applyEmployeeRule({ tenantId: "T", rule: { type: "never", text: "never promise delivery dates." } })).toBe("exists");
    expect(a.customGuardrails).toHaveLength(2);
    expect(H.audits.map((x) => x.action)).toEqual(["onboarding.employee_rule_added"]);
    expect(JSON.stringify(H.audits)).not.toContain("delivery");
  });
  it("a changed answer replaces the card's rule; no rule in it removes it", async () => {
    const a = agent({ customGuardrails: ["Be kind", "Never promise delivery dates"] });
    expect(await applyEmployeeRule({ tenantId: "T", rule: { type: "never", text: "Never promise dates" }, replaces: "Never promise delivery dates" })).toBe("created");
    expect(a.customGuardrails).toEqual(["Be kind", "Never promise dates"]);
    expect(await applyEmployeeRule({ tenantId: "T", replaces: "Never promise dates" })).toBe("removed");
    expect(a.customGuardrails).toEqual(["Be kind"]);
  });
  it("no employee yet: no_employee; an owner-edited employee gets the rule and stays customized", async () => {
    expect(await applyEmployeeRule({ tenantId: "T", rule: { type: "never", text: "Never discount" } })).toBe("no_employee");
    const a = agent();
    H.setting.set(EMPLOYEE_HASH_SETTING, "owner-edited");
    expect(await applyEmployeeRule({ tenantId: "T", rule: { type: "never", text: "Never discount" } })).toBe("created");
    expect(a.customGuardrails).toEqual(["Never discount"]);
    expect(H.setting.get(EMPLOYEE_HASH_SETTING)).toBe("owner-edited");
  });
  it("20 rules already: full, nothing dropped", async () => {
    const twenty = Array.from({ length: 20 }, (_, i) => `rule ${i}`);
    const a = agent({ customGuardrails: twenty });
    expect(await applyEmployeeRule({ tenantId: "T", rule: { type: "never", text: "Never discount" } })).toBe("full");
    expect(a.customGuardrails).toEqual(twenty);
  });
  it("go-live's helpers: the saved answers' rules, merged once", () => {
    const knowledge = { factAnswers: { "policy:shipping": { rule: { type: "never", text: "Never promise dates" } }, hours: { rule: null }, x: {} } };
    expect(factRulesOf(knowledge)).toEqual(["Never promise dates"]);
    expect(withOwnerRules(["never promise dates."], factRulesOf(knowledge))).toEqual(["never promise dates."]);
    expect(withOwnerRules(null, factRulesOf(knowledge))).toEqual(["Never promise dates"]);
  });
});

describe("internal routes", () => {
  it("internal only", async () => {
    expect((await post("classify-rule", { text: "never discount ever" }, "wrong")).status).toBe(403);
  });
  it("classify-rule: a rule, and a failure as not a rule (200)", async () => {
    model({ isRule: true, type: "never", text: "never discount", topic: "other" });
    expect((await post("classify-rule", { text: "never discount", language: "en" })).body).toEqual({ data: { isRule: true, rule: { type: "never", text: "never discount" }, topic: "other", source: "model" } });
    H.fail = new Error("down");
    const r = await post("classify-rule", { text: "never discount" });
    expect([r.status, r.body.data.isRule, r.body.data.source]).toEqual([200, false, "error"]);
    expect((await post("classify-rule", {})).status).toBe(400);
  });
  it("employee-rule: written to the tenant's go-live employee", async () => {
    const a = agent();
    const r = await post("employee-rule", { rule: { type: "handover", text: "Refunds go to a person" } });
    expect(r.body).toEqual({ data: { result: "created" } });
    expect(a.customGuardrails).toEqual(["Refunds go to a person"]);
    expect((await post("employee-rule", { rule: { type: "maybe", text: "x" } })).status).toBe(400);
  });
});
