import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Instagram app echo (2026-12-15, Omer): the business answers a customer from the Instagram app; Meta mirrors it
 * (is_echo). It is saved as the business's message and the bot stops, as a reply from our inbox does. Instagram also
 * mirrors every message WE send: those must never count as a person.
 */
const { prisma, publishEvent, recordHandover, remembered, active } = vi.hoisted(() => ({
  remembered: new Set<string>(),
  active: new Set<string>(),
  recordHandover: vi.fn(async (_input: any): Promise<any> => ({ id: "h1" })),
  prisma: {
    tenant: { findUnique: vi.fn() },
    message: { findFirst: vi.fn(), create: vi.fn() },
    conversation: { findFirst: vi.fn(), create: vi.fn(), update: vi.fn() },
    channelAccount: { findUnique: vi.fn(), findMany: vi.fn(async (): Promise<Array<{ id: string }>> => []) },
    chatbotFlow: { findMany: vi.fn(async (): Promise<Array<{ nodes: unknown }>> => []) },
  },
  publishEvent: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@chatcenter/shared", () => ({
  assignSoleMemberOnHandoff: async () => null,
  prisma,
  publishEvent,
  recordHandover,
  decryptCredentials: vi.fn(),
  resolveContactByChannelId: vi.fn().mockResolvedValue(null),
  isInboundExcluded: vi.fn().mockResolvedValue(false),
  readDurableSetting: async () => null,
  writeDurableSetting: async () => undefined,
  settingCacheKey: (t: string, k: string) => `tenant:${t}:${k}`,
  shopifyApiVersion: () => "2026-07",
  checkShopifyResponseVersion: () => ({ ok: true, served: "2026-07" }),
  metaGraphBaseUrl: (legacy?: string) => legacy || "https://graph.facebook.com/v24.0",
  stripeVersionHeader: () => ({ "Stripe-Version": "2026-02-25.clover" }),
  createWorker: vi.fn(),
  analyticsQueue: { add: vi.fn() },
  outgoingMessageQueue: { add: vi.fn() },
}));

vi.mock("../services/own-sends", () => ({
  rememberOwnSend: async (mid: string) => void remembered.add(mid),
  isRememberedOwnSend: async (mid: string) => remembered.has(mid),
  hadOwnActivity: async (t: string, c: string) => active.has(`${t}:${c}`),
}));

import { processOutboundEcho, isOwnInstagramSend, clearFlowTextCache, flowTextPieces } from "../services/outbound-echo.service";
import { instagramInboundAdapter } from "@chatcenter/shared/src/channels/instagram.adapter";

const job = (echo: Record<string, unknown> = {}) => ({
  name: "process-echo",
  data: {
    tenantId: "t1",
    channel: "INSTAGRAM",
    channelAccountId: "ca1",
    echo: {
      externalMessageId: "aWdfZAG1fECHO1",
      customerExternalId: "17840000000000001",
      businessExternalId: "17841400000000000",
      timestamp: "2026-12-15T10:00:00.000Z",
      contentType: "text",
      body: "היי, כן יש במלאי",
      messageType: "text",
      ...echo,
    },
  },
}) as any;

const AI_CONV = { id: "c1", tenantId: "t1", channel: "INSTAGRAM", customerExternalId: "17840000000000001", isHandedOver: false, assignedAgentId: null, status: "OPEN", createdAt: new Date("2026-12-15T09:00:00Z") };
const created = () => prisma.message.create.mock.calls.map((c: any[]) => c[0].data);

