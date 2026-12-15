/**
 * The learn stages (2026-10-23): each kind lands on the feed, in the knowledge
 * base and on the discovery row as soon as it is extracted; a rescan replaces
 * documents in place; an edit rewrites the document the AI reads.
 *
 * In-memory rows and a fake AI service - no database, no model.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const H = vi.hoisted(() => ({
  disc: null as any,
  kbs: [] as any[],
  docs: [] as any[],
  catalog: [] as any[],
  connected: [] as any[],
  aiCalls: [] as any[],
  extract: {} as Record<string, any>,
  sync: "updated" as string,
  tenants: [] as Array<{ id: string; status: string; defaultLocale: string }>,
  agents: [] as Array<{ id: string; tenantId: string; status: string }>,
  links: [] as Array<{ aiAgentId: string; knowledgeBaseId: string }>,
  store: null as any,
  jobPlan: undefined as any,
}));

vi.mock("../services/onboarding-discover/job-store", async (importOriginal) => {
  const actual: any = await importOriginal();
  return { ...actual, mutateJob: async (_t: string, _j: string, change: (job: any) => void) => { const job: any = {}; change(job); H.jobPlan = job.plan; return job; } };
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
        findFirst: async ({ where }: any) => H.docs.find((d) => d.tenantId === where.tenantId && (where.id ? d.id === where.id : d.knowledgeBaseId === where.knowledgeBaseId && jsonPath(d, where))) ?? null,
        findMany: async ({ where }: any) => H.docs.filter((d) => d.tenantId === where.tenantId && d.status !== where.status?.not && (!where.knowledgeBaseId || d.knowledgeBaseId !== where.knowledgeBaseId.not) && jsonPath(d, where)),
      },
      integrationCatalog: { findMany: async ({ where }: any) => H.catalog.filter((c) => where.slug.in.includes(c.slug)) },
      tenantIntegration: { findMany: async () => H.connected },
      aIAgent: { findMany: async ({ where }: any) => H.agents.filter((a) => a.tenantId === where.tenantId && a.status === where.status).map((a) => ({ id: a.id })) },
      aIAgentKnowledge: {
        createMany: async ({ data, skipDuplicates }: any) => {
          let count = 0;
          for (const l of data) {
            if (skipDuplicates && H.links.some((x) => x.aiAgentId === l.aiAgentId && x.knowledgeBaseId === l.knowledgeBaseId)) continue;
            H.links.push(l); count++;
          }
          return { count };
        },
      },
      tenant: {
        updateMany: async ({ where, data }: any) => {
          let count = 0;
          for (const t of H.tenants) {
            if (t.id !== where.id || !where.status.in.includes(t.status) || t.defaultLocale === where.NOT.defaultLocale) continue;
            Object.assign(t, data);
            count++;
          }
          return { count };
        },
      },
    },
  };
});

import { learnStages, pagesFor, siteLanguage, unreadPages, pageDoc, PAGE_DOCS_MAX, KIND_PAGE_CAPS } from "../services/onboarding-discover/learn";
import { kindOf } from "../services/onboarding-discover/sitemap";
import { extractInternalLinks, mainContentText } from "../services/site-crawl.service";
import { readLearned, editLearned, faqId, learnFromFile } from "../services/onboarding-discover/learned";
import type { AiCall } from "../services/onboarding-discover/learn";

/** The AI service: extraction answers from H.extract; documents stored in H.docs. */
const ai: AiCall = async (tenantId, method, path, body: any) => {
  H.aiCalls.push({ method, path, body });
  if (path === "/api/ai-assist/onboarding-extract") {
    const r = H.extract[body.kind];
    if (r === "down") return { ok: false, status: 502, body: {} };
    return { ok: true, status: 200, body: { data: r ? { ok: true, result: r } : { ok: false } } };
  }
  if (path === "/api/ai-assist/onboarding-employee-policies") return { ok: true, status: 200, body: { data: { sync: H.sync } } };
  if (path === "/api/ai-assist/store-details") return { ok: true, status: 200, body: { data: H.store } };
  const retire = /^\/api\/knowledge-bases\/([^/]+)\/documents\/([^/]+)\/retire$/.exec(path);
  if (retire && method === "POST") {
    const d = H.docs.find((x) => x.id === retire[2]);
    d.status = "archived"; d.metadata = { ...d.metadata, retired: { reason: body.reason, supersededBy: body.supersededBy } };
    return { ok: true, status: 200, body: { data: { retired: true } } };
  }
  const m = /^\/api\/knowledge-bases\/([^/]+)\/documents(?:\/([^/]+))?$/.exec(path);
  if (m && method === "POST") {
    const doc = { id: `d${H.docs.length + 1}`, tenantId, knowledgeBaseId: m[1], ...body };
    H.docs.push(doc);
    return { ok: true, status: 201, body: { data: { id: doc.id } } };
  }
  if (m && method === "PUT") {
    Object.assign(H.docs.find((d) => d.id === m[2]), body);
    return { ok: true, status: 200, body: { data: { id: m[2] } } };
  }
  if (m && method === "DELETE") {
    H.docs = H.docs.filter((d) => d.id !== m[2]);
    return { ok: true, status: 200, body: {} };
  }
  return { ok: false, status: 404, body: {} };
};

