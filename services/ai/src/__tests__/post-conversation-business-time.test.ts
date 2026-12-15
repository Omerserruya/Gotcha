/**
 * After-close times are on the business's clock (2026-12-14). The summarizer was given "now" in bare UTC, so an
 * Israeli customer's "מחר ב-10" was stored as 10:00Z (12:00 in Israel). It now gets the workspace's zone and local
 * time, and a time without an offset is read in that zone.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const h = vi.hoisted(() => ({ reply: "", sent: [] as any[], hours: null as string | null, country: null as string | null }));

vi.mock("@chatcenter/shared", () => ({
  prisma: {
    message: { findMany: vi.fn(async () => [
      { direction: "INBOUND", body: "תחזרו אליי מחר ב-10", senderName: null, messageType: "text", createdAt: new Date() },
    ]) },
    callAnalysis: { findUnique: vi.fn(async () => null) },
    tenant: { findUnique: vi.fn(async () => (h.country ? { defaultCountryCode: h.country } : null)) },
  },
  readDurableSetting: vi.fn(async () => h.hours),
  parseBusinessHours: (raw: string | null) => (raw ? JSON.parse(raw) : null),
}));
vi.mock("../services/ai.service", () => ({
  getDefaultModel: () => "test-model",
  generateResponse: vi.fn(async (req: any) => { h.sent.push(req); return { content: h.reply }; }),
}));

import { summarizePostConversation, parseBusinessTime, renderNowBlock, zoneOffsetMinutes, countryTimeZone } from "../services/post-conversation-summarizer.service";

const reply = (send_at_iso: string) => JSON.stringify({
  summary: "הלקוח ביקש שיחזרו אליו מחר ב-10.",
  suggested_followup: { send_at_iso, message: "היי, חוזרים אליך כפי שביקשת", reason: "customer asked" },
});

describe("the business's clock", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-14T08:30:00Z")); // 10:30 in Israel, winter (UTC+2)
    h.sent = [];
    h.hours = JSON.stringify({ timezone: "Asia/Jerusalem" });
    h.country = null;
  });
  afterEach(() => vi.useRealTimers());

  it("★ 'מחר ב-10' in Israel in winter is 08:00Z", async () => {
    h.reply = reply("2026-12-15T10:00:00"); // the model's wall time, no offset
    const out = await summarizePostConversation({ tenantId: "t1", conversationId: "c1", channel: "chat" });
    expect(out.suggested_followup?.send_at_iso).toBe("2026-12-15T08:00:00.000Z");
  });

  it("the model is told the zone, the local time and the offset", async () => {
    h.reply = reply("2026-12-15T10:00:00+02:00");
    const out = await summarizePostConversation({ tenantId: "t1", conversationId: "c1", channel: "voice" });
    expect(out.suggested_followup?.send_at_iso).toBe("2026-12-15T08:00:00.000Z");
    const user = h.sent[0].messages[1].content as string;
    expect(user).toContain("Business time zone: Asia/Jerusalem");
    expect(user).toContain("Local time there: 2026-12-14 10:30 (Monday), UTC+02:00");
  });

  it("summer is UTC+3; an explicit Z is kept as written", () => {
    expect(zoneOffsetMinutes(new Date("2026-07-01T12:00:00Z"), "Asia/Jerusalem")).toBe(180);
    expect(parseBusinessTime("2026-07-02T10:00", "Asia/Jerusalem")?.toISOString()).toBe("2026-07-02T07:00:00.000Z");
    expect(parseBusinessTime("2026-12-15T10:00:00Z", "Asia/Jerusalem")?.toISOString()).toBe("2026-12-15T10:00:00.000Z");
  });

  it("★ no business hours: the workspace's country decides when it has one zone (IL)", async () => {
    h.hours = null;
    h.country = "IL";
    h.reply = reply("2026-12-15T10:00:00");
    const out = await summarizePostConversation({ tenantId: "t1", conversationId: "c1", channel: "chat" });
    expect(out.suggested_followup?.send_at_iso).toBe("2026-12-15T08:00:00.000Z");
    expect(countryTimeZone("us")).toBeNull();
  });

  it("no business hours, no single-zone country: UTC, as before", async () => {
    h.hours = null;
    h.reply = reply("2026-12-15T10:00:00");
    const out = await summarizePostConversation({ tenantId: "t1", conversationId: "c1", channel: "chat" });
    expect(out.suggested_followup?.send_at_iso).toBe("2026-12-15T10:00:00.000Z");
    expect(renderNowBlock(new Date("2026-12-14T08:30:00Z"), "UTC")).toContain("UTC+00:00");
  });

  it("junk or a past time gives no follow-up", async () => {
    expect(parseBusinessTime("tomorrow at 10", "Asia/Jerusalem")).toBeNull();
    h.reply = reply("2026-12-13T10:00:00");
    const out = await summarizePostConversation({ tenantId: "t1", conversationId: "c1", channel: "chat" });
    expect(out.suggested_followup).toBeNull();
  });
});
