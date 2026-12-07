/**
 * ★ Onboarding A (2026-12-06): "what we learned", one fact at a time - the cards from the scan and the chats, and each
 * answer reaching the knowledge the AI answers from.
 *
 * In-memory rows and a fake AI service - no database, no model.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const H = vi.hoisted(() => ({
  disc: null as any,
  kbs: [] as any[],
  docs: [] as any[],
  calls: [] as any[],
  job: null as any,
  imports: [] as any[],
  candidates: [] as any[],
  tenantStatus: "PENDING_ONBOARDING",
  seq: 0,
  // The AI service's rule routes: which texts are rules, and the go-live employee's rules (null: no employee yet).
  rules: {} as Record<string, { type: string; text: string }>,
  classifyDown: false,
  topics: {} as Record<string, string>,
  // The connected store integration (null: none).
  store: null as string | null,
  employeeRules: null as string[] | null,
}));

vi.mock("../services/onboarding-discover/job-store", async (importOriginal) => {
  const actual: any = await importOriginal();
  return { ...actual, readJob: async () => H.job };
});
vi.mock("@chatcenter/shared", async (importOriginal) => {
  const actual: any = await importOriginal();
  const jsonPath = (row: any, where: any) => !where?.metadata || row.metadata?.[where.metadata.path[0]] === where.metadata.equals;
  return {
    ...actual,
    getInternalServiceKey: () => "k",
    prisma: {
      businessDiscovery: {
        findUnique: async () => (H.disc ? JSON.parse(JSON.stringify(H.disc)) : null),
        update: async ({ data }: any) => { H.disc = { ...H.disc, ...JSON.parse(JSON.stringify(data)) }; },
      },
      knowledgeBase: {
        findFirst: async ({ where }: any) => H.kbs.find((k) => k.tenantId === where.tenantId && k.description === where.description) ?? null,
        create: async ({ data }: any) => { const kb = { id: `kb${H.kbs.length + 1}`, ...data }; H.kbs.push(kb); return kb; },
      },
      knowledgeDocument: {
        findFirst: async ({ where }: any) => H.docs.find((d) => d.tenantId === where.tenantId && (!where.id || d.id === where.id)
          && (!where.knowledgeBaseId || d.knowledgeBaseId === where.knowledgeBaseId) && jsonPath(d, where)) ?? null,
      },
      tenant: { findUnique: async () => ({ status: H.tenantStatus }) },
      tenantIntegration: {
        findFirst: async ({ where }: any) => (H.store && where.status === "CONNECTED" && where.integration.slug.in.includes(H.store) ? { integration: { slug: H.store } } : null),
      },
    },
  };
});

import { answerFactCard, buildCards, readFactCards, FactAnswerRefused, offTopicOf, moneyValue, termDetails } from "../services/onboarding-discover/fact-cards";
import type { AiCall } from "../services/onboarding-discover/learn";

const ai: AiCall = async (_t, method, path, body: any) => {
  H.calls.push({ method, path, body });
  if (path === "/api/historical-imports") return { ok: true, status: 200, body: { imports: H.imports } };
  let m = /^\/api\/historical-imports\/([^/]+)\/candidates/.exec(path);
  if (m) return { ok: true, status: 200, body: { candidates: H.candidates.filter((c) => c.status === "PENDING") } };
  m = /^\/api\/historical-imports\/candidates\/([^/]+)\/(approve|reject)$/.exec(path);
  if (m) {
    const c = H.candidates.find((x) => x.id === m![1]);
    if (m[2] === "reject") { c.status = "REJECTED"; return { ok: true, status: 200, body: { ok: true } }; }
    c.status = "APPROVED";
    const doc = { id: `doc${++H.seq}`, tenantId: "t1", knowledgeBaseId: "kbImport", content: body?.answer ?? c.answer, metadata: {} };
    H.docs.push(doc);
    return { ok: true, status: 200, body: { ok: true, documentId: doc.id } };
  }
  if (path === "/api/internal/onboarding/classify-rule") {
    if (H.classifyDown) return { ok: true, status: 200, body: { data: { isRule: false, source: "error" } } };
    const rule = H.rules[body.text];
    const topic = H.topics[body.text] ?? null;
    return { ok: true, status: 200, body: { data: rule ? { isRule: true, rule, topic, source: "model" } : { isRule: false, topic, source: "model" } } };
  }
  if (path === "/api/internal/onboarding/employee-rule") {
    if (!H.employeeRules) return { ok: true, status: 200, body: { data: { result: "no_employee" } } };
    const before = H.employeeRules.length;
    if (body.replaces && body.replaces !== body.rule?.text) H.employeeRules = H.employeeRules.filter((r) => r !== body.replaces);
    const has = !!body.rule && H.employeeRules.includes(body.rule.text);
    if (body.rule && !has) H.employeeRules.push(body.rule.text);
    return { ok: true, status: 200, body: { data: { result: body.rule ? (has ? "exists" : "created") : H.employeeRules.length < before ? "removed" : "unchanged" } } };
  }
  if (path === "/api/ai-assist/onboarding-extract") return { ok: true, status: 200, body: { data: { ok: false } } };
  if (path === "/api/ai-assist/onboarding-employee-policies") return { ok: true, status: 200, body: { data: { sync: "updated" } } };
  m = /^\/api\/knowledge-bases\/([^/]+)\/documents(?:\/([^/]+))?$/.exec(path);
  if (m) {
    const kbId = decodeURIComponent(m[1]!);
    const id = m[2] ? decodeURIComponent(m[2]) : null;
    if (method === "DELETE") { H.docs = H.docs.filter((d) => d.id !== id); return { ok: true, status: 200, body: {} }; }
    if (method === "PUT") { Object.assign(H.docs.find((d) => d.id === id), { content: body.content, title: body.title }); return { ok: true, status: 200, body: { data: { id } } }; }
    const doc = { id: `doc${++H.seq}`, tenantId: "t1", knowledgeBaseId: kbId, title: body.title, content: body.content, metadata: body.metadata };
    H.docs.push(doc);
    return { ok: true, status: 201, body: { data: { id: doc.id } } };
  }
  return { ok: false, status: 404, body: {} };
};

const policy = (kind: string, summary: string, extra: any = {}) => ({ kind, summary, terms: {}, sourceUrl: "https://shop.example/policy", ...extra });
const candidate = (id: string, category: string, answer: string, customerCount = 1, extra: any = {}) =>
  ({ id, category, question: `q ${id}`, answer, customerCount, occurrenceCount: customerCount, status: "PENDING", ...extra });
const docOf = (key: string) => H.docs.find((d) => d.metadata?.dedupeKey === key);

beforeEach(() => {
  H.kbs = []; H.docs = []; H.calls = []; H.job = null; H.imports = []; H.candidates = []; H.seq = 0; H.tenantStatus = "PENDING_ONBOARDING";
  H.rules = {}; H.classifyDown = false; H.employeeRules = null; H.topics = {}; H.store = null;
  H.disc = {
    business: {}, brand: {}, communication: { contact: { hours: null } }, technology: { platform: { slug: "shopify" } },
    knowledge: { structured: { lang: "en", policies: [policy("shipping", "Delivery in 3 to 5 days.", { terms: { shipping: { times: "3-5 days", freeOver: 250 } } })] } },
  };
});

describe("the cards", () => {
  it("★ categories the customers ask about most come first; the chats' answer sits on the site's card; missing ones last", () => {
    const cards = buildCards({
      policies: [policy("shipping", "Delivery in 3 to 5 days.", { terms: { shipping: { times: "3-5 days", costs: "30", freeOver: 250 } }, windowDays: 1 }), policy("refund", "Refund in 14 days.")],
      hours: null, platform: "shopify", lang: "en", answers: {},
      candidates: [candidate("c1", "RETURNS_AND_CANCELLATION", "Return within 30 days", 9), candidate("c2", "ORDERING_AND_PAYMENT", "We take Bit and cards", 4), candidate("c3", "SHIPPING_AND_DELIVERY", "Usually 2 days", 2)],
    });
    expect(cards.map((c) => c.id)).toEqual(["policy:refund", "chat:c2", "policy:shipping", "missing:hours"]);
    expect(cards.map((c) => c.order)).toEqual([1, 2, 3, 4]);
    expect(cards[0]!.details).toEqual([{ label: "Your chats say", value: "Return within 30 days" }]);
    expect(cards[1]).toMatchObject({ category: "payments", statement: "We take Bit and cards", source: { kind: "history" }, details: [{ label: "Q", value: "q c2" }] });
    // 3 terms, then the chats' row: at most 4.
    expect(cards[2]!.details.map((d) => d.label)).toEqual(["Shipping times", "Shipping costs", "Free shipping over", "Your chats say"]);
    expect(cards[2]!.source).toEqual({ kind: "shopify", url: "https://shop.example/policy", title: null });
    expect(cards[3]).toMatchObject({ missing: true, statement: "", source: null, category: "hours" });
  });
  it("no site and no chats: four missing cards, shipping, returns, hours, payments; at most 8 in all", () => {
    expect(buildCards({ policies: [], hours: null, platform: null, lang: "he", answers: {}, candidates: [] }).map((c) => c.id))
      .toEqual(["missing:shipping", "missing:returns", "missing:hours", "missing:payments"]);
    const many = Array.from({ length: 12 }, (_, i) => candidate(`o${i}`, "OTHER", `a${i}`, 12 - i));
    expect(buildCards({ policies: [], hours: null, platform: null, lang: "he", answers: {}, candidates: many })).toHaveLength(8);
  });
  it("the owner's own words name their source: an upload by file name, pasted text with none", () => {
    const cards = buildCards({ policies: [policy("warranty", "1 year", { sourceUrl: "upload:terms.pdf" }), policy("exchange", "14 days", { sourceUrl: "pasted" })], hours: null, platform: null, lang: "en", answers: {}, candidates: [] });
    const by = Object.fromEntries(cards.map((c) => [c.id, c.source]));
    expect(by["policy:warranty"]).toEqual({ kind: "upload", url: null, title: "terms.pdf" });
    expect(by["policy:exchange"]).toEqual({ kind: "upload", url: null, title: null });
  });
  it("Hebrew labels in a Hebrew scan", () => {
    const [c] = buildCards({ policies: [policy("shipping", "משלוח עד 5 ימים")], hours: null, platform: null, lang: "he", answers: {}, candidates: [candidate("c", "SHIPPING_AND_DELIVERY", "יומיים")] });
    expect(c!.details).toEqual([{ label: "השיחות שלכם אומרות", value: "יומיים" }]);
  });
});

describe("GET", () => {
  it("preparing while the scan runs; none with nothing started; preparing while the chats are read and the site gave nothing", async () => {
    H.job = { status: "RUNNING", heartbeatAt: new Date().toISOString() };
    expect((await readFactCards("t1", ai)).status).toBe("preparing");
    H.job = null; H.disc = null;
    expect(await readFactCards("t1", ai)).toEqual({ status: "none", cards: [] });
    H.disc = { knowledge: { structured: { lang: "en", policies: [] } }, communication: {}, technology: {} };
    H.imports = [{ id: "imp", status: "KNOWLEDGE_EXTRACTION" }];
    expect((await readFactCards("t1", ai)).status).toBe("preparing");
    H.imports = [{ id: "imp", status: "COMPLETED" }];
    expect((await readFactCards("t1", ai)).status).toBe("ready");
  });
  it("a fact to look up live, or one the knowledge already has, is not a card", async () => {
    H.imports = [{ id: "imp", status: "COMPLETED" }];
    H.candidates = [candidate("live", "ORDERING_AND_PAYMENT", "Let me check your order", 9, { requiresLiveLookup: true }), candidate("dup", "LOCATION_AND_HOURS", "9-17", 9, { alreadyCoveredBy: { id: "d" } })];
    expect((await readFactCards("t1", ai)).cards.map((c) => c.id)).toEqual(["policy:shipping", "missing:returns", "missing:hours", "missing:payments"]);
  });
});

describe("★ answers reach the knowledge", () => {
  it("corrected: the owner's words replace the policy's, the document is rewritten, the employee's lines too", async () => {
    const r = await answerFactCard("t1", "policy:shipping", { verdict: "corrected", text: "Free delivery over 300." }, ai);
    expect(r.effect).toEqual({ knowledge: "written", rule: "updated" });
    expect(r.card).toMatchObject({ id: "policy:shipping", statement: "Free delivery over 300.", answer: { verdict: "corrected", text: "Free delivery over 300." } });
    expect(docOf("policy:shipping")!.content).toMatch(/^Free delivery over 300\./);
    // A reload shows the answer.
    expect((await readFactCards("t1", ai)).cards[0]!.answer).toMatchObject({ verdict: "corrected" });
  });
  it("rejected: the document goes and the card stays, answered; right again brings the statement back", async () => {
    await answerFactCard("t1", "policy:shipping", { verdict: "confirmed" }, ai);
    await answerFactCard("t1", "policy:shipping", { verdict: "corrected", text: "Delivery in 3 to 5 days." }, ai);
    expect(docOf("policy:shipping")).toBeTruthy();
    const r = await answerFactCard("t1", "policy:shipping", { verdict: "rejected" }, ai);
    expect(r.effect.knowledge).toBe("removed");
    expect(docOf("policy:shipping")).toBeUndefined();
    expect((await readFactCards("t1", ai)).cards.find((c) => c.id === "policy:shipping")!.answer!.verdict).toBe("rejected");
    const back = await answerFactCard("t1", "policy:shipping", { verdict: "confirmed" }, ai);
    expect(back.effect.knowledge).toBe("written");
    expect(docOf("policy:shipping")!.content).toMatch(/Delivery in 3 to 5 days/);
  });
  it("confirmed: nothing to change", async () => {
    expect((await answerFactCard("t1", "policy:shipping", { verdict: "confirmed" }, ai)).effect).toEqual({ knowledge: "unchanged", rule: "none" });
  });
  it("a chats card: the first answer approves the suggestion in the import; it stays a card after it leaves the pending list; a later wrong removes it", async () => {
    H.imports = [{ id: "imp", status: "COMPLETED" }];
    H.candidates = [candidate("c2", "ORDERING_AND_PAYMENT", "We take Bit and cards", 4)];
    const r = await answerFactCard("t1", "chat:c2", { verdict: "corrected", text: "Bit, cards and PayPal." }, ai);
    expect(H.calls.find((c) => c.path.endsWith("/c2/approve"))!.body).toEqual({ answer: "Bit, cards and PayPal." });
    expect(r.effect.knowledge).toBe("written");
    expect(H.candidates[0].status).toBe("APPROVED");
    expect((await readFactCards("t1", ai)).cards.map((c) => c.id)).toContain("chat:c2");
    const doc = H.docs.find((d) => d.knowledgeBaseId === "kbImport")!;
    const again = await answerFactCard("t1", "chat:c2", { verdict: "rejected" }, ai);
    expect(again.effect.knowledge).toBe("removed");
    expect(H.docs.find((d) => d.id === doc.id)).toBeUndefined();
  });
  it("a chats card rejected first: the suggestion is rejected in the import, nothing written", async () => {
    H.imports = [{ id: "imp", status: "COMPLETED" }];
    H.candidates = [candidate("c2", "ORDERING_AND_PAYMENT", "We take Bit", 4)];
    const r = await answerFactCard("t1", "chat:c2", { verdict: "rejected" }, ai);
    expect([r.effect.knowledge, H.candidates[0].status]).toEqual(["unchanged", "REJECTED"]);
  });
  it("missing cards are told: payments as its own document, hours on the contact, shipping as a pasted policy", async () => {
    H.disc.knowledge.structured.policies = [];
    await answerFactCard("t1", "missing:payments", { verdict: "corrected", text: "Cards and Bit." }, ai);
    expect(docOf("fact:payments")).toMatchObject({ title: "Payments", content: "Cards and Bit." });
    await answerFactCard("t1", "missing:hours", { verdict: "corrected", text: "Sun-Thu 9-17" }, ai);
    expect(H.disc.communication.contact.hours).toBe("Sun-Thu 9-17");
    const s = await answerFactCard("t1", "missing:shipping", { verdict: "corrected", text: "Two days, free over 200." }, ai);
    expect(s.effect).toEqual({ knowledge: "written", rule: "updated" });
    expect(H.disc.knowledge.structured.policies[0]).toMatchObject({ kind: "shipping", sourceUrl: "pasted" });
  });
  it("refused: no text, too long, unknown card, a missing card answered right, after onboarding", async () => {
    const code = (p: Promise<unknown>) => p.then(() => "ok", (e) => (e instanceof FactAnswerRefused ? `${e.status} ${e.code}` : String(e)));
    expect(await code(answerFactCard("t1", "policy:shipping", { verdict: "corrected", text: "  " }, ai))).toBe("400 TEXT_REQUIRED");
    expect(await code(answerFactCard("t1", "policy:shipping", { verdict: "corrected", text: "x".repeat(2001) }, ai))).toBe("400 TEXT_TOO_LONG");
    expect(await code(answerFactCard("t1", "policy:nope", { verdict: "confirmed" }, ai))).toBe("404 CARD_NOT_FOUND");
    expect(await code(answerFactCard("t1", "missing:hours", { verdict: "confirmed" }, ai))).toBe("400 TEXT_REQUIRED");
    expect(await code(answerFactCard("t1", "policy:shipping", { verdict: "maybe" }, ai))).toBe("400 VERDICT_INVALID");
    H.tenantStatus = "ACTIVE";
    expect(await code(answerFactCard("t1", "policy:shipping", { verdict: "confirmed" }, ai))).toBe("409 ONBOARDING_DONE");
  });
});

describe("★ the owner's text as a rule for the employee", () => {
  const NEVER = { type: "never", text: "never promise delivery dates" };
  const TEXT = "Delivery in 3 to 5 days, but never promise delivery dates.";
  const saved = (id: string) => H.disc.knowledge.factAnswers[id];
  const count = (path: string) => H.calls.filter((c) => c.path === path).length;

  it("a rule: written to the employee, effect.rule created, the fact saved as before", async () => {
    H.employeeRules = ["Be kind"];
    H.rules[TEXT] = NEVER;
    const r = await answerFactCard("t1", "policy:shipping", { verdict: "corrected", text: TEXT }, ai);
    expect(r.effect).toEqual({ knowledge: "written", rule: "created" });
    expect(H.employeeRules).toEqual(["Be kind", NEVER.text]);
    expect(docOf("policy:shipping")!.content).toContain(TEXT);
    expect(saved("policy:shipping").rule).toEqual(NEVER);
    expect(H.calls.find((c) => c.path === "/api/internal/onboarding/classify-rule")!.body).toEqual({ text: TEXT, language: "en" });
  });
  it("no rule: the effect as before, nothing written to the employee", async () => {
    H.employeeRules = [];
    const r = await answerFactCard("t1", "policy:shipping", { verdict: "corrected", text: "Free delivery over 300." }, ai);
    expect(r.effect).toEqual({ knowledge: "written", rule: "updated" });
    expect(count("/api/internal/onboarding/employee-rule")).toBe(0);
    expect(saved("policy:shipping").rule).toBeNull();
    expect((await answerFactCard("t1", "missing:payments", { verdict: "corrected", text: "Cards and Bit." }, ai)).effect).toEqual({ knowledge: "written", rule: "none" });
  });
  it("★ the same answer again: not read again, never a second rule", async () => {
    H.employeeRules = [];
    H.rules[TEXT] = NEVER;
    await answerFactCard("t1", "policy:shipping", { verdict: "corrected", text: TEXT }, ai);
    const again = await answerFactCard("t1", "policy:shipping", { verdict: "corrected", text: TEXT }, ai);
    expect(again.effect.rule).toBe("created");
    expect(count("/api/internal/onboarding/classify-rule")).toBe(1);
    expect(H.employeeRules).toEqual([NEVER.text]);
  });
  it("other text replaces the card's rule; text with no rule, or a plain wrong, takes it away", async () => {
    H.employeeRules = [];
    H.rules[TEXT] = NEVER;
    H.rules["Never give a date."] = { type: "never", text: "Never give a date." };
    await answerFactCard("t1", "policy:shipping", { verdict: "corrected", text: TEXT }, ai);
    await answerFactCard("t1", "policy:shipping", { verdict: "corrected", text: "Never give a date." }, ai);
    expect(H.employeeRules).toEqual(["Never give a date."]);
    await answerFactCard("t1", "policy:shipping", { verdict: "rejected" }, ai);
    expect(H.employeeRules).toEqual([]);
    expect(saved("policy:shipping").rule).toBeNull();
  });
  it("no employee yet: pending, kept on the saved answer for go-live; applied by a later answer once there is one", async () => {
    H.rules["Complaints always go to Dana."] = { type: "handover", text: "Complaints always go to Dana." };
    const r = await answerFactCard("t1", "missing:payments", { verdict: "corrected", text: "Complaints always go to Dana." }, ai);
    expect(r.effect).toEqual({ knowledge: "written", rule: "pending" });
    expect(saved("missing:payments").rule).toEqual({ type: "handover", text: "Complaints always go to Dana." });
    H.employeeRules = [];
    expect((await answerFactCard("t1", "missing:payments", { verdict: "corrected", text: "Complaints always go to Dana." }, ai)).effect.rule).toBe("created");
    expect(H.employeeRules).toEqual(["Complaints always go to Dana."]);
  });
  it("the AI service failing: the fact is saved, no rule, and the same text is read again next time", async () => {
    H.employeeRules = [];
    H.classifyDown = true;
    H.rules[TEXT] = NEVER;
    const r = await answerFactCard("t1", "policy:shipping", { verdict: "corrected", text: TEXT }, ai);
    expect(r.effect).toEqual({ knowledge: "written", rule: "updated" });
    expect(docOf("policy:shipping")!.content).toContain(TEXT);
    expect("rule" in saved("policy:shipping")).toBe(false);
    H.classifyDown = false;
    expect((await answerFactCard("t1", "policy:shipping", { verdict: "corrected", text: TEXT }, ai)).effect.rule).toBe("created");
  });
});

describe("★ an answer is filed by its words, not by the card it was typed on (Smoovee dev walk 2026-12-07)", () => {
  const DELIVERY = "Don't promise an exact arrival date. If asked, say standard shipping is up to 5 business days and refer them to customer service.";
  const saved = (id: string) => H.disc.knowledge.factAnswers[id];
  beforeEach(() => {
    H.disc.knowledge.structured.policies.push(policy("returns", "Returns within 14 days with the receipt."));
  });

  it("a delivery instruction typed on the returns card: its own shipping document, the returns policy untouched, the rule on the employee", async () => {
    H.employeeRules = [];
    H.rules[DELIVERY] = { type: "never", text: DELIVERY };
    H.topics[DELIVERY] = "shipping";
    const r = await answerFactCard("t1", "policy:returns", { verdict: "corrected", text: DELIVERY }, ai);
    expect(r.effect).toEqual({ knowledge: "written", rule: "created" });
    const note = docOf("fact:note:policy:returns")!;
    expect(note).toMatchObject({ title: "Shipping", content: DELIVERY });
    expect(H.disc.knowledge.structured.policies.find((p: any) => p.kind === "returns").summary).toBe("Returns within 14 days with the receipt.");
    expect(H.employeeRules).toEqual([DELIVERY]);
    expect(saved("policy:returns")).toMatchObject({ topic: "shipping", offTopic: "shipping", rule: { type: "never", text: DELIVERY } });
  });

  it("a later answer about returns goes to the returns policy and takes the shipping note away", async () => {
    H.rules[DELIVERY] = { type: "never", text: DELIVERY };
    H.topics[DELIVERY] = "shipping";
    await answerFactCard("t1", "policy:returns", { verdict: "corrected", text: DELIVERY }, ai);
    H.topics["Returns within 30 days."] = "returns";
    await answerFactCard("t1", "policy:returns", { verdict: "corrected", text: "Returns within 30 days." }, ai);
    expect(docOf("fact:note:policy:returns")).toBeUndefined();
    expect(H.disc.knowledge.structured.policies.find((p: any) => p.kind === "returns").summary).toBe("Returns within 30 days.");
    expect(saved("policy:returns").offTopic).toBeNull();
  });

  it("topic unknown (no read, other, or the AI service down): filed under the card, as before", async () => {
    H.classifyDown = true;
    await answerFactCard("t1", "policy:returns", { verdict: "corrected", text: DELIVERY }, ai);
    expect(docOf("fact:note:policy:returns")).toBeUndefined();
    expect(H.disc.knowledge.structured.policies.find((p: any) => p.kind === "returns").summary).toBe(DELIVERY);
  });

  it("the rule for off-topic: same card, same family, other and unknown are on-topic", () => {
    expect(offTopicOf("shipping", "returns")).toBe("shipping");
    expect(offTopicOf("exchange", "returns")).toBeNull();
    expect(offTopicOf("returns", "returns")).toBeNull();
    expect(offTopicOf("other", "returns")).toBeNull();
    expect(offTopicOf(null, "returns")).toBeNull();
    expect(offTopicOf("shipping", "other")).toBeNull();
  });
});

describe("★ Frontend's fact card fixes (2026-12-07)", () => {
  it("3. the source names the store only when one is connected; a detected platform alone is the website", async () => {
    // The scan detected Shopify (technology.platform.slug) but nothing is connected.
    let [c] = (await readFactCards("t1", ai)).cards;
    expect(c!.source).toEqual({ kind: "website", url: "https://shop.example/policy", title: null });
    H.store = "woocommerce";
    [c] = (await readFactCards("t1", ai)).cards;
    expect(c!.source).toEqual({ kind: "woocommerce", url: "https://shop.example/policy", title: null });
  });

  it("4. a 'wrong' on the hours keeps the hours card in its place, not last", async () => {
    H.disc.communication.contact.hours = "Sun-Thu 9-17";
    H.disc.knowledge.structured.policies.push(policy("warranty", "1 year warranty."));
    const before = (await readFactCards("t1", ai)).cards.map((c) => c.id);
    expect(before).toEqual(["policy:shipping", "hours", "policy:warranty", "missing:returns", "missing:payments"]);
    await answerFactCard("t1", "hours", { verdict: "rejected" }, ai);
    expect(H.disc.communication.contact.hours).toBe("");
    const after = (await readFactCards("t1", ai)).cards;
    expect(after.map((c) => c.id)).toEqual(before);
    expect(after.find((c) => c.id === "hours")!.answer).toMatchObject({ verdict: "rejected" });
  });

  it("8. money rows carry the currency, in the scan's language", () => {
    expect(moneyValue(347, "he")).toBe("347 ₪");
    expect(moneyValue("347", "en")).toBe("₪347");
    expect(moneyValue("30 ש\"ח", "he")).toBe("30 ₪");
    expect(moneyValue("₪19.90", "en")).toBe("₪19.9");
    expect(moneyValue(50, "en", "USD")).toBe("US$50");
    // Words stay as written.
    expect(moneyValue("free over 250", "en")).toBe("free over 250");
    expect(moneyValue("חינם", "he")).toBe("חינם");
    const rows = termDetails({ shipping: { times: "3-5 days", costs: "30", freeOver: 347 }, windowDays: 14 }, "he");
    expect(rows).toEqual([
      { label: "חלון החזרה (ימים)", value: "14" },
      { label: "זמני משלוח", value: "3-5 days" },
      { label: "עלויות משלוח", value: "30 ₪" },
      { label: "משלוח חינם מעל", value: "347 ₪" },
    ]);
  });

  it("8. the card's details use the store's currency when the scan found one", () => {
    const [c] = buildCards({ policies: [policy("shipping", "Delivery.", { terms: { shipping: { freeOver: 100 } } })], hours: null, platform: null, lang: "en", answers: {}, candidates: [], currency: "EUR" });
    expect(c!.details).toEqual([{ label: "Free shipping over", value: "€100" }]);
  });
});