const O = "https://shop.example";
const PAGES: any[] = [
  { url: O, kind: "page", title: "Home", text: "Welcome", html: '<html lang="he"><body>שלום</body></html>' },
  { url: `${O}/policies/refund-policy`, kind: "returns", title: "Refunds", text: "30 days", html: "" },
  { url: `${O}/pages/faq`, kind: "faq", title: "FAQ", text: "Q A", html: "" },
  { url: `${O}/pages/about`, kind: "about", title: "About", text: "Story", html: "" },
  { url: `${O}/products/a`, kind: "product", title: "A", text: "A", html: "" },
];
const POLICIES = { kind: "policies", policies: [{ kind: "returns", summary: "30 יום להחזרה", terms: { windowDays: 30, exchange: { allowed: true, how: "בטופס" } }, sourceUrl: `${O}/policies/refund-policy` }] };
const FAQ = { kind: "faq", faq: [{ q: "מתי המשלוח מגיע?", a: "תוך 3 ימי עסקים", sourceUrl: `${O}/pages/faq` }] };
const PROFILE = { kind: "profile", profile: { name: "Shop", industry: "Fashion", summary: "S", valueProp: "V" }, contact: { emails: ["hi@shop.example"], phones: [], whatsapp: [], address: null, hours: "א-ה 9-17" }, currency: "ILS" };
const BRAND = { kind: "brand", brand: { voice: "חם", tone: "קליל", vocabulary: [], preferredTerminology: [], forbiddenWords: [], languages: ["he"] }, employeeName: "מאיה" };
const FEED = { platform: "shopify", products: { count: 3, more: false, categories: ["Tops"], priceRange: { min: 10, max: 99, currency: null }, inStock: 3, highlights: [{ title: "Tee", url: null, price: 10 }], source: "shopify_feed" }, policyUrls: [] };

function ctx(over: any = {}) {
  const events: any[] = [];
  return {
    events,
    ctx: {
      tenantId: "T", jobId: "J", origin: O, locale: "en", pages: PAGES, harvest: FEED, signals: { tools: [] } as any, tools: ["klaviyo"], doneStages: [],
      emit: async (stage: string, kind: string, key: string, params?: any, patch?: any) => { events.push({ stage, kind, key, params, patch }); },
      ...over,
    },
  };
}

beforeEach(() => {
  H.disc = { tenantId: "T", brand: null, business: null, knowledge: null, communication: null, technology: null, recommendation: null };
  H.kbs = []; H.docs = []; H.aiCalls = []; H.sync = "updated";
  H.extract = { policies: POLICIES, faq: FAQ, profile: PROFILE, brand: BRAND };
  H.catalog = [
    { id: "c-shop", slug: "shopify", name: "Shopify", authType: "OAUTH2" },
    { id: "c-kla", slug: "klaviyo", name: "Klaviyo", authType: "API_KEY" },
    { id: "c-hub", slug: "hubspot", name: "HubSpot", authType: "OAUTH2" },
  ];
  H.connected = [];
  H.agents = []; H.links = [];
  H.store = null; H.jobPlan = undefined;
});

