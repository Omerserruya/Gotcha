/**
 * A hidden conversation is never assigned (2026-11-23, prod: labelled auto_reply 0.77 by the two-minute pass after
 * routing had assigned it). A label that hides it takes back the automatic assignment, unless a person wrote in it.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const S = vi.hoisted(() => ({ rows: [] as any[], events: [] as any[], personMsgs: 0, filter: true as boolean, updates: [] as any[] }));
vi.mock("@chatcenter/shared", async (orig) => {
  const real: any = await orig();
  return {
    ...real,
    getInternalServiceKey: () => "k", readDurableSetting: async () => null, recordHandover: async () => undefined,
    publishEvent: async (e: any) => { S.events.push(e); },
    outgoingMessageQueue: { add: async () => undefined }, notificationsQueue: { add: async () => undefined },
    withHistoricalRecords: (fn: any) => fn(), replyWindowsFor: async () => new Map(),
    prisma: {
      conversation: {
        findFirst: async (a: any) => { const r = S.rows.find((x) => x.id === a.where.id && x.tenantId === a.where.tenantId); return r ? { ...r } : null; },
        updateMany: async (a: any) => {
          S.updates.push(a);
          const hit = S.rows.filter((r) => r.id === a.where.id && r.tenantId === a.where.tenantId && (!("relevanceOverriddenBy" in a.where) || r.relevanceOverriddenBy === a.where.relevanceOverriddenBy) && (!("assignedAgentId" in a.where) || r.assignedAgentId === a.where.assignedAgentId));
          for (const r of hit) Object.assign(r, a.data);
          return { count: hit.length };
        },
      },
      channelAccount: { findFirst: async () => ({ relevanceFilterEnabled: S.filter }) },
      message: { count: async (a: any) => (a.where.direction === "OUTBOUND" && a.where.OR ? S.personMsgs : 0) },
    },
  };
});
vi.mock("../lib/socket", () => ({ getIO: () => null }));
vi.mock("../lib/unread-state", () => ({ unreadStates: async () => new Map() }));
vi.mock("../services/message.service", () => ({ create: vi.fn() }));

import { setClassifiedRelevance } from "../services/conversation.service";

const row = (o: any = {}) => ({ id: "c1", tenantId: "T", channelAccountId: "ca1", relevanceCategory: "business", relevanceConfidence: 0.6, relevanceOverriddenBy: null, assignedAgentId: "u7", ...o });
beforeEach(() => { S.events = []; S.updates = []; S.personMsgs = 0; S.filter = true; });

describe("★ a hiding label takes back an automatic assignment", () => {
  it("auto_reply 0.77 after routing assigned it: unassigned, and the list is told", async () => {
    S.rows = [row()];
    await setClassifiedRelevance("T", "c1", { category: "auto_reply", confidence: 0.77, source: "model" });
    expect(S.rows[0].assignedAgentId).toBeNull();
    expect(S.updates.at(-1).where).toMatchObject({ assignedAgentId: "u7" });
    expect(S.events.some((e) => e.event === "conversation:updated" && e.data.assignedAgentId === null)).toBe(true);
  });
  it("a person already wrote in it: the assignment stays", async () => {
    S.rows = [row()]; S.personMsgs = 1;
    await setClassifiedRelevance("T", "c1", { category: "auto_reply", confidence: 0.77, source: "model" });
    expect(S.rows[0].assignedAgentId).toBe("u7");
  });
  it("not hidden (business, low confidence, or the filter off): the assignment stays", async () => {
    for (const [cat, conf, filter] of [["business", 0.95, true], ["auto_reply", 0.6, true], ["auto_reply", 0.9, false]] as const) {
      S.rows = [row()]; S.filter = filter;
      await setClassifiedRelevance("T", "c1", { category: cat, confidence: conf, source: "model" });
      expect(S.rows[0].assignedAgentId, `${cat} ${conf} ${filter}`).toBe("u7");
    }
  });
});
