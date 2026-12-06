/**
 * ★ Read results (item 6):
 *   - system_top_questions: topics from the close analysis of the period's conversations (the caller's
 *     visibility) and the unanswered questions (only for a caller who may read knowledge), ranked, as one
 *     read_result block with its source
 *   - the existing reads (conversations, customers, orders) return exactly their old output, and their
 *     old blocks, with a read_result block added after them
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const H = vi.hoisted(() => ({ intel: [] as any[], gaps: [] as any[], intelWhere: null as any, gapCalls: 0, old: {} as Record<string, any> }));

vi.mock("@chatcenter/shared", async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    readDurableSetting: async () => null,
    prisma: {
      conversationIntelligence: { findMany: async (a: any) => { H.intelWhere = a.where; return H.intel; } },
      unansweredQuestion: { findMany: async () => { H.gapCalls++; return H.gaps; } },
      tenantTool: { findMany: async () => [] },
    },
  };
});
vi.mock("../lib/private-numbers", async (importOriginal) => ({ ...(await importOriginal<any>()), privateNumbers: async () => [] }));
vi.mock("../services/assistant-query.service", async (importOriginal) => {
  const actual: any = await importOriginal();
  return { ...actual, queryConversations: async () => H.old.conversations };
});
vi.mock("../services/assistant-customers.service", () => ({ findCustomersResult: async () => H.old.customers }));
vi.mock("../services/assistant-commerce-query.service", async (importOriginal) => {
  const actual: any = await importOriginal();
  return { ...actual, queryOrders: async () => H.old.orders };
});

import { dispatchSystemToolCall } from "../services/system-tools.service";

const call = (name: string, args: any, extra: any = {}) => {
  let b = 0, s = 0;
  const nextId = (k: "b" | "s") => (k === "b" ? `b${++b}` : `s${++s}`);
  return dispatchSystemToolCall({ id: "tc1", function: { name, arguments: JSON.stringify(args) } }, { tenantId: "T", userId: "u1", locale: "en", viewer: { userId: "u1", role: "AGENT", departmentId: "d1" } as any, nextId, defaultPeriod: { from: "2026-11-01", to: "2026-11-07" }, ...extra });
};
const ci = (topics: string[], at: string, source = "close-analysis") => ({ topics, metadata: { source }, analyzedAt: new Date(at) });

beforeEach(() => {
  H.intel = []; H.gaps = []; H.intelWhere = null; H.gapCalls = 0;
  const list = { type: "record_list", id: "b1", title: "Conversations", sourceId: "s1", kind: "conversation", items: [{ id: "c1", title: "Noa", subtitle: "WhatsApp · Open", meta: "today", preview: "hi", deepLink: "/inbox?c=c1" }], total: 3, hasMore: true, deepLink: null, partial: null };
  const breakdown = { type: "breakdown", id: "b2", title: "By channel", sourceId: "s1", items: [{ key: "WHATSAPP", label: "WhatsApp", value: 2, share: 1 }], total: 2, unit: "count", currency: null, other: null, coverage: null, deepLink: null, partial: null };
  H.old = {
    conversations: { summary: { ok: true, cite: "s1", total: 3 }, blocks: [list, breakdown], source: { id: "s1", deepLink: "/inbox?status=open" } },
    customers: { summary: { ok: true, cite: "s1", found: 1 }, blocks: [{ type: "record_list", id: "b1", title: "Customers found", sourceId: "s1", kind: "customer", items: [{ id: "k1", title: "Noa", subtitle: "WhatsApp", meta: "1 open", deepLink: "/customers/k1" }], total: 1, hasMore: false, deepLink: null, partial: null }], source: { id: "s1", deepLink: null } },
    orders: { summary: { ok: true, cite: "s1", total: 5 }, blocks: [{ type: "chart", id: "b1", title: "Orders by day", sourceId: "s1", kind: "bar", x: { kind: "day", values: ["2026-11-01", "2026-11-02"] }, series: [{ key: "orders", label: "Orders", values: [2, 3] }], unit: "count", currency: null, highlight: [], deepLink: null, partial: null }], source: { id: "s1", deepLink: null } },
  };
});

describe("★ system_top_questions", () => {
  it("topics and unanswered questions, ranked, as one read_result block", async () => {
    H.intel = [ci(["Shipping time", "Returns"], "2026-11-05T10:00:00Z"), ci(["shipping time"], "2026-11-06T10:00:00Z"), ci(["ignored"], "2026-11-06T10:00:00Z", "heuristic")];
    H.gaps = [{ question: "Do you ship to Eilat?", askCount: 4, lastAskedAt: new Date("2026-11-04T09:00:00Z") }];
    const r = await call("system_top_questions", {}, { canReadKnowledge: true });
    const summary = JSON.parse(r.content);
    expect(summary).toMatchObject({ ok: true, cite: "s1", total: 3, analyzedConversations: 2 });
    expect(summary.questions).toEqual([
      { question: "Do you ship to Eilat?", times: 4, unanswered: true },
      { question: "Shipping time", times: 2, unanswered: false },
      { question: "Returns", times: 1, unanswered: false },
    ]);
    const [b] = r.artifacts!.blocks as any[];
    expect(b).toEqual({
      type: "read_result", id: "b1", sourceId: "s1", kind: "top_questions", title: "What customers ask most",
      columns: [
        { key: "question", label: "Question or topic", type: "text" },
        { key: "times", label: "Times", type: "number" },
        { key: "kind", label: "Kind", type: "text" },
        { key: "last", label: "Last", type: "date" },
      ],
      rows: [
        { cells: { question: "Do you ship to Eilat?", times: 4, kind: "Unanswered", last: "2026-11-04T09:00:00.000Z" }, linkPath: "/studio/knowledge?section=gaps" },
        { cells: { question: "Shipping time", times: 2, kind: "Topic", last: "2026-11-06T10:00:00.000Z" }, linkPath: "/analytics?tab=topics" },
        { cells: { question: "Returns", times: 1, kind: "Topic", last: "2026-11-05T10:00:00.000Z" }, linkPath: "/analytics?tab=topics" },
      ],
    });
    expect(r.artifacts!.source).toMatchObject({ id: "s1", kind: "questions", query: { tool: "top_questions", params: { from: "2026-11-01", to: "2026-11-07" } } });
    // The conversations are the caller's visible ones in the period.
    expect(JSON.stringify(H.intelWhere.conversation)).toContain("assignedAgentId");
    expect(H.intelWhere.conversation.createdAt).toBeTruthy();
  });

  it("no knowledge permission: no unanswered questions are read", async () => {
    H.intel = [ci(["Returns"], "2026-11-05T10:00:00Z")];
    H.gaps = [{ question: "secret gap", askCount: 9, lastAskedAt: new Date() }];
    const r = await call("system_top_questions", {});
    expect(H.gapCalls).toBe(0);
    expect((r.artifacts!.blocks[0] as any).rows.map((x: any) => x.cells.question)).toEqual(["Returns"]);
  });

  it("the limit, and moreLinkPath when there are more; nothing at all draws no card", async () => {
    H.intel = [ci(["a", "b", "c"], "2026-11-05T10:00:00Z")];
    const r = await call("system_top_questions", { limit: 2 });
    const b = r.artifacts!.blocks[0] as any;
    expect(b.rows).toHaveLength(2);
    expect(b.moreLinkPath).toBe("/analytics?tab=topics");
    H.intel = [];
    const none = await call("system_top_questions", {});
    expect(none.artifacts!.blocks).toEqual([]);
    expect(JSON.parse(none.content)).toMatchObject({ ok: true, total: 0 });
  });
});

describe("★ the existing reads keep their output, plus a read_result", () => {
  it("conversations (query and list): the same content and blocks, then the rows and the split as tables", async () => {
    for (const name of ["system_query_conversations", "system_list_conversations"]) {
      const r = await call(name, { groupBy: "channel" });
      expect(r.content).toBe(JSON.stringify(H.old.conversations.summary));
      const blocks = r.artifacts!.blocks as any[];
      expect(blocks.slice(0, 2)).toEqual(H.old.conversations.blocks);
      expect(blocks).toHaveLength(4);
      expect(blocks[2]).toEqual({
        type: "read_result", id: "b1", sourceId: "s1", kind: "conversations", title: "Conversations",
        columns: [{ key: "title", label: "Customer", type: "text" }, { key: "subtitle", label: "Where", type: "text" }, { key: "preview", label: "Last message", type: "text" }, { key: "meta", label: "When", type: "text" }],
        rows: [{ cells: { title: "Noa", subtitle: "WhatsApp · Open", preview: "hi", meta: "today" }, linkPath: "/inbox?c=c1" }],
        moreLinkPath: "/inbox?status=open",
      });
      expect(blocks[3]).toMatchObject({ type: "read_result", kind: "conversations", title: "By channel", columns: [{ key: "label", type: "text" }, { key: "value", type: "number" }], rows: [{ cells: { label: "WhatsApp", value: 2 } }] });
      expect(r.artifacts!.source).toBe(H.old.conversations.source);
    }
  });

  it("customers: the same content, the old list, then its table", async () => {
    const r = await call("system_find_customers", { queries: ["Noa"] });
    expect(r.content).toBe(JSON.stringify(H.old.customers.summary));
    const blocks = r.artifacts!.blocks as any[];
    expect(blocks[0]).toEqual(H.old.customers.blocks[0]);
    expect(blocks[1]).toMatchObject({ type: "read_result", kind: "customers", rows: [{ cells: { title: "Noa", subtitle: "WhatsApp", meta: "1 open" }, linkPath: "/customers/k1" }] });
    expect(blocks[1].moreLinkPath).toBeUndefined();
  });

  it("orders: the same content, the old chart, then the days as a table", async () => {
    const r = await call("system_query_orders", {}, { canReadCommerce: true });
    expect(r.content).toBe(JSON.stringify(H.old.orders.summary));
    const blocks = r.artifacts!.blocks as any[];
    expect(blocks[0]).toEqual(H.old.orders.blocks[0]);
    expect(blocks[1]).toEqual({
      type: "read_result", id: "b1", sourceId: "s1", kind: "orders", title: "Orders by day",
      columns: [{ key: "x", label: "Day", type: "date" }, { key: "orders", label: "Orders", type: "number" }],
      rows: [{ cells: { x: "2026-11-01", orders: 2 } }, { cells: { x: "2026-11-02", orders: 3 } }],
    });
  });
});
