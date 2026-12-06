/**
 * ★ Why the AI did not know (knowledge-gap-reason.service.ts):
 *   - a pending import candidate for the question: in_import_not_approved, with its id
 *   - a person answered it in live conversations: answered_by_person_not_learned, with N
 *   - the AI's own replies, the app's away message and a test conversation never count as a person
 *   - a page the site scan read, not in knowledge, whose address names the topic: on_site_not_scanned
 *   - none of these: nowhere
 *   - precedence: import, then person, then site, then nowhere
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("bullmq", () => ({ Queue: class { add = vi.fn(); }, Worker: class {}, Job: class {} }));
vi.mock("ioredis", () => ({ default: class { on = vi.fn(); quit = vi.fn(); async get() { return null; } async set() { return "OK"; } } }));

import {
  decideGapReason,
  loadGapEvidence,
  gapReasonsFor,
  __clearGapReasonCache,
  contentTokens,
  questionMatch,
  urlMatch,
  type GapEvidence,
  type GapReasonDb,
} from "../services/knowledge-gap-reason.service";

const EMPTY: GapEvidence = { pendingCandidates: [], personAnswered: [], unscannedPages: [] };
const CANDIDATE = { id: "cand_1", question: "How long does shipping take to Eilat?", topic: "Shipping" };
const PERSON = { customer: "hi, how long does shipping to eilat usually take?" };
const PAGE = "https://shop.example.com/pages/shipping-eilat";

describe("decideGapReason: each reason", () => {
  const Q = "how long does shipping to Eilat take";

  it("a pending import candidate: in_import_not_approved, naming the candidate", () => {
    expect(decideGapReason(Q, { ...EMPTY, pendingCandidates: [CANDIDATE] })).toEqual({
      reason: "in_import_not_approved",
      reasonDetail: { candidateId: "cand_1", topic: "Shipping" },
    });
  });

  it("a person answered it: answered_by_person_not_learned, counting the answers", () => {
    const r = decideGapReason(Q, {
      ...EMPTY,
      personAnswered: [PERSON, { customer: "shipping to eilat, how long?" }, { customer: "do you sell gift cards" }],
    });
    expect(r).toEqual({ reason: "answered_by_person_not_learned", reasonDetail: { count: 2 } });
  });

  it("a read page not in knowledge names the topic: on_site_not_scanned, with the page", () => {
    expect(decideGapReason(Q, { ...EMPTY, unscannedPages: ["https://shop.example.com/pages/about", PAGE] })).toEqual({
      reason: "on_site_not_scanned",
      reasonDetail: { url: PAGE },
    });
  });

  it("none of them: nowhere", () => {
    expect(decideGapReason(Q, {
      pendingCandidates: [{ id: "c2", question: "Do you sell gift cards?", topic: null }],
      personAnswered: [{ customer: "is the store open on saturday" }],
      unscannedPages: ["https://shop.example.com/pages/about-us"],
    })).toEqual({ reason: "nowhere", reasonDetail: null });
  });

  it("an unrelated candidate sharing one word is not a match", () => {
    const r = decideGapReason("how long does shipping to Eilat take", {
      ...EMPTY,
      pendingCandidates: [{ id: "c3", question: "Is shipping free over 300?", topic: "Shipping" }],
    });
    expect(r?.reason).toBe("nowhere");
  });

  it("Hebrew: a word matches with its prefix letter and its plural", () => {
    const r = decideGapReason("כמה זמן לוקח משלוח לאילת?", {
      ...EMPTY,
      pendingCandidates: [{ id: "he1", question: "תוך כמה זמן מגיעים המשלוחים באילת", topic: "משלוחים" }],
    });
    expect(r).toEqual({ reason: "in_import_not_approved", reasonDetail: { candidateId: "he1", topic: "משלוחים" } });
  });

  it("Hebrew slugs in a page address are decoded before matching", () => {
    const url = `https://shop.example.co.il/pages/${encodeURIComponent("מדיניות-משלוחים")}`;
    expect(urlMatch(contentTokens("איך עובדים המשלוחים?"), url)).toBe(true);
  });

  it("a page address made only of shop words names no topic", () => {
    expect(urlMatch(contentTokens("which products are on sale"), "https://shop.example.com/products/")).toBe(false);
  });

  it("the overlap is the share of the QUESTION's words, so a long message containing it matches", () => {
    const long = "hello there, I ordered last week and wanted to ask how long shipping to eilat takes, thanks so much";
    expect(questionMatch(contentTokens("shipping to eilat how long"), contentTokens(long))).toBeGreaterThan(0);
  });
});

describe("decideGapReason: precedence", () => {
  const Q = "how long does shipping to Eilat take";
  const ALL: GapEvidence = { pendingCandidates: [CANDIDATE], personAnswered: [PERSON], unscannedPages: [PAGE] };

  it("all three apply: the pending import wins", () => {
    expect(decideGapReason(Q, ALL)?.reason).toBe("in_import_not_approved");
  });
  it("person and site apply: the person's answers win", () => {
    expect(decideGapReason(Q, { ...ALL, pendingCandidates: [] })).toEqual({ reason: "answered_by_person_not_learned", reasonDetail: { count: 1 } });
  });
  it("only the site: on_site_not_scanned", () => {
    expect(decideGapReason(Q, { ...ALL, pendingCandidates: [], personAnswered: [] })?.reason).toBe("on_site_not_scanned");
  });
  it("the best-matching candidate is the one named", () => {
    const r = decideGapReason(Q, {
      ...EMPTY,
      pendingCandidates: [
        { id: "weak", question: "Shipping to Eilat and Haifa prices and returns policy details", topic: null },
        { id: "strong", question: "How long does shipping to Eilat take?", topic: null },
      ],
    });
    expect(r?.reasonDetail).toEqual({ candidateId: "strong", topic: null });
  });
});

// ── reading the evidence ──

const T0 = new Date("2026-11-20T10:00:00Z");
const at = (min: number) => new Date(T0.getTime() + min * 60_000);
const msg = (conversationId: string, direction: "INBOUND" | "OUTBOUND", body: string, min: number, extra: Record<string, unknown> = {}) => ({
  conversationId, direction, body, createdAt: at(min), origin: "LIVE", senderName: null, metadata: null, broadcastId: null, messageType: "text", ...extra,
});

function fakeDb(o: { candidates?: any[]; messages?: any[]; crawl?: unknown; docs?: any[] }) {
  const calls: Record<string, any[]> = { candidate: [], message: [], doc: [] };
  const db = {
    knowledgeCandidate: { findMany: async (a: any) => { calls.candidate.push(a); return (o.candidates ?? []).filter((c) => c.status === a.where.status); } },
    message: { findMany: async (a: any) => { calls.message.push(a); return o.messages ?? []; } },
    businessDiscovery: { findUnique: async () => (o.crawl === undefined ? null : { crawl: o.crawl }) },
    knowledgeDocument: { findMany: async (a: any) => { calls.doc.push(a); return o.docs ?? []; } },
  } as unknown as GapReasonDb;
  return { db, calls };
}

describe("loadGapEvidence", () => {
  it("only PENDING candidates, in this tenant", async () => {
    const { db, calls } = fakeDb({
      candidates: [
        { id: "p", question: "q1", topic: "t", status: "PENDING" },
        { id: "a", question: "q2", topic: "t", status: "APPROVED" },
      ],
    });
    const e = await loadGapEvidence("T1", db, T0);
    expect(e.pendingCandidates.map((c) => c.id)).toEqual(["p"]);
    expect(calls.candidate[0].where).toEqual({ tenantId: "T1", status: "PENDING" });
  });

  it("a person is an inbox email or a phone echo; the AI, the app's away message and a template are not", async () => {
    const { db, calls } = fakeDb({
      messages: [
        // a person in the inbox
        msg("c1", "INBOUND", "how long does shipping to eilat take", 0),
        msg("c1", "OUTBOUND", "about three days", 5, { senderName: "dana@shop.example.com" }),
        // the owner on the phone (Coexistence echo)
        msg("c2", "INBOUND", "shipping to eilat how long", 0),
        msg("c2", "OUTBOUND", "2-3 days", 7, { metadata: { source: "whatsapp_business_app" } }),
        // the AI
        msg("c3", "INBOUND", "shipping to eilat how long?", 0),
        msg("c3", "OUTBOUND", "I will check with the team", 1, { senderName: "AI Bot" }),
        // the WhatsApp Business app's away message
        msg("c4", "INBOUND", "how long is shipping to eilat", 0),
        msg("c4", "OUTBOUND", "We are closed now", 9, { metadata: { source: "whatsapp_business_app_auto" } }),
      ],
    });
    const e = await loadGapEvidence("T1", db, T0);
    expect(e.personAnswered).toHaveLength(2);
    expect(decideGapReason("how long does shipping to Eilat take", e)).toEqual({ reason: "answered_by_person_not_learned", reasonDetail: { count: 2 } });
    // live only, this tenant, test conversations left out
    const where = calls.message[0].where;
    expect(where).toMatchObject({ tenantId: "T1", origin: "LIVE" });
    expect(where.conversation.is.isTest).toBe(false);
  });

  it("site pages: read by the scan and not the source of any knowledge document", async () => {
    const { db } = fakeDb({
      crawl: { requested: 3, pagesRead: 3, distinctTextPages: 3, coverage: ["https://shop.example.com/", "https://shop.example.com/pages/returns/", PAGE] },
      docs: [{ sourceUrl: "https://www.shop.example.com/pages/returns" }],
    });
    const e = await loadGapEvidence("T1", db, T0);
    expect(e.unscannedPages).toEqual(["https://shop.example.com/", PAGE]);
  });

  it("no scan ever ran: no pages, and knowledge is not even read", async () => {
    const { db, calls } = fakeDb({});
    const e = await loadGapEvidence("T1", db, T0);
    expect(e.unscannedPages).toEqual([]);
    expect(calls.doc).toHaveLength(0);
  });

  it("one unreadable source does not hide the others", async () => {
    const { db } = fakeDb({ candidates: [{ ...CANDIDATE, status: "PENDING" }] });
    (db as any).message.findMany = async () => { throw new Error("db down"); };
    const e = await loadGapEvidence("T1", db, T0);
    expect(e.pendingCandidates).toHaveLength(1);
    expect(e.personAnswered).toEqual([]);
    expect(e.incomplete).toBe(true);
    // A found reason still stands; "nowhere" is not claimed on a partial read.
    expect(decideGapReason("how long does shipping to Eilat take", e)?.reason).toBe("in_import_not_approved");
    expect(decideGapReason("do you sell gift cards", e)).toBeNull();
  });
});

describe("gapReasonsFor", () => {
  beforeEach(() => __clearGapReasonCache());

  it("reads the evidence once per tenant and reuses it within the cache window", async () => {
    const { db, calls } = fakeDb({ candidates: [{ ...CANDIDATE, status: "PENDING" }] });
    const a = await gapReasonsFor("T1", [{ id: "q1", question: "how long does shipping to Eilat take" }, { id: "q2", question: "gift cards?" }], db, T0);
    expect(a.get("q1")?.reason).toBe("in_import_not_approved");
    expect(a.get("q2")?.reason).toBe("nowhere");
    expect(a.get("q1")?.reasonDetail).toEqual({ candidateId: "cand_1", topic: "Shipping" });
    await gapReasonsFor("T1", [{ id: "q1", question: "x" }], db, at(1));
    expect(calls.candidate).toHaveLength(1);
    await gapReasonsFor("T1", [{ id: "q1", question: "x" }], db, at(10));
    expect(calls.candidate).toHaveLength(2);
  });

  it("no questions: nothing is read", async () => {
    const { db, calls } = fakeDb({});
    expect((await gapReasonsFor("T1", [], db, T0)).size).toBe(0);
    expect(calls.candidate).toHaveLength(0);
  });
});
