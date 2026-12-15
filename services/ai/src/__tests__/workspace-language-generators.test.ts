/**
 * After-close text is in the business's language, and a brief that knows nothing is not shown (2026-12-14: on GOTCHA
 * Demo, a Hebrew business on an "en" system locale, the card summary and the customer brief came out English, and the
 * brief said only that there were no prior conversations).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({
  lang: "he" as "he" | "en",
  sent: [] as any[],
  reply: "",
  briefRows: [] as any[],
  briefWhere: null as any,
  deleted: [] as any[],
  upserts: 0,
  bundle: null as any,
}));

vi.mock("@chatcenter/shared", () => ({
  prisma: {
    message: { findMany: vi.fn(async () => [{ direction: "INBOUND", body: "מה הסטטוס של הזמנה 1002?", senderName: null, messageType: "text", createdAt: new Date() }]) },
    callAnalysis: { findUnique: vi.fn(async () => null) },
    customerBrief: {
      findFirst: vi.fn(async (q: any) => { h.briefWhere = q.where; return h.briefRows[0] ?? null; }),
      deleteMany: vi.fn(async (q: any) => { h.deleted.push(q.where); return { count: 1 }; }),
      upsert: vi.fn(async (q: any) => { h.upserts++; return { ...q.create, id: "b1", generatedAt: new Date() }; }),
    },
    conversation: { findUnique: vi.fn(async () => ({ channel: "WEBCHAT", customerExternalId: "sess_x", customerName: null })), findMany: vi.fn(async () => []) },
    contact: { findFirst: vi.fn(async () => ({ id: "k1" })) },
  },
  readDurableSetting: vi.fn(async () => null),
  parseBusinessHours: () => null,
}));
vi.mock("../services/business-language", () => ({ businessLanguage: vi.fn(async () => h.lang) }));
vi.mock("../services/ai.service", () => ({
  getDefaultModel: () => "test-model",
  generateResponse: vi.fn(async (req: any) => { h.sent.push(req); return { content: h.reply }; }),
}));
vi.mock("../services/memory/customer-context.service", () => ({ loadCustomerContext: vi.fn(async () => h.bundle) }));
vi.mock("../services/customer-commerce-facts.service", () => ({
  loadCustomerCommerceFacts: vi.fn(async () => null),
  renderCommerceFactsForPrompt: () => [],
}));

import { summarizePostConversation } from "../services/post-conversation-summarizer.service";
import { getCustomerBrief, refreshCustomerBriefFromConversation, isEmptyBrief } from "../services/customer-brief.service";

const bundle = (over: Record<string, unknown> = {}) => ({
  personId: "p1", crmContactId: null, crmObjectKind: null, vendor: null,
  recent_summaries: [{ channel: "WEBCHAT", isCurrentConversation: true, summary: "x" }],
  sibling_conversation_ids: ["c1"],
  recent_crm_notes: [], open_issues: [], sentiment_trend: [],
  ...over,
});

beforeEach(() => {
  h.lang = "he"; h.sent = []; h.reply = ""; h.briefRows = []; h.briefWhere = null; h.deleted = []; h.upserts = 0;
  h.bundle = bundle();
});

describe("the summary's language", () => {
  it("★ a Hebrew business on an 'en' system locale gets a Hebrew summary", async () => {
    h.reply = JSON.stringify({ summary: "הלקוח שאל על הזמנה 1002." });
    await summarizePostConversation({ tenantId: "t1", conversationId: "c1", channel: "chat", locale: "en" });
    expect(h.sent[0].messages[0].content).toContain("LANGUAGE - write ALL human-facing text in: he");
  });
  it("an English business stays English", async () => {
    h.lang = "en";
    h.reply = JSON.stringify({ summary: "Asked about order 1002." });
    await summarizePostConversation({ tenantId: "t1", conversationId: "c1", channel: "chat", locale: "he" });
    expect(h.sent[0].messages[0].content).not.toContain("LANGUAGE - write ALL human-facing text in:");
  });
});

describe("the customer brief", () => {
  it("★ is read and written in the business's language, whatever the reader asks for", async () => {
    await getCustomerBrief({ tenantId: "t1", hints: { contactId: "k1" } as any, locale: "en" });
    expect(h.briefWhere.locale).toBe("he");
  });

  it("★ nothing known about the person: no model call, no brief, and an old placeholder row is removed", async () => {
    const out = await refreshCustomerBriefFromConversation({ tenantId: "t1", conversationId: "c1", locale: "en" });
    expect(out).toBeNull();
    expect(h.sent).toHaveLength(0);
    expect(h.upserts).toBe(0);
    expect(h.deleted).toHaveLength(1);
  });

  it("CRM notes alone are history: the brief is written", async () => {
    h.bundle = bundle({ recent_crm_notes: [{ body: "ביקשה הצעת מחיר", createdAt: "2026-12-01T10:00:00Z" }] });
    h.reply = JSON.stringify({ brief: "ביקשה הצעת מחיר בעבר." });
    expect((await refreshCustomerBriefFromConversation({ tenantId: "t1", conversationId: "c1" }))?.brief).toBe("ביקשה הצעת מחיר בעבר.");
  });

  it("history known: one call in Hebrew; an empty answer stores nothing", async () => {
    h.bundle = bundle({ recent_summaries: [{ channel: "WHATSAPP", isCurrentConversation: false, summary: "קנתה כיסא", occurredAt: "2026-12-01T10:00:00Z" }], sibling_conversation_ids: ["c0", "c1"] });
    h.reply = JSON.stringify({ brief: "" });
    expect(await refreshCustomerBriefFromConversation({ tenantId: "t1", conversationId: "c1" })).toBeNull();
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].messages[0].content).toContain("WRITE EVERY STRING IN HEBREW");
    expect(h.upserts).toBe(0);
    h.reply = JSON.stringify({ brief: "לקוחה חוזרת שקנתה כיסא." });
    const out = await refreshCustomerBriefFromConversation({ tenantId: "t1", conversationId: "c1" });
    expect(out?.brief).toBe("לקוחה חוזרת שקנתה כיסא.");
    expect(h.upserts).toBe(1);
  });

  it("an old placeholder row is not shown", async () => {
    expect(isEmptyBrief("New customer with no recorded prior interactions.")).toBe(true);
    expect(isEmptyBrief("לקוח חדש - אין אינטראקציות קודמות מתועדות.")).toBe(true);
    expect(isEmptyBrief("  ")).toBe(true);
    expect(isEmptyBrief("לקוחה חוזרת שקנתה כיסא.")).toBe(false);
    h.briefRows = [{ id: "b0", identityKey: "contact:k1", brief: "New customer with no recorded prior interactions.", locale: "he", generatedAt: new Date() }];
    expect(await getCustomerBrief({ tenantId: "t1", hints: { contactId: "k1" } as any })).toBeNull();
  });
});