describe("the learn stages", () => {
  it("each kind is extracted, written and announced as it lands, in the site's language", async () => {
    const { ctx: c, events } = ctx();
    await learnStages({ ai })(c as any);
    const keys = events.map((e) => e.key);
    expect(keys).toEqual([
      "knowledge.written",
      "extract.reading", "policy.found", "knowledge.written",
      "extract.reading", "faq.found", "knowledge.written",
      "extract.reading", "profile.found", "knowledge.written", "knowledge.written",
      "extract.reading", "brand.found", "knowledge.written",
      "integrations.suggested",
    ]);
    // One "Website knowledge" base, scope all, one document per key.
    expect(H.kbs).toEqual([expect.objectContaining({ name: "Website knowledge", scope: "all" })]);
    expect(H.docs.map((d) => d.metadata.dedupeKey).sort()).toEqual(["brand", "faq", "policy:returns", "products", "profile"]);
    // Written in the site's language (<html lang="he">), not the request's.
    expect(H.docs.find((d) => d.metadata.dedupeKey === "policy:returns")).toMatchObject({ title: "מדיניות החזרות" });
    expect(H.docs.find((d) => d.metadata.dedupeKey === "policy:returns").content).toContain("חלון החזרה (ימים): 30");
    expect(H.aiCalls.filter((c) => c.path.endsWith("onboarding-extract")).every((c) => c.body.locale === "he")).toBe(true);
    // The Shopify feed has no currency: the page's prices supplied it.
    expect(H.docs.find((d) => d.metadata.dedupeKey === "products").content).toContain("10-99 ILS");
  });

  it("a refused knowledge write says so with the AI service's status (omer-onb-1: 403 from the tenant gate)", async () => {
    const refusing: AiCall = async (tenantId, method, path, body) =>
      /\/documents/.test(path) ? { ok: false, status: 403, body: {} } : ai(tenantId, method, path, body);
    const { ctx: c, events } = ctx();
    await learnStages({ ai: refusing })(c as any);
    const failed = events.filter((e) => e.key === "knowledge.write_failed");
    expect(failed.length).toBeGreaterThan(0);
    for (const e of failed) expect(e.params).toMatchObject({ status: 403 });
    expect(events.some((e) => e.key === "knowledge.written")).toBe(false);
  });

  it("the discovery row keeps the structured results and finishes the scan for legacy readers", async () => {
    await learnStages({ ai })(ctx().ctx as any);
    expect(H.disc.knowledge.structured).toMatchObject({ lang: "he", policies: [{ kind: "returns", terms: { windowDays: 30 } }], faq: [{ q: "מתי המשלוח מגיע?" }] });
    expect(H.disc.knowledge.policies).toEqual({ returns: true });
    expect(H.disc.business).toMatchObject({ name: "Shop", productsSummary: { count: 3 } });
    expect(H.disc.brand).toMatchObject({ voice: "חם" });
    expect(H.disc.recommendation).toEqual({ employeeName: "מאיה" });
    expect(H.disc.communication.contact).toMatchObject({ hours: "א-ה 9-17" });
    expect(H.disc.technology.platform).toMatchObject({ slug: "shopify" });
    expect(H.disc.technology.tools.map((t: any) => t.slug)).toEqual(["klaviyo"]);
    expect(H.disc.status).toBe("COMPLETE");
  });

  it("★ the website knowledge reaches the employees already hired: every active one, once (2026-12-14, B)", async () => {
    H.agents = [
      { id: "noa", tenantId: "T", status: "ACTIVE" },
      { id: "draft", tenantId: "T", status: "DRAFT" },
      { id: "other", tenantId: "OTHER", status: "ACTIVE" },
    ];
    H.links = [{ aiAgentId: "noa", knowledgeBaseId: "kb-own" }];
    await learnStages({ ai })(ctx().ctx as any);
    const kb = H.kbs[0].id;
    expect(H.links).toEqual([{ aiAgentId: "noa", knowledgeBaseId: "kb-own" }, { aiAgentId: "noa", knowledgeBaseId: kb }]);
    // A rescan attaches nothing twice.
    await learnStages({ ai })(ctx().ctx as any);
    expect(H.links.filter((l) => l.knowledgeBaseId === kb)).toHaveLength(1);
  });

  it("a scan that wrote nothing attaches nothing", async () => {
    H.agents = [{ id: "noa", tenantId: "T", status: "ACTIVE" }];
    H.extract = { policies: "down", faq: "down", profile: { kind: "profile", profile: { name: "Shop" } }, brand: "down" } as any;
    const { ctx: c } = ctx({ harvest: { platform: null, products: null, policyUrls: [] } });
    // The ai refuses every document write.
    const refusing: AiCall = async (t, m, path, body) => (/\/documents/.test(path) ? { ok: false, status: 403, body: {} } : ai(t, m, path, body));
    await learnStages({ ai: refusing })(c as any).catch(() => undefined);
    expect(H.links).toEqual([]);
  });

  it("a rescan replaces each document in place: never a second copy to quote", async () => {
    await learnStages({ ai })(ctx().ctx as any);
    const first = H.docs.map((d) => d.id).sort();
    H.extract.policies = { kind: "policies", policies: [{ ...POLICIES.policies[0], terms: { windowDays: 14 } }] };
    await learnStages({ ai })(ctx().ctx as any);
    expect(H.docs.map((d) => d.id).sort()).toEqual(first);
    expect(H.docs.find((d) => d.metadata.dedupeKey === "policy:returns").content).toContain(": 14");
    expect(H.aiCalls.filter((c) => c.method === "PUT").length).toBeGreaterThan(0);
  });

  it("one kind failing is a warning; the others still land", async () => {
    H.extract.faq = "down";
    const { ctx: c, events } = ctx();
    await learnStages({ ai })(c as any);
    expect(events.find((e) => e.key === "extract.failed")).toMatchObject({ kind: "warn", params: { kind: "faq", status: 502 } });
    expect(H.docs.map((d) => d.metadata.dedupeKey)).toContain("policy:returns");
    expect(H.docs.map((d) => d.metadata.dedupeKey)).not.toContain("faq");
  });

  it("learning nothing at all fails the scan instead of pretending", async () => {
    H.extract = { policies: "down", faq: "down", profile: "down", brand: "down" };
    const { ctx: c } = ctx({ harvest: { platform: null, products: null, policyUrls: [] } });
    await expect(learnStages({ ai })(c as any)).rejects.toMatchObject({ code: "nothing_learned" });
  });

  it("without a feed, product pages are 'sampled' - never a catalogue size", async () => {
    const { ctx: c, events } = ctx({ harvest: { platform: null, products: null, policyUrls: [] } });
    await learnStages({ ai })(c as any);
    const sampled = events.find((e) => e.key === "products.sampled");
    expect(sampled).toMatchObject({ params: { count: 1 } });
    // A sample flag the chip can redraw after a reload - never productCount.
    expect(sampled.patch).toEqual({ found: { productsSampled: 1 } });
    expect(events.some((e) => e.patch?.found?.productCount)).toBe(false);
  });

  it("suggests only the platform and tools the site loads that the catalogue has, with how to connect", async () => {
    H.connected = [{ integrationId: "c-kla" }];
    const { ctx: c, events } = ctx({
      tools: ["klaviyo", "returngo-not-in-catalog"],
      toolsSeen: [{ slug: "klaviyo", evidenceUrl: `${O}/pages/about` }, { slug: "returngo-not-in-catalog", evidenceUrl: null }],
    });
    await learnStages({ ai })(c as any);
    expect(events.find((e) => e.key === "integrations.suggested")).toMatchObject({ params: { count: 2, slugs: "shopify,klaviyo" } });
    const { integrationSuggestions } = await import("../services/onboarding-discover/learn");
    expect(await integrationSuggestions("T")).toEqual([
      { slug: "shopify", name: "Shopify", reason: "platform", connect: { kind: "oauth" }, connected: false },
      { slug: "klaviyo", name: "Klaviyo", reason: "detected_on_site", evidenceUrl: `${O}/pages/about`, connect: { kind: "key" }, connected: true },
    ]);
  });
});