describe("★ Instagram app echo", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    remembered.clear();
    active.clear();
    clearFlowTextCache();
    prisma.chatbotFlow.findMany.mockResolvedValue([]);
    delete process.env.META_APP_ID;
    prisma.tenant.findUnique.mockResolvedValue({ status: "ACTIVE" });
    prisma.message.findFirst.mockResolvedValue(null);
    prisma.message.create.mockImplementation(async (args: any) => ({ id: "m1", ...args.data }));
    prisma.channelAccount.findUnique.mockResolvedValue({ id: "ca1", displayName: "Test Store", credentials: {} });
    prisma.conversation.findFirst.mockResolvedValue({ ...AI_CONV });
    prisma.conversation.update.mockImplementation(async (args: any) => ({ ...AI_CONV, ...args.data }));
    prisma.conversation.create.mockImplementation(async (args: any) => ({ id: "c-new", ...args.data }));
  });

  it("the owner's answer from the app: saved as the business's message, and the bot stops (human_replied), no divider", async () => {
    // personWroteBefore: the owner already wrote in this thread, so this is not an automatic message.
    prisma.message.findFirst.mockImplementation(async (a: any) => (a?.where?.metadata?.equals === "whatsapp_business_app" ? { id: "earlier" } : null));
    await processOutboundEcho(job());
    const row = created().find((d: any) => d.externalMessageId === "aWdfZAG1fECHO1");
    expect(row).toMatchObject({ conversationId: "c1", direction: "OUTBOUND", status: "DELIVERED", senderName: "Test Store", body: "היי, כן יש במלאי" });
    expect(row.metadata).toMatchObject({ source: "whatsapp_business_app", app: "instagram", echo: true });
    expect(recordHandover).toHaveBeenCalledWith(expect.objectContaining({ conversationId: "c1", to: "human", reason: "human_replied" }));
    expect(created().some((d: any) => d.messageType === "system")).toBe(false);
  });

  it("our own send whose mid is stored: nothing (the mid check)", async () => {
    prisma.message.findFirst.mockResolvedValueOnce({ id: "ours" });
    await processOutboundEcho(job());
    expect(prisma.message.create).not.toHaveBeenCalled();
    expect(recordHandover).not.toHaveBeenCalled();
  });

  it("★ a bot reply still sending (no mid yet, same text, last 2 minutes): never a person", async () => {
    prisma.message.findFirst.mockImplementation(async (a: any) => (a?.where?.externalMessageId === null && a?.where?.body === "היי, כן יש במלאי" ? { id: "bot-reply" } : null));
    await processOutboundEcho(job());
    expect(prisma.message.create).not.toHaveBeenCalled();
    expect(recordHandover).not.toHaveBeenCalled();
  });

  it("our app id: never a person", async () => {
    process.env.META_APP_ID = "1234567890";
    await processOutboundEcho(job({ appId: "1234567890" }));
    expect(prisma.message.create).not.toHaveBeenCalled();
    expect(recordHandover).not.toHaveBeenCalled();
  });

  it("isOwnInstagramSend: another app's id, or another text, is not ours", async () => {
    const db = { message: { findFirst: vi.fn(async () => null) } };
    expect(await isOwnInstagramSend({ appId: "999", body: "x", timestamp: "2026-12-15T10:00:00Z" }, "c1", db, { META_APP_ID: "1234567890" } as any)).toBe(false);
    expect(await isOwnInstagramSend({ body: "x", timestamp: "2026-12-15T10:00:00Z" }, null, db, {} as any)).toBe(false);
    const q = (db.message.findFirst.mock.calls as any[])[0][0].where;
    expect(q).toMatchObject({ conversationId: "c1", direction: "OUTBOUND", externalMessageId: null, body: "x" });
    expect(q.createdAt.gte.toISOString()).toBe("2026-12-15T09:58:00.000Z");
  });

  // The real case (prod 2026-12-17 07:55:06, Shani Social, flow cmx4jrq5k): a comment reply sent as a private reply
  // with a button template; Meta's echo of it came back with no app id we know, no mid stored, and the text
  // "[template attachment]". It took the conversation over and the waiting run never resumed on the click.
  const REAL_TEMPLATE_ECHO = {
    object: "instagram",
    entry: [{ id: "17841400000000000", time: 1765958106000, messaging: [{
      sender: { id: "17841400000000000" }, recipient: { id: "17840000000000001" }, timestamp: 1765958106064,
      message: { mid: "aWdfZAG1faXRlbToxOklHTWVzc2FnZAUlEOjE3ODEXAMPLE", is_echo: true, attachments: [{ type: "template", payload: { template_type: "button", text: "היי אהובה! איזה כיף שאת כאן", buttons: [{ type: "postback", title: "כן", payload: "btn:yes" }] } }] },
    }] }],
  };

  it("★ P0 12-18: the echo of our button template (the real payload): never a person, no row, no hand-over", async () => {
    const [e] = instagramInboundAdapter.extractOutboundEchoes!(REAL_TEMPLATE_ECHO as any);
    expect(e.content).toMatchObject({ type: "text", text: "[template attachment]" });
    await processOutboundEcho(job({ externalMessageId: e.externalMessageId, body: e.content.text, timestamp: e.timestamp.toISOString() }));
    expect(prisma.message.create).not.toHaveBeenCalled();
    expect(recordHandover).not.toHaveBeenCalled();
    expect(prisma.conversation.update).not.toHaveBeenCalled();
  });

  it("★ P0 12-18: the comment automation's private reply (its mid remembered at send time, no row of ours): not a person", async () => {
    remembered.add("aWdfZAG1fECHO1");
    await processOutboundEcho(job({ body: "היוש! איזה כיף! מצרפת לך קישורים לאתרים" }));
    expect(prisma.message.create).not.toHaveBeenCalled();
    expect(recordHandover).not.toHaveBeenCalled();
  });

  it("★ P0 12-18: an echo whose text is the tenant's own automation message, right after the automation wrote: not a person", async () => {
    active.add("t1:17840000000000001");
    prisma.chatbotFlow.findMany.mockResolvedValue([{ nodes: [{ id: "n1", type: "send_message", data: { text: "היוש!\nאיזה כיף! מצרפת לך קישורים לאתרים שכל כלה צריכה, {{first_name}} 🤍" } }] }]);
    await processOutboundEcho(job({ body: "היוש!\nאיזה כיף! מצרפת לך קישורים לאתרים שכל כלה צריכה, דנה 🤍\n\nלאתר https://example.com" }));
    expect(prisma.message.create).not.toHaveBeenCalled();
    expect(recordHandover).not.toHaveBeenCalled();
  });

  it("the owner's own words from the app still take the conversation over (the flows hold other texts)", async () => {
    prisma.chatbotFlow.findMany.mockResolvedValue([{ nodes: [{ data: { text: "היוש! איזה כיף! מצרפת לך קישורים לאתרים" } }] }]);
    prisma.message.findFirst.mockImplementation(async (a: any) => (a?.where?.metadata?.equals === "whatsapp_business_app" ? { id: "earlier" } : null));
    await processOutboundEcho(job({ body: "אני בודקת לך בנתיים אהובה אם יש צפי לחזרה למלאי" }));
    expect(recordHandover).toHaveBeenCalledWith(expect.objectContaining({ conversationId: "c1", to: "human", reason: "human_replied" }));
  });

  it("an owner's shared post or story from the app is not an API-only attachment: still a person", async () => {
    prisma.message.findFirst.mockImplementation(async (a: any) => (a?.where?.metadata?.equals === "whatsapp_business_app" ? { id: "earlier" } : null));
    await processOutboundEcho(job({ body: "[ig_story attachment]" }));
    expect(recordHandover).toHaveBeenCalled();
  });

  it("flowTextPieces: split at variables, short pieces and bare links left out", () => {
    expect(flowTextPieces([{ data: { text: "שלום {{name}}, הנה המדריך המלא שלנו לכלות", url: "https://x.co/a", b: ["כן"] } }])).toEqual(["הנה המדריך המלא שלנו לכלות"]);
  });

  it("★ the owner pasting the flow's own text by hand later (prod Shani 12-17, 34 to 70 min after the tap): a person", async () => {
    prisma.chatbotFlow.findMany.mockResolvedValue([{ nodes: [{ data: { text: "הנה הקישור שהלוואי והיה לי אותו שהתחלתי" } }] }]);
    prisma.message.findFirst.mockImplementation(async (a: any) => (a?.where?.metadata?.equals === "whatsapp_business_app" ? { id: "earlier" } : null));
    await processOutboundEcho(job({ body: "הנה הקישור שהלוואי והיה לי אותו שהתחלתי❤ https://example.com" }));
    expect(recordHandover).toHaveBeenCalledWith(expect.objectContaining({ conversationId: "c1", to: "human", reason: "human_replied" }));
  });
});
