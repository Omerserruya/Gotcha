/**
 * The satisfaction survey with the manual Close (2026-12-09): sent first when it is on and the customer can be
 * written to, skipped with a reason otherwise; the close happens either way.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const H = vi.hoisted(() => ({
  setting: null as string | null,
  conv: null as any,
  refusal: null as any,
  created: [] as any[],
  queued: [] as any[],
  emitted: [] as any[],
}));

vi.mock("@chatcenter/shared", () => ({
  prisma: { conversation: { findFirst: async (a: any) => (H.conv && a.where.id === H.conv.id && a.where.tenantId === H.conv.tenantId ? H.conv : null) } },
  outgoingMessageQueue: { add: async (_n: string, d: any) => { H.queued.push(d); } },
  readDurableSetting: async (t: string, k: string) => (t === "T" && k === "idleAutomation" ? H.setting : null),
}));
vi.mock("../services/message.service", () => ({ create: async (d: any) => { H.created.push(d); return { id: `m${H.created.length}`, ...d }; } }));
vi.mock("../lib/reply-window-gate", () => ({ replyWindowRefusal: async () => H.refusal }));

import { sendCloseSurvey, surveyText } from "../services/close-survey.service";

const io = { to: () => ({ emit: (e: string, d: any) => H.emitted.push([e, d]) }) };
const on = (text = "How did we do? 1-5") => { H.setting = JSON.stringify({ surveyEnabled: true, surveyMessage: text }); };

beforeEach(() => {
  H.setting = null; H.refusal = null; H.created = []; H.queued = []; H.emitted = [];
  H.conv = { id: "c1", tenantId: "T", channel: "WHATSAPP", channelAccountId: "wa1", customerExternalId: "972500000001", channelAccount: { id: "wa1", isActive: true } };
});

describe("close survey", () => {
  it("off, empty or unreadable: not_configured, nothing written", async () => {
    expect(await sendCloseSurvey("T", "c1", { email: "a@b.c" })).toEqual({ surveySent: false, surveySkipped: "not_configured" });
    H.setting = JSON.stringify({ surveyEnabled: false, surveyMessage: "x" });
    expect((await sendCloseSurvey("T", "c1", {})).surveySkipped).toBe("not_configured");
    H.setting = JSON.stringify({ surveyEnabled: true, surveyMessage: "  " });
    expect(await surveyText("T")).toBeNull();
    H.setting = "{bad";
    expect(await surveyText("T")).toBeNull();
    expect([H.created, H.queued]).toEqual([[], []]);
  });

  it("★ WhatsApp inside the window: written and queued as the person's reply, tagged close_survey", async () => {
    on();
    expect(await sendCloseSurvey("T", "c1", { email: "dana@biz.test" })).toEqual({ surveySent: true });
    expect(H.created[0]).toMatchObject({ tenantId: "T", conversationId: "c1", direction: "OUTBOUND", body: "How did we do? 1-5", senderName: "dana@biz.test", metadata: { source: "close_survey" } });
    expect(H.queued[0]).toMatchObject({ channel: "WHATSAPP", channelAccountId: "wa1", recipientExternalId: "972500000001", humanAgent: true, messageId: "m1" });
  });

  it("★ past the window: window_closed, nothing written", async () => {
    on();
    H.refusal = { status: 409, body: { code: "TEMPLATE_REQUIRED" } };
    expect(await sendCloseSurvey("T", "c1", {})).toEqual({ surveySent: false, surveySkipped: "window_closed" });
    expect([H.created, H.queued]).toEqual([[], []]);
  });

  it("the website chat: the row is the delivery (SENT, emitted, not queued)", async () => {
    on();
    H.conv = { ...H.conv, channel: "WEBCHAT" };
    expect(await sendCloseSurvey("T", "c1", {}, io)).toEqual({ surveySent: true });
    expect(H.created[0]).toMatchObject({ status: "SENT", channel: "WEBCHAT" });
    expect(H.queued).toEqual([]);
    expect(H.emitted[0][0]).toBe("message:new");
  });

  it("no account, an inactive one, or another workspace's conversation: no_channel", async () => {
    on();
    H.conv = { ...H.conv, channelAccount: null };
    expect((await sendCloseSurvey("T", "c1", {})).surveySkipped).toBe("no_channel");
    H.conv = { ...H.conv, channelAccount: { id: "wa1", isActive: false } };
    expect((await sendCloseSurvey("T", "c1", {})).surveySkipped).toBe("no_channel");
    H.conv = { ...H.conv, tenantId: "OTHER", channelAccount: { id: "wa1", isActive: true } };
    expect((await sendCloseSurvey("T", "c1", {})).surveySkipped).toBe("no_channel");
    expect(H.queued).toEqual([]);
  });
});
