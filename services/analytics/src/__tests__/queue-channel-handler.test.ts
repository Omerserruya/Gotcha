/**
 * The channel handler (2026-11-29, Omer): Home's waiting number counts a handled account's waiting conversations in
 * its handler's queue only, for everyone, admins and owners included. No viewer (an internal caller): unchanged.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const H = vi.hoisted(() => ({ rows: [] as any[] }));

function ok(r: any, w: any): boolean {
  return Object.entries(w).every(([k, v]: [string, any]) => {
    if (k === "AND") return (v as any[]).every((x) => ok(r, x));
    if (k === "OR") return (v as any[]).some((x) => ok(r, x));
    if (k === "NOT") return !ok(r, v);
    if (v && typeof v === "object") {
      if ("in" in v) return v.in.includes(r[k]);
      if ("startsWith" in v) return String(r[k] ?? "").startsWith(v.startsWith);
      // A to-one relation (the conversation's channel account).
      return r[k] != null && ok(r[k], v);
    }
    return (r[k] ?? null) === v;
  });
}

vi.mock("@chatcenter/shared", async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    prisma: {
      conversation: {
        findMany: async (a: any) => H.rows.filter((r) => ok(r, a.where)).map((r) => ({ ...r, channel: "WHATSAPP", customerName: r.id, messages: [] })),
        count: async (a: any) => H.rows.filter((r) => ok(r, a.where)).length,
      },
      conversationIntelligence: { findMany: async () => [] },
    },
  };
});

import { getQueueDepth, getQueueItems } from "../services/analytics.service";

const conv = (id: string, handlerUserId: string | null | undefined) => ({
  id, tenantId: "T", isTest: false, customerExternalId: "972500", status: "WAITING", assignedAgentId: null, handledBy: "human", isHandedOver: true,
  createdAt: new Date(0), lastMessageAt: new Date(0),
  channelAccountId: handlerUserId === undefined ? null : "wa", channelAccount: handlerUserId === undefined ? null : { handlerUserId },
});

beforeEach(() => { H.rows = [conv("handled", "u_handler"), conv("team", null), conv("no_account", undefined)]; });

describe("★ Home's waiting number on a handled account", () => {
  it("★ an admin (or the owner) does not count it; the handler does", async () => {
    expect((await getQueueDepth("T", { viewerUserId: "u_admin" })).waiting).toBe(2);
    expect((await getQueueDepth("T", { viewerUserId: "u_handler" })).waiting).toBe(3);
  });
  it("no viewer: the whole workspace, as before", async () => {
    expect((await getQueueDepth("T")).waiting).toBe(3);
  });
});

describe("★ the queue list on a handled account (Home's 'waiting' card)", () => {
  it("★ an admin's list and total leave out a handled account's conversation; the handler's include it", async () => {
    const admin = await getQueueItems("T", { viewer: { userId: "u_admin", role: "ADMIN" } });
    expect(admin.totalWaiting).toBe(2);
    expect(admin.data.map((x: any) => x.id ?? x.conversationId)).not.toContain("handled");
    const handler = await getQueueItems("T", { viewer: { userId: "u_handler", role: "AGENT" } });
    expect(handler.totalWaiting).toBe(3);
  });
});
