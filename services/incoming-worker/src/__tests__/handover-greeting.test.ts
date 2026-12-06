/**
 * The assigned person's first message after the AI's hand-over (2026-11-26, NE'A): once per hand-over, never over a
 * person's own reply, only inside the free-form window, only when a person is assigned; sent as them, not as the AI.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const H = vi.hoisted(() => ({ msgs: [] as any[], queued: [] as any[], lastInbound: null as Date | null, created: [] as any[] }));
vi.mock("@chatcenter/shared", async (orig) => ({ ...((await orig()) as any), prisma: {}, outgoingMessageQueue: { add: async () => undefined } }));
vi.mock("@chatcenter/shared/src/lib/reply-window", async () => {
  const actual = await vi.importActual<any>("../../../../packages/shared/src/lib/reply-window");
  return { ...actual, lastInboundAtForRecipient: async () => H.lastInbound };
});
import { sendHandoverGreeting, HANDOVER_GREETING_SOURCE, GREETING_DELAY_MS } from "../services/handover-greeting.service";

const NEA = "cmwhupr3t000bv7agm305syk8";
const CHANI = "cmwkfcgmh000ynjtrv03ellq9";
const TEXT = "היי, כאן {agentName}. אני איתך מכאן, אפשר לכתוב לי בינתיים במה לעזור.";
const NOW = new Date("2026-11-26T12:00:00Z");
const AT = new Date("2026-11-26T11:59:58Z");
const db = {
  conversation: { findFirst: async () => ({ id: "c1", channel: "WHATSAPP", channelAccountId: "wa1", customerExternalId: "972500000000", channelAccount: { id: "wa1", channel: "WHATSAPP" } }) },
  message: {
    findMany: async () => [...H.msgs].sort((a, b) => +b.createdAt - +a.createdAt),
    create: async (a: any) => { const m = { id: `m${H.created.length + 1}`, createdAt: NOW, ...a.data }; H.created.push(m); H.msgs.push(m); return m; },
  },
  user: { findFirst: async () => ({ name: "חני כהן" }) },
  businessProfile: { findUnique: async () => ({ organizationName: "NE'A" }) },
  tenant: { findUnique: async () => ({ name: "NEA" }) },
};
const queue = { add: async (name: string, data: any, opts: any) => { H.queued.push({ name, data, opts }); } };
const send = (over: any = {}) => sendHandoverGreeting({ tenantId: NEA, conversationId: "c1", assignedAgentId: CHANI, firstMessage: { enabled: true, text: TEXT }, handoverAt: AT, ...over }, { db, queue, now: NOW });

beforeEach(() => { H.msgs = [{ direction: "OUTBOUND", senderName: "AI Bot", metadata: { source: "ai_bot" }, origin: "LIVE", createdAt: AT }]; H.queued = []; H.created = []; H.lastInbound = new Date(NOW.getTime() - 60_000); });

describe("★ NE'A: Chani's first message after the hand-over", () => {
  it("★ sent once as Chani, her first name in the text, through the outbox after the hand-over line", async () => {
    expect(await send()).toBe("sent");
    expect(H.created[0]).toMatchObject({ direction: "OUTBOUND", body: "היי, כאן חני. אני איתך מכאן, אפשר לכתוב לי בינתיים במה לעזור.", senderName: "חני כהן", metadata: { source: HANDOVER_GREETING_SOURCE, onBehalfOfUserId: CHANI } });
    expect(H.queued[0]).toMatchObject({ name: "send", data: { messageId: "m1", channel: "WHATSAPP", senderName: "חני כהן" }, opts: { delay: GREETING_DELAY_MS } });
    // Not counted as a person's own reply: no email sender, not the business app.
    expect(String(H.created[0].senderName)).not.toContain("@");
  });
  it("★ once per hand-over: a second call for the same hand-over sends nothing", async () => {
    await send();
    expect(await send()).toBe("already_sent");
    expect(H.queued.length).toBe(1);
  });
  it("a later hand-over (after a return to the AI) may greet again", async () => {
    H.msgs.push({ direction: "OUTBOUND", senderName: "חני כהן", metadata: { source: HANDOVER_GREETING_SOURCE }, origin: "LIVE", createdAt: new Date(AT.getTime() - 3_600_000) });
    expect(await send()).toBe("sent");
  });
  it("★ a person already wrote (the inbox, or the business's phone): not sent", async () => {
    H.msgs.push({ direction: "OUTBOUND", senderName: "chani@nea.co.il", metadata: null, origin: "LIVE", createdAt: new Date(AT.getTime() - 600_000) });
    expect(await send()).toBe("person_wrote");
    H.msgs = [{ direction: "OUTBOUND", senderName: "NE'A", metadata: { source: "whatsapp_business_app" }, origin: "LIVE", createdAt: AT }];
    expect(await send()).toBe("person_wrote");
    expect(H.queued).toEqual([]);
  });
  it("imported history is not a person writing now", async () => {
    H.msgs.push({ direction: "OUTBOUND", senderName: "NE'A", metadata: { source: "whatsapp_business_app" }, origin: "HISTORICAL_IMPORT", createdAt: new Date("2026-01-01") });
    expect(await send()).toBe("sent");
  });
  it("outside WhatsApp's 24h window: not sent, never a template", async () => {
    H.lastInbound = new Date(NOW.getTime() - 25 * 3_600_000);
    expect(await send()).toBe("outside_window");
  });
  it("nobody assigned, off, or empty: not sent", async () => {
    expect(await send({ assignedAgentId: null })).toBe("no_person");
    expect(await send({ firstMessage: { enabled: false, text: TEXT } })).toBe("off");
    expect(await send({ firstMessage: null })).toBe("off");
    expect(await send({ firstMessage: { enabled: true, text: "  " } })).toBe("empty");
    expect(H.queued).toEqual([]);
  });
});
