/**
 * Everything generated into a business's knowledge is in the business's language (Omer 2026-11-25), resolved once:
 * its own text first, then Tenant.defaultLocale. Per generator: a Hebrew business gets Hebrew, an English one English.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const DB = vi.hoisted(() => ({ profile: null as any, docs: [] as string[], questions: [] as string[], locale: "en" as string | null }));
vi.mock("@chatcenter/shared", async (orig) => ({
  ...((await orig()) as any),
  prisma: {
    businessProfile: { findUnique: async () => DB.profile },
    knowledgeDocument: { findMany: async () => DB.docs.map((content) => ({ content })) },
    knowledgeCandidate: { findMany: async () => DB.questions.map((question) => ({ question })) },
    tenant: { findUnique: async () => ({ defaultLocale: DB.locale }) },
  },
}));

import { businessLanguage, majorityLanguage, clearBusinessLanguageCache, textLanguage, localeLanguage, CACHE_MS, type BusinessLanguageSource } from "../services/business-language";
import { tenantPromptLanguage } from "../services/historical-intelligence/stage-utils";
import { generateIdentityBlock } from "../services/agent-config-generator";
import { buildQuestionsPrompt, buildJudgePrompt, computeScore, type ReadinessContext } from "../services/agent-readiness.service";

const HE_DOC = "איך מזמינים מפה בהתאמה אישית? שולחים לנו את המידות של השולחן ואנחנו מכינים מפה מ-PVC עמיד, עם הדפס לבחירה. ".repeat(3);
const EN_DOC = "How do I order a custom tablecloth? Send us the table's measurements and we make a durable PVC cloth with a print of your choice. ".repeat(3);

beforeEach(() => { clearBusinessLanguageCache(); DB.profile = null; DB.docs = []; DB.questions = []; DB.locale = "en"; });

describe("★ the business's language", () => {
  it("its own text decides, over the workspace's system language (Alea: Hebrew knowledge, an English workspace)", async () => {
    DB.docs = [HE_DOC];
    DB.locale = "en";
    expect(await businessLanguage("t1")).toBe("he");
    clearBusinessLanguageCache();
    DB.docs = [EN_DOC];
    DB.locale = "he";
    expect(await businessLanguage("t1")).toBe("en");
  });
  it("too little text: the workspace's system language; nothing at all: English", async () => {
    DB.profile = { organizationName: "אליה", businessDescription: null };
    DB.locale = "he";
    expect(await businessLanguage("t2")).toBe("he");
    clearBusinessLanguageCache();
    DB.locale = null;
    expect(await businessLanguage("t2")).toBe("en");
  });
  it("the customers' imported questions count, so a business with no knowledge yet is known", async () => {
    DB.questions = Array.from({ length: 12 }, () => "יש לכם משלוח עד הבית? כמה זמן זה לוקח?");
    expect(await businessLanguage("t3")).toBe("he");
  });
  it("cached per tenant for CACHE_MS; a failed read falls back to the workspace language and is not cached", async () => {
    let reads = 0;
    const src = (docs: string[], fail = false): BusinessLanguageSource => ({
      profile: async () => { reads++; if (fail) throw new Error("db down"); return null; },
      documents: async () => docs,
      questions: async () => [],
      defaultLocale: async () => "he",
    });
    expect(await businessLanguage("t4", src([EN_DOC]), 1000)).toBe("en");
    expect(await businessLanguage("t4", src([HE_DOC]), 1000 + CACHE_MS - 1)).toBe("en");
    expect(await businessLanguage("t4", src([HE_DOC]), 1000 + CACHE_MS)).toBe("he");
    expect(reads).toBe(2);
    expect(await businessLanguage("t5", src([], true))).toBe("he");
    expect(await businessLanguage("t5", src([EN_DOC]))).toBe("en");
  });
  it("★ a Hebrew business with an English catalogue is Hebrew (dev report: 2648 Hebrew letters to 3991 Latin)", async () => {
    const he = "אנחנו חנות קוסמטיקה טבעית, משלוחים לכל הארץ תוך שלושה ימי עסקים ";
    const en = "Velvet Matte Lipstick Rose Nude Glossy Lip Oil Cherry Silk Foundation Light ";
    DB.docs = [he.repeat(2), en.repeat(6)];
    DB.locale = "en";
    expect(await businessLanguage("t7")).toBe("he");
    clearBusinessLanguageCache();
    // An English business that names one Israeli city is still English.
    DB.docs = [EN_DOC + " We also deliver to תל אביב."];
    expect(await businessLanguage("t8")).toBe("en");
  });
  it("letters, not words: an English product name in a Hebrew text does not flip it", () => {
    expect(majorityLanguage(["המפה עשויה PVC ומגיעה עם הדפס של Disney"], 1)).toBe("he");
    expect(majorityLanguage(["short"])).toBeNull();
    expect(textLanguage("שירות לקוחות")).toBe("he");
    expect(textLanguage("Customer Support")).toBe("en");
  });
});

describe("★ the import stages (candidates, topics, brand voice) write in it", () => {
  it("Hebrew knowledge: Hebrew; English knowledge: English, whatever the workspace says", async () => {
    DB.docs = [HE_DOC];
    expect(await tenantPromptLanguage("t6")).toBe("Hebrew");
    clearBusinessLanguageCache();
    DB.docs = [EN_DOC];
    DB.locale = "he";
    expect(await tenantPromptLanguage("t6")).toBe("English");
  });
});

describe("★ the employee's identity", () => {
  const profile = { organizationName: "אליה", industry: "עיצוב הבית", businessDescription: "", businessPriority: "" };
  const dept = (name: string) => ({ id: "d", name, slaTarget: null, autoGreetingEnabled: false, autoRepliesEnabled: false, aiSuggestionsEnabled: false, escalateOnSlaBreach: false, autoCloseMinutes: null });
  it("a Hebrew business: Hebrew role, responsibility and guidelines, for a known and an unknown department", () => {
    const known = generateIdentityBlock(profile, dept("שירות לקוחות"), "he");
    expect(known.role).toBe("צוות שירות לקוחות");
    expect(known.responsibility).toBe("פתרון בעיות של לקוחות, מענה על שאלות ודאגה לשביעות רצון הלקוחות");
    const other = generateIdentityBlock(profile, dept("הזמנות מיוחדות"), "he");
    expect(other.responsibility).toBe("טיפול בכל הפניות והמשימות של הזמנות מיוחדות");
    for (const t of [known.role, known.responsibility, other.role, ...known.representationGuidelines]) expect(t).not.toMatch(/[A-Za-z]{3}/);
  });
  it("an English department in a Hebrew business is still the known kind, in Hebrew", () => {
    expect(generateIdentityBlock(profile, dept("Customer Support"), "he").role).toBe("צוות שירות לקוחות");
  });
  it("an English business: the English texts as before", () => {
    const en = generateIdentityBlock({ ...profile, organizationName: "Acme", industry: "retail" }, dept("Customer Support"), "en");
    expect(en.role).toBe("Customer Support Agent");
    expect(en.representationGuidelines[0]).toBe("Represent Acme professionally");
    expect(generateIdentityBlock(profile, dept("Billing"), "en").responsibility).toBe("Handle all billing related inquiries and tasks");
  });
  it("with no language given, the department's own name decides (the old 'Handle all שירות לקוחות' line)", () => {
    expect(generateIdentityBlock(profile, dept("שירות לקוחות")).responsibility).not.toMatch(/Handle/);
  });
});

describe("★ the readiness questions", () => {
  const ctx = (over: Partial<ReadinessContext> = {}): ReadinessContext => ({
    agentName: "נועה", role: "צוות שירות לקוחות", goal: "", successCriteria: "", companyOverview: "",
    organizationName: "אליה", industry: "עיצוב הבית", businessDescription: "מפות שולחן, פלייסמטים, טפטים ומדבקות מ-PVC",
    knowledgeDocs: [{ kb: "ידע", title: "איך מזמינים מפה בהתאמה אישית", snippet: "", content: "" }],
    knowledgeVersion: [], tools: [], knowledgeCount: 1, answered: [],
    realQuestions: ["אפשר מפה עגולה בקוטר 120?"], previousReport: null, ...over,
  });
  it("in the business's language, from its own knowledge and its real customers' questions, never another business's catalogue", () => {
    const p = buildQuestionsPrompt(ctx(), "he");
    expect(p).toContain("Write the questions in Hebrew");
    expect(p).toContain("- איך מזמינים מפה בהתאמה אישית");
    expect(p).toContain("- אפשר מפה עגולה בקוטר 120?");
    expect(p).toMatch(/Never ask about a product, material, service or standard that none of them mentions/);
    expect(buildQuestionsPrompt(ctx({ realQuestions: [], knowledgeDocs: [] }), "en")).toContain("Write the questions in English");
  });
  it("the judge says whether each question fits, in the business's language", () => {
    const j = buildJudgePrompt(ctx(), [{ id: "q_1", question: "איך מכבסים וילון פשתן?" }], "he");
    expect(j).toMatch(/fits: false only when the question is about a product, service or topic this business does not offer/);
    expect(j).toContain("one short sentence in Hebrew");
  });
  it("★ the score counts only the questions that fit (Alea: linen curtains and rug pads scored against her)", () => {
    const q = (coverage: "full" | "none", fits?: false) => ({ id: Math.random().toString(), question: "x", coverage, reason: "", gapType: "none" as const, ...(fits === false ? { fits } : {}) });
    const r = computeScore([q("full"), q("full"), q("none", false), q("none", false), q("none", false)]);
    expect(r.score).toBe(100);
    expect(r.totals).toEqual({ full: 2, partial: 0, none: 0, total: 2, offTopic: 3 });
    expect(computeScore([q("full"), q("none")]).score).toBe(50);
    expect(computeScore([q("full"), q("none")]).totals).toEqual({ full: 1, partial: 0, none: 1, total: 2 });
  });
});

describe("★ a stored locale, normalized (prod 2026-11-25: \"English\" and \"Hebrew\" in default_locale)", () => {
  it("codes, region codes and names; unknown words are null, never English", () => {
    for (const v of ["he", "he-IL", "iw", "Hebrew", "עברית"]) expect(localeLanguage(v)).toBe("he");
    for (const v of ["en", "en-US", "English", "אנגלית"]) expect(localeLanguage(v)).toBe("en");
    for (const v of ["", null, "French", "henna", "eng"]) expect(localeLanguage(v)).toBeNull();
  });
  it("a workspace stored as \"Hebrew\" with too little text of its own is Hebrew; an unknown word falls to English at the end", async () => {
    DB.locale = "Hebrew";
    expect(await businessLanguage("t9")).toBe("he");
    clearBusinessLanguageCache();
    DB.locale = "French";
    expect(await businessLanguage("t9")).toBe("en");
  });
});