describe("★ pages no extraction reads become knowledge (2026-12-14, the size guide)", () => {
  const SIZE = { url: `${O}/size-guide`, kind: "page" as const, title: "מדריך מידות", html: "",
    text: "מדריך מידות\nP מתאימה למידות 34-38\nOS מתאימה למידות 36-42\nOS+ מתאימה למידות 40-46\nאיך מודדים: מודדים את היקף החזה והמותניים." };

  it("a size guide the scan read is written whole, under its own key; a rescan replaces it in place", async () => {
    const c = ctx({ pages: [...PAGES, SIZE] }).ctx;
    await learnStages({ ai })(c as any);
    const doc = H.docs.find((d) => d.metadata.dedupeKey === "page:/size-guide");
    expect(doc.content).toContain("OS+ מתאימה למידות 40-46");
    expect(doc.title).toBe("מדריך מידות");
    await learnStages({ ai })(ctx({ pages: [...PAGES, SIZE] }).ctx as any);
    expect(H.docs.filter((d) => d.metadata.dedupeKey === "page:/size-guide")).toHaveLength(1);
  });

  it("never the home page, a product, or a page an extraction already read; never a near-empty page", () => {
    const thin = { url: `${O}/thanks`, kind: "other" as const, title: "תודה", text: "תודה!", html: "" };
    expect(unreadPages([...PAGES, SIZE, thin] as any).map((p) => p.url)).toEqual([`${O}/size-guide`]);
    const many = Array.from({ length: PAGE_DOCS_MAX + 3 }, (_, n) => ({ ...SIZE, url: `${O}/guide-${n}` }));
    expect(unreadPages([PAGES[0], ...many] as any)).toHaveLength(PAGE_DOCS_MAX);
  });

  it("★ only the page's own content: the menu, header and footer every page repeats are left out", () => {
    const html = `<html><body><header><nav>חולצות מכנסיים שמלות</nav></header><main><h1>מדריך מידות</h1><h2>מידות אחידות</h2><p>מידה P מתאימה למידות 32-34</p><p>מידה OS מתאימה למידות 36-40</p><p>מידה OS+ מתאימה למידות 40-46</p></main><footer>משלוח חינם בקנייה מעל 300 ש"ח · © 2026</footer></body></html>`;
    const d = pageDoc({ ...SIZE, text: "חולצות מכנסיים שמלות " + SIZE.text + " משלוח חינם בקנייה מעל 300", html } as any);
    expect(d.content).toContain("מידה OS+ מתאימה למידות 40-46");
    expect(d.content).not.toContain("חולצות מכנסיים");
    expect(d.content).not.toContain("משלוח חינם");
  });

  it("no <main>: <article>, else the body without header, nav, footer, aside and their roles", () => {
    expect(mainContentText(`<body><nav>menu words</nav><article><p>${"x ".repeat(5)}the article body</p></article><footer>foot</footer></body>`)).toBe("x x x x x the article body");
    const body = mainContentText(`<body><div role="navigation">menu</div><header>top</header><div><p>the guide itself</p></div><aside>side</aside><footer>foot</footer></body>`);
    expect(body).toBe("the guide itself");
  });

  it("a page whose main content reads too little keeps its whole text", () => {
    const d = pageDoc({ ...SIZE, html: "<body><main>short</main></body>" } as any);
    expect(d.content).toContain("OS+ מתאימה למידות 40-46");
  });

  it("the document keeps the page's lines and its address", () => {
    const d = pageDoc(SIZE as any);
    expect(d.key).toBe("page:/size-guide");
    expect(d.content.split("\n")).toEqual(expect.arrayContaining(["OS מתאימה למידות 36-42", `${O}/size-guide`]));
  });

  it("a size guide is planned as a page, and a footer link to it is followed on a site with no sitemap", () => {
    expect(kindOf(`${O}/size-guide/`)).toBe("page");
    expect(kindOf(`${O}/מדריך-מידות`)).toBe("page");
    expect(kindOf(`${O}/product/size-tee`)).toBe("product");
    const html = `<nav>${Array.from({ length: 30 }, (_, n) => `<a href="/product-category/c${n}">c${n}</a>`).join("")}</nav><footer><a href="/size-guide/">מדריך מידות</a><a href="/about">אודות</a></footer>`;
    expect(extractInternalLinks(html, O, 40)).toEqual(expect.arrayContaining([`${O}/size-guide/`]));
  });
});

describe("page choice and language", () => {
  it("policies come from policy pages, never product pages; brand starts at home", () => {
    expect(pagesFor("policies", PAGES).map((p) => p.url)).toEqual([`${O}/policies/refund-policy`]);
    expect(pagesFor("brand", PAGES)[0]!.url).toBe(O);
  });
  it("the site's language from <html lang>, or dir=rtl", () => {
    expect(siteLanguage('<html lang="en-US">', "he")).toBe("en");
    expect(siteLanguage('<html dir="rtl">', "en")).toBe("he");
    expect(siteLanguage("<html>", "en")).toBe("en");
  });
});

