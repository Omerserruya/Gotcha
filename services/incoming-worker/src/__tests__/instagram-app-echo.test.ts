import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Instagram app echo (2026-12-15, Omer): the business answers a customer from the Instagram app; Meta mirrors it
 * (is_echo). It is saved as the business's message and the bot stops, as a reply from our inbox does. Instagram also
 * mirrors every message WE send: those must never count as a person.
 */
const { prisma, publishEvent, recordHandover } = vi.hoisted(() => ({
  recordHandover: vi.fn(async (_input: any): Promise<any> => ({ id: "h1" })),
  prisma: {
    tenant: { findUnique: vi.fn() },
    message: { findFirst: vi.fn(), create: vi.fn() },
    conversation: { findFirst: vi.fn(), create: vi.fn(), update: vi.fn() },
    channelAccount: { findUnique: vi.fn(), findMany: vi.fn(async (): Promise<Array<{ id: string }>> => []) },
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

import { processOutboundEcho, isOwnInstagramSend } from "../services/outbound-echo.service";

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
});
