/**
 * Quick replies after a narrowing question (2026-12-03, Omer, async parity for the web chat): 2 to 5 options, each
 * the store's own words of this turn, web chat only, an answer that ends with a question. Generic: no business's words.
 */
import { describe, it, expect } from "vitest";
import { cleanQuickReplies, groundedQuickReplies, inStoreWords, endsWithQuestion } from "../services/reply-engine/v3/quick-replies";
import { visitorQuickReplies } from "@chatcenter/shared";

const SRC = [
  { kind: "tool", ok: true, text: "woocommerce.list_categories ok [{\"name\":\"סניקרס\"},{\"name\":\"מגפיים\"},{\"name\":\"מוקסינים\"},{\"name\":\"סנדלים\"}]" },
  { kind: "knowledge", text: "נעלי ערב זמינות בהזמנה מיוחדת." },
];
const ASK = "איזה סגנון מתאים לך: סניקרס, מגפיים, מוקסינים או סנדלים?";
const go = (over: Partial<Parameters<typeof groundedQuickReplies>[0]>) =>
  groundedQuickReplies({ proposed: ["סניקרס", "מגפיים", "מוקסינים", "סנדלים"], reply: ASK, handoff: null, channel: "WEBCHAT", sources: SRC, storeNames: [], ...over });

describe("quick replies", () => {
  it("a narrowing question on a web chat, every option the store's words: sent", () => {
    expect(go({})).toEqual({ options: ["סניקרס", "מגפיים", "מוקסינים", "סנדלים"], why: "sent" });
    expect(go({ channel: "SHOPIFY_LIVE_CHAT" }).why).toBe("sent");
  });
  it("WhatsApp and Instagram get none", () => {
    expect(go({ channel: "WHATSAPP" })).toEqual({ options: [], why: "channel" });
    expect(go({ channel: "INSTAGRAM" }).options).toEqual([]);
  });
  it("one invented option and none go", () => {
    expect(go({ proposed: ["סניקרס", "מגפיים", "נעלי בית"] })).toEqual({ options: [], why: "not_store_words" });
  });
  it("knowledge is not the store's catalogue; a store category name is", () => {
    expect(go({ proposed: ["סניקרס", "נעלי ערב"] }).why).toBe("not_store_words");
    expect(go({ proposed: ["סניקרס", "נעלי ערב"], storeNames: ["נעלי ערב"] }).why).toBe("sent");
  });
  it("no question, a hand-over, fewer than two: none", () => {
    expect(go({ reply: "יש לנו סניקרס ומגפיים." }).why).toBe("no_question");
    expect(go({ handoff: "missing_fact: x" }).why).toBe("not_an_answer");
    expect(go({ proposed: ["סניקרס"] }).why).toBe("too_few");
    expect(go({ proposed: [] }).why).toBe("none_proposed");
  });
  it("at most five, trimmed, no repeats, at most 40 characters", () => {
    expect(cleanQuickReplies([" סניקרס ", "סניקרס", "", 7, "x".repeat(41), "מגפיים?"])).toEqual(["סניקרס", "מגפיים"]);
    const many = ["סניקרס", "מגפיים", "מוקסינים", "סנדלים", "סניקרס לבנים", "מגפיים גבוהים"];
    const src = [{ kind: "product", text: many.join(", ") }];
    expect(go({ proposed: many, sources: src }).options).toHaveLength(5);
  });
  it("a whole-word match: a short word inside a longer one is not the store's word", () => {
    expect(inStoreWords("גב", [{ kind: "product", text: "כיסא גבוה" }])).toBe(false);
    expect(inStoreWords("כיסא", [{ kind: "product", text: "כיסא גבוה" }])).toBe(true);
    expect(inStoreWords("סניקרס", [{ kind: "tool", ok: false, text: "x error סניקרס" }])).toBe(false);
  });
  it("a question at the end, an emoji after it allowed", () => {
    expect(endsWithQuestion("איזה צבע? 😊")).toBe(true);
    expect(endsWithQuestion("איזה צבע? יש לנו הכל.")).toBe(false);
  });
});

describe("what a visitor sees (shared visitorQuickReplies)", () => {
  it("only the bot's outbound message, re-checked", () => {
    expect(visitorQuickReplies("OUTBOUND", { source: "ai_bot", quickReplies: ["א", " ב ", "א", 3, "x".repeat(41)] })).toEqual({ quickReplies: ["א", "ב"] });
    expect(visitorQuickReplies("OUTBOUND", { source: "agent", quickReplies: ["א", "ב"] })).toEqual({});
    expect(visitorQuickReplies("INBOUND", { source: "ai_bot", quickReplies: ["א", "ב"] })).toEqual({});
    expect(visitorQuickReplies("OUTBOUND", { source: "ai_bot" })).toEqual({});
    expect(visitorQuickReplies("OUTBOUND", { source: "ai_bot", quickReplies: ["1", "2", "3", "4", "5", "6"] }).quickReplies).toHaveLength(5);
  });
});