describe("/learned and its edits", () => {
  beforeEach(async () => { await learnStages({ ai })(ctx().ctx as any); });

  it("reads the structured view with stable ids", async () => {
    const v: any = await readLearned("T");
    expect(v.policies[0]).toMatchObject({ id: "returns", terms: { windowDays: 30 } });
    expect(v.faq[0]).toMatchObject({ id: faqId("מתי המשלוח מגיע?") });
    expect(v.products).toMatchObject({ count: 3, source: "shopify_feed" });
    expect(Object.keys(v.brand)).toHaveLength(12);
  });

  it("a corrected policy term rewrites the document the AI reads", async () => {
    await editLearned("T", { section: "policies", id: "returns", value: { terms: { windowDays: 45 } } }, ai);
    expect(H.docs.find((d) => d.metadata.dedupeKey === "policy:returns").content).toContain("חלון החזרה (ימים): 45");
    expect(H.disc.knowledge.structured.policies[0].terms.windowDays).toBe(45);
  });

  it("removing a policy removes its document", async () => {
    await editLearned("T", { section: "policies", id: "returns", remove: true }, ai);
    expect(H.docs.some((d) => d.metadata.dedupeKey === "policy:returns")).toBe(false);
  });

  it("a question added by hand joins the FAQ document", async () => {
    await editLearned("T", { section: "faq", value: { q: "אפשר לאסוף?", a: "כן, מהחנות" } }, ai);
    expect(H.docs.find((d) => d.metadata.dedupeKey === "faq").content).toContain("אפשר לאסוף?");
  });

  it("an unknown id is NOT_FOUND, and nothing changes", async () => {
    await expect(editLearned("T", { section: "policies", id: "nope", value: {} }, ai)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("what the owner gives when the site blocks reading", () => {
  beforeEach(async () => { await learnStages({ ai })(ctx().ctx as any); H.aiCalls = []; });

  const SHIPPING = { kind: "policies", policies: [{ kind: "shipping", summary: "משלוח תוך 3 ימים", terms: { windowDays: null, exchange: null, shipping: { times: "3 ימים", costs: "25", freeOver: 300 }, refund: null, warranty: null }, sourceUrl: "pasted" }] };
  const PASTED = "משלוחים יוצאים תוך 3 ימי עסקים. עלות 25 ש\"ח, חינם מעל 300.";

  it("a pasted policy the scan never read is created, with terms from the extraction and the owner's words kept whole", async () => {
    H.extract.policies = SHIPPING;
    const v: any = await editLearned("T", { section: "policies", id: "shipping", value: { text: PASTED } }, ai);
    expect(H.aiCalls[0]).toMatchObject({ path: "/api/ai-assist/onboarding-extract", body: { kind: "policies", pages: [{ url: "pasted", text: PASTED }] } });
    expect(v.policies.find((p: any) => p.id === "shipping")).toMatchObject({ sourceUrl: "pasted", text: PASTED, terms: { shipping: { freeOver: 300 } } });
    const doc = H.docs.find((d) => d.metadata.dedupeKey === "policy:shipping");
    expect(doc.content).toContain(PASTED);
    expect(doc.content).not.toContain("pasted");
    expect(doc.sourceUrl).toBeUndefined();
    expect(H.disc.knowledge.policies.shipping).toBe(true);
    expect(v.policies.find((p: any) => p.id === "returns")).toBeTruthy();
  });

  it("when the extraction finds nothing, the owner's words are the policy - no invented terms", async () => {
    H.extract.policies = null;
    const v: any = await editLearned("T", { section: "policies", id: "warranty", value: { text: "שנה אחריות" } }, ai);
    expect(v.policies.find((p: any) => p.id === "warranty")).toMatchObject({
      summary: "שנה אחריות", terms: { windowDays: null, exchange: null, shipping: null, refund: null, warranty: null },
    });
  });

  it("a kind outside the list is BAD_KIND, empty text is TEXT_REQUIRED; nothing is called or written", async () => {
    const before = JSON.stringify(H.disc);
    await expect(editLearned("T", { section: "policies", id: "loyalty", value: { text: "x" } }, ai)).rejects.toMatchObject({ code: "BAD_KIND" });
    await expect(editLearned("T", { section: "policies", id: "shipping", value: { text: "  " } }, ai)).rejects.toMatchObject({ code: "TEXT_REQUIRED" });
    expect(H.aiCalls.filter((c) => c.path.includes("extract"))).toEqual([]);
    expect(JSON.stringify(H.disc)).toBe(before);
  });

  const file = (reply: any) => async () => reply;
  const upload = { body: Buffer.from("x"), contentType: "multipart/form-data; boundary=b" };

  it("a file: its policies, new questions and empty profile fields land in /learned and the knowledge", async () => {
    H.extract.policies = { kind: "policies", policies: [{ kind: "warranty", summary: "שנה", terms: { warranty: { months: 12 } }, sourceUrl: "upload:terms.pdf" }] };
    H.extract.faq = { kind: "faq", faq: [{ q: "מתי המשלוח מגיע?", a: "אחר" }, { q: "יש איסוף?", a: "כן" }] };
    H.extract.profile = { kind: "profile", profile: { name: "Other", industry: null, summary: null, valueProp: null }, contact: { emails: [], phones: ["03-1234567"], whatsapp: [], address: "תל אביב", hours: "24/7" } };
    const v: any = await learnFromFile("T", upload, { ai, aiFile: file({ ok: true, status: 200, body: { data: { filename: "terms.pdf", text: "תקנון" } } }) });
    expect(v.added).toEqual({ policies: ["warranty"], faq: 1, profile: true });
    expect(v.partial).toBe(false);
    expect(v.policies.find((p: any) => p.id === "warranty")).toMatchObject({ sourceUrl: "upload:terms.pdf" });
    expect(v.faq.find((f: any) => f.q === "יש איסוף?")).toMatchObject({ sourceUrl: "upload:terms.pdf" });
    // the scan's answer and the scan's facts stay; only empty ones fill
    expect(v.faq.find((f: any) => f.q === "מתי המשלוח מגיע?").a).toBe("תוך 3 ימי עסקים");
    expect(v.profile.name).toBe("Shop");
    expect(v.contact).toMatchObject({ hours: "א-ה 9-17", address: "תל אביב", phones: ["03-1234567"], emails: ["hi@shop.example"] });
    expect(H.docs.find((d) => d.metadata.dedupeKey === "policy:warranty")).toBeTruthy();
    expect(H.docs.find((d) => d.metadata.dedupeKey === "faq").content).toContain("יש איסוף?");
    expect(H.docs.find((d) => d.metadata.dedupeKey === "profile").content).toContain("תל אביב");
  });

  it("a file never replaces a policy already learned: it is reported in skipped, the scanned one stays", async () => {
    H.extract.policies = { kind: "policies", policies: [{ kind: "returns", summary: "thin", terms: { windowDays: 7 } }, { kind: "warranty", summary: "1y", terms: { warranty: { months: 12 } } }] };
    H.extract.faq = { kind: "faq", faq: [] };
    H.extract.profile = null;
    const before = H.docs.find((d) => d.metadata.dedupeKey === "policy:returns").content;
    const v: any = await learnFromFile("T", upload, { ai, aiFile: file({ ok: true, status: 200, body: { data: { filename: "f.txt", text: "x" } } }) });
    expect(v.added.policies).toEqual(["warranty"]);
    expect(v.skipped).toEqual({ policies: ["returns"] });
    expect(v.policies.find((p: any) => p.id === "returns")).toMatchObject({ summary: "30 יום להחזרה", terms: { windowDays: 30 } });
    expect(H.docs.find((d) => d.metadata.dedupeKey === "policy:returns").content).toBe(before);
  });

  it("a file whose only policies are already learned, and nothing else new, is NOTHING_FOUND", async () => {
    H.extract.policies = { kind: "policies", policies: [{ kind: "returns", summary: "thin", terms: {} }] };
    H.extract.faq = { kind: "faq", faq: [] };
    H.extract.profile = null;
    await expect(learnFromFile("T", upload, { ai, aiFile: file({ ok: true, status: 200, body: { data: { filename: "f.txt", text: "x" } } }) }))
      .rejects.toMatchObject({ code: "NOTHING_FOUND" });
  });

  it("a file with nothing usable is NOTHING_FOUND (422), and nothing is written", async () => {
    H.extract = { policies: { kind: "policies", policies: [] }, faq: FAQ, profile: PROFILE };
    const before = JSON.stringify(H.disc); const docs = H.docs.length;
    await expect(learnFromFile("T", upload, { ai, aiFile: file({ ok: true, status: 200, body: { data: { filename: "a.txt", text: "hello" } } }) }))
      .rejects.toMatchObject({ code: "NOTHING_FOUND", status: 422 });
    expect(JSON.stringify(H.disc)).toBe(before);
    expect(H.docs.length).toBe(docs);
  });

  it("the AI service's refusal is passed on with its code; a failure is a 502", async () => {
    await expect(learnFromFile("T", upload, { ai, aiFile: file({ ok: false, status: 415, body: { code: "UNSUPPORTED_TYPE" } }) }))
      .rejects.toMatchObject({ code: "UNSUPPORTED_TYPE", status: 415 });
    await expect(learnFromFile("T", upload, { ai, aiFile: file({ ok: false, status: 0, body: {} }) }))
      .rejects.toMatchObject({ code: "UPLOAD_FAILED", status: 502 });
  });
});


describe("the go-live employee follows every policy change", () => {
  beforeEach(async () => { await learnStages({ ai })(ctx().ctx as any); H.aiCalls = []; });
  const syncs = () => H.aiCalls.filter((c) => c.path === "/api/ai-assist/onboarding-employee-policies").length;

  it("a policy edit re-syncs the employee in the same request and says so", async () => {
    const v: any = await editLearned("T", { section: "policies", id: "returns", value: { terms: { windowDays: 30 } } }, ai);
    expect(syncs()).toBe(1);
    expect(v).toMatchObject({ employeeSync: "updated", warnings: [] });
  });

  it("removing and pasting a policy re-sync too", async () => {
    await editLearned("T", { section: "policies", id: "returns", remove: true }, ai);
    H.extract.policies = null;
    await editLearned("T", { section: "policies", id: "warranty", value: { text: "One year." } }, ai);
    expect(syncs()).toBe(2);
  });

  it("a studio-customized employee is left alone and the answer warns employee_customized", async () => {
    H.sync = "customized";
    const v: any = await editLearned("T", { section: "policies", id: "returns", value: { summary: "x" } }, ai);
    expect(v).toMatchObject({ employeeSync: "customized", warnings: ["employee_customized"] });
  });

  it("a non-policy edit does not touch the employee", async () => {
    await editLearned("T", { section: "faq", value: { q: "New?", a: "Yes" } }, ai);
    expect(syncs()).toBe(0);
  });

  const upload = { body: Buffer.from("x"), contentType: "multipart/form-data; boundary=b" };
  const file = (text: string) => async () => ({ ok: true, status: 200, body: { data: { filename: "f.txt", text } } });

  it("a file that adds a policy re-syncs; one that adds only questions does not", async () => {
    H.extract = { policies: { kind: "policies", policies: [{ kind: "warranty", summary: "1y", terms: {} }] }, faq: { kind: "faq", faq: [] }, profile: null };
    expect(await learnFromFile("T", upload, { ai, aiFile: file("x") })).toMatchObject({ employeeSync: "updated" });
    expect(syncs()).toBe(1);
    H.extract = { policies: { kind: "policies", policies: [] }, faq: { kind: "faq", faq: [{ q: "Brand new?", a: "Yes" }] }, profile: null };
    expect(await learnFromFile("T", upload, { ai, aiFile: file("y") })).toMatchObject({ employeeSync: "unchanged" });
    expect(syncs()).toBe(1);
  });

  it("NOTHING_FOUND carries the kinds the file had that were already learned", async () => {
    H.extract = { policies: { kind: "policies", policies: [{ kind: "returns", summary: "thin", terms: {} }] }, faq: { kind: "faq", faq: [] }, profile: null };
    await expect(learnFromFile("T", upload, { ai, aiFile: file("x") }))
      .rejects.toMatchObject({ code: "NOTHING_FOUND", status: 422, detail: { skipped: { policies: ["returns"] } } });
  });
});

// Omer 2026-11-25: no English scaffolding in a Hebrew business's knowledge. The scan's FAQ and brand documents are
// labelled in the site's language; an English site keeps the English ones.
import { faqDoc, brandDoc } from "../services/onboarding-discover/learn";
describe("★ the scan's documents in the site's language", () => {
  it("a Hebrew site: שאלה/תשובה and Hebrew brand labels; an English site: Q/A and the English keys", () => {
    const he = faqDoc([{ q: "יש משלוח?", a: "כן, עד 5 ימי עסקים." }], "he").content;
    expect(he).toBe("שאלה: יש משלוח?\nתשובה: כן, עד 5 ימי עסקים.");
    expect(faqDoc([{ q: "Do you ship?", a: "Yes." }], "en").content).toBe("Q: Do you ship?\nA: Yes.");
    const b = { voice: "חם ואישי", vocabulary: ["מפה", "פלייסמט"] };
    expect(brandDoc(b, "he").content).toBe("קול: חם ואישי\nאוצר מילים: מפה, פלייסמט");
    expect(brandDoc(b, "he").content).not.toMatch(/[A-Za-z]/);
    expect(brandDoc(b, "en").content).toBe("voice: חם ואישי\nvocabulary: מפה, פלייסמט");
  });
});

// Omer, via the Supervisor, 2026-11-25: onboarding sets the workspace's language from the business's own site, so
// Tenant.defaultLocale is a choice, not the column's "en" default.
import { declaredSiteLanguage, adoptSiteLanguage } from "../services/onboarding-discover/learn";
describe("★ onboarding takes the workspace's language from the site", () => {
  it("only a language the site declares: lang he/iw/en, or dir=rtl; nothing declared is null", () => {
    expect(declaredSiteLanguage('<html lang="he-IL">')).toBe("he");
    expect(declaredSiteLanguage("<html lang=iw>")).toBe("he");
    expect(declaredSiteLanguage('<html dir="rtl">')).toBe("he");
    expect(declaredSiteLanguage('<html lang="en">')).toBe("en");
    expect(declaredSiteLanguage('<html lang="fr">')).toBeNull();
    expect(declaredSiteLanguage("<html>")).toBeNull();
  });
  it("★ a Hebrew site sets an onboarding workspace from en to he; an active workspace is never changed", async () => {
    H.tenants = [{ id: "t1", status: "PENDING_ONBOARDING", defaultLocale: "en" }, { id: "t2", status: "ACTIVE", defaultLocale: "en" }];
    expect(await adoptSiteLanguage("t1", '<html lang="he">')).toBe("he");
    expect(H.tenants[0].defaultLocale).toBe("he");
    expect(await adoptSiteLanguage("t2", '<html lang="he">')).toBeNull();
    expect(H.tenants[1].defaultLocale).toBe("en");
  });
  it("no declared language: nothing written", async () => {
    H.tenants = [{ id: "t1", status: "PENDING_ONBOARDING", defaultLocale: "en" }];
    expect(await adoptSiteLanguage("t1", "<html><body>שלום</body></html>")).toBeNull();
    expect(H.tenants[0].defaultLocale).toBe("en");
  });
});

import { siteDeclaredLanguage } from "../services/onboarding-discover/learned";
describe("★ the confirm step keeps the site's declared language", () => {
  it("the scan stores what the site declares (siteLang) beside the language it wrote in", async () => {
    H.tenants = [{ id: "T", status: "PENDING_ONBOARDING", defaultLocale: "en" }];
    await learnStages({ ai })(ctx({ pages: PAGES.map((p: any, i: number) => (i === 0 ? { ...p, html: '<html lang="he" dir="rtl"><body>x</body></html>' } : p)) }).ctx as any);
    expect(H.disc.knowledge.structured.siteLang).toBe("he");
    expect(H.tenants[0].defaultLocale).toBe("he");
    expect(await siteDeclaredLanguage("T")).toBe("he");
  });
  it("nothing declared: null, so the confirm step's own locale stands", async () => {
    await learnStages({ ai })(ctx({ pages: PAGES.map((p: any, i: number) => (i === 0 ? { ...p, html: "<html><body>x</body></html>" } : p)) }).ctx as any);
    expect(H.disc.knowledge.structured.siteLang).toBeNull();
    expect(await siteDeclaredLanguage("T")).toBeNull();
  });
});

describe("2026-12-15: every relevant page, on the scan's tier", () => {
  const SIZE = { url: `${O}/size-guide`, kind: "page" as const, title: "מדריך מידות", html: "",
    text: "מדריך מידות\nP מתאימה למידות 34-38\nOS מתאימה למידות 36-42\nOS+ מתאימה למידות 40-46" };
  const GUIDES = { kind: "guides", guides: [{ title: "מדריך מידות", facts: ["OS: מידות 36-42", "OS+: מידות 40-46"], sourceUrl: SIZE.url }], batches: { total: 1, failed: 0 } };

  it("pages per kind are no longer a sample; products never go to the model", () => {
    const policies = Array.from({ length: 50 }, (_, n) => ({ url: `${O}/policies/p${n}`, kind: "policy", title: `P${n}`, text: "t", html: "" }));
    const faqs = Array.from({ length: 40 }, (_, n) => ({ url: `${O}/pages/faq-${n}`, kind: "faq", title: `F${n}`, text: "t", html: "" }));
    const products = Array.from({ length: 10 }, (_, n) => ({ url: `${O}/products/x${n}`, kind: "product", title: "Return policy shirt", text: "t", html: "" }));
    const pages = [PAGES[0], ...policies, ...faqs, ...products] as any;
    expect(pagesFor("policies", pages)).toHaveLength(KIND_PAGE_CAPS.policies);
    expect(pagesFor("faq", pages)).toHaveLength(KIND_PAGE_CAPS.faq);
    expect(KIND_PAGE_CAPS.policies).toBeGreaterThanOrEqual(40);
    for (const k of ["policies", "faq", "profile", "brand"] as const) expect(pagesFor(k, pages).some((p) => p.url.includes("/products/"))).toBe(false);
  });

  it("every kind's call is sent before the first is handled; each is still announced and written in turn", async () => {
    const { ctx: c } = ctx();
    await learnStages({ ai })(c as any);
    expect(H.aiCalls.slice(0, 4).map((x) => x.body?.kind)).toEqual(["policies", "faq", "profile", "brand"]);
  });

  it("★ a guide's facts come first, the page's own words stay below them; its events are its own", async () => {
    H.extract.guides = GUIDES;
    const { ctx: c, events } = ctx({ pages: [...PAGES, SIZE] });
    await learnStages({ ai })(c as any);
    const call = H.aiCalls.find((x) => x.body?.kind === "guides");
    expect(call.body.pages.map((p: any) => p.url)).toEqual([SIZE.url]);
    const doc = H.docs.find((d) => d.metadata.dedupeKey === "page:/size-guide");
    expect(doc.content.indexOf("- OS+: מידות 40-46")).toBeGreaterThan(-1);
    expect(doc.content.indexOf("- OS+: מידות 40-46")).toBeLessThan(doc.content.indexOf("OS+ מתאימה למידות 40-46"));
    expect(doc.sourceUrl).toBe(SIZE.url);
    // The setup screen would call an extract.* event of an unknown kind "policies": the guides use their own keys.
    expect(events.filter((e) => e.params?.kind === "guides").map((e) => e.key)).toEqual(["guides.reading"]);
    expect(events.find((e) => e.key === "guides.found")).toMatchObject({ params: { count: 1 } });
  });

  it("the guides call failing still writes each page's own words, and the scan goes on", async () => {
    H.extract.guides = "down";
    const { ctx: c, events } = ctx({ pages: [...PAGES, SIZE] });
    await learnStages({ ai })(c as any);
    expect(H.docs.find((d) => d.metadata.dedupeKey === "page:/size-guide").content).toContain("OS+ מתאימה למידות 40-46");
    expect(events.find((e) => e.key === "guides.failed")).toMatchObject({ kind: "warn", params: { kind: "guides", status: 502 } });
    expect(events.at(-1).key).toBe("integrations.suggested");
  });

  it("a kind some of whose calls failed keeps what the rest found, and says so", async () => {
    H.extract.faq = { ...FAQ, batches: { total: 3, failed: 1 } };
    const { ctx: c, events } = ctx();
    await learnStages({ ai })(c as any);
    expect(events.find((e) => e.key === "extract.partial")).toMatchObject({ kind: "warn", params: { kind: "faq", failed: 1, of: 3 } });
    expect(H.docs.some((d) => d.metadata.dedupeKey === "faq")).toBe(true);
  });

  it("no page left over: no guides call at all", async () => {
    const { ctx: c } = ctx();
    await learnStages({ ai })(c as any);
    expect(H.aiCalls.some((x) => x.body?.kind === "guides")).toBe(false);
  });
});

describe("★ 2026-12-15: a person's edit, the store's details, and the rescan", () => {
  it("a document a person edited is never written over, on any run", async () => {
    H.kbs = [{ id: "kbw", tenantId: "T", name: "Website knowledge", description: (await import("../services/onboarding-discover/learn")).WEBSITE_KB_MARKER }];
    H.docs = [{ id: "dfaq", tenantId: "T", knowledgeBaseId: "kbw", content: "my own answer", metadata: { dedupeKey: "faq", manualEdit: true } }];
    const { ctx: c, events } = ctx();
    await learnStages({ ai })(c as any);
    expect(H.docs.find((d) => d.id === "dfaq").content).toBe("my own answer");
    expect(H.aiCalls.some((x) => x.method === "PUT" && x.path.endsWith("/dfaq"))).toBe(false);
    expect(events.find((e) => e.key === "knowledge.kept_edited")?.params).toEqual({ key: "faq" });
  });

  it("a connected Woo store's address and currency become one document; no store, none", async () => {
    H.store = { platform: "woocommerce", address: "הרצל 1", address2: null, city: "תל אביב", postcode: "6100000", country: "IL", currency: "ILS" };
    await learnStages({ ai })(ctx({ harvest: { ...FEED, platform: "woocommerce" } }).ctx as any);
    expect(H.docs.find((d) => d.metadata.dedupeKey === "store:details")).toMatchObject({ title: "פרטי החנות", content: "כתובת החנות: הרצל 1, 6100000 תל אביב, IL\nמטבע: ILS" });
    H.docs = []; H.store = null;
    await learnStages({ ai })(ctx({ harvest: { ...FEED, platform: "woocommerce" } }).ctx as any);
    expect(H.docs.some((d) => d.metadata.dedupeKey === "store:details")).toBe(false);
  });

  const older = () => [
    // An older scan's page document at the same address (slash and case differ): retired.
    { id: "old1", tenantId: "T", knowledgeBaseId: "kb-old", title: "Refunds (old)", status: "ready", metadata: { origin: "onboarding", sourceType: "url", sourceUrl: "https://SHOP.example/policies/refund-policy/" } },
    // The same, but a person corrected it: kept.
    { id: "old2", tenantId: "T", knowledgeBaseId: "kb-old", title: "Refunds (edited)", status: "ready", metadata: { origin: "onboarding", sourceType: "url", sourceUrl: `${O}/policies/refund-policy`, manualEdit: true } },
    // A topic summary, not a page: kept.
    { id: "old3", tenantId: "T", knowledgeBaseId: "kb-old", title: "Policies", status: "ready", metadata: { origin: "onboarding", sourceType: "onboarding_scan", sourceUrl: `${O}/policies/refund-policy` } },
    // A page the new run did not write: kept.
    { id: "old4", tenantId: "T", knowledgeBaseId: "kb-old", title: "Blog", status: "ready", metadata: { origin: "onboarding", sourceType: "url", sourceUrl: `${O}/blog` } },
    // A person's own document: kept.
    { id: "mine", tenantId: "T", knowledgeBaseId: "kb-old", title: "Mine", status: "ready", metadata: null, sourceUrl: `${O}/policies/refund-policy` },
  ];

  it("a rescan retires (soft) only the older scan's page document the new one holds, and never creates a channel", async () => {
    H.docs = older();
    await learnStages({ ai })(ctx({ mode: "rescan" }).ctx as any);
    expect(H.docs.filter((d) => d.status === "archived").map((d) => d.id)).toEqual(["old1"]);
    expect(H.docs.find((d) => d.id === "old1").metadata.retired).toEqual({ reason: "superseded_by_website_scan", supersededBy: "policy:returns" });
    expect(H.docs.some((d) => d.id === "old1")).toBe(true); // never deleted
    expect(H.aiCalls.some((x) => x.path === "/api/ai-assist/widget-prefill")).toBe(false);
    expect(H.jobPlan.retire).toEqual([expect.objectContaining({ id: "old1", supersededBy: "policy:returns" })]);
  });

  it("a dry run writes nothing and lists what it would write and retire", async () => {
    H.docs = older();
    const disc = JSON.stringify(H.disc);
    await learnStages({ ai })(ctx({ mode: "rescan", dryRun: true }).ctx as any);
    expect(H.aiCalls.filter((x) => x.method !== "GET" && x.path !== "/api/ai-assist/onboarding-extract")).toEqual([]);
    expect(H.kbs).toEqual([]);
    expect(H.docs.every((d) => d.status === "ready")).toBe(true);
    expect(JSON.stringify(H.disc)).toBe(disc);
    expect(H.jobPlan.write.map((w: any) => [w.key, w.action])).toEqual(expect.arrayContaining([["policy:returns", "create"], ["faq", "create"]]));
    expect(H.jobPlan.write.every((w: any) => w.chars > 0)).toBe(true);
    expect(H.jobPlan.retire.map((r: any) => r.id)).toEqual(["old1"]);
  });
});

describe("★ the gap panel saves into a row a blocked scan left bare (2026-12-15)", () => {
  it("a pasted policy and a contact edit work on a row with nothing learned (never NOT_LEARNED)", async () => {
    H.disc = { tenantId: "T", websiteDomain: O, job: { status: "PARTIAL" }, brand: null, business: null, knowledge: null, communication: null, technology: null, recommendation: null };
    H.extract.policies = { kind: "policies", policies: [{ kind: "shipping", summary: "3 ימים", terms: {}, sourceUrl: "pasted" }] };
    const v: any = await editLearned("T", { section: "policies", id: "shipping", value: { text: "משלוח תוך 3 ימי עסקים" } }, ai);
    expect(v.policies.map((p: any) => p.id)).toEqual(["shipping"]);
    const c: any = await editLearned("T", { section: "contact", value: { phones: ["03-1234567"] } }, ai);
    expect(c.contact.phones).toEqual(["03-1234567"]);
  });
});
