/**
 * Replying from an imported conversation (2026-12-09, Omer): the reply goes to the customer's live conversation on the
 * same number through the New-message send (startOutbound: reuse or open, window and template rules); the number and
 * customer come from the imported row only; a live or unknown id is refused by name.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const H = vi.hoisted(() => ({ convs: [] as any[], starts: [] as any[], reaches: [] as any[] }));

vi.mock("@chatcenter/shared", () => ({
  prisma: {
    conversation: {
      findFirst: async ({ where }: any) =>
        H.convs.find((c) => c.id === where.id && c.tenantId === where.tenantId && (!where.origin || c.origin === where.origin)) ?? null,
    },
  },
}));
vi.mock("../services/outbound-start.service", async () => {
  class OutboundError extends Error {
    constructor(public code: string, public status = 400, public extra: Record<string, unknown> = {}) { super(code); }
  }
  return {
    OutboundError,
    startOutbound: async (tenantId: string, sender: any, input: any) => { H.starts.push({ tenantId, sender, input }); return { conversation: { id: "live1" }, message: { id: "m1" } }; },
    reachForAddress: async (tenantId: string, accountId: string, address: string) => { H.reaches.push({ tenantId, accountId, address }); return { channelAccountId: accountId, address, mode: "template_only", openConversationId: null }; },
  };
});

import { replyFromImported, reachFromImported, importedSource } from "../services/imported-reply.service";

beforeEach(() => {
  H.starts = []; H.reaches = [];
  H.convs = [
    { id: "imp1", tenantId: "T", origin: "HISTORICAL_IMPORT", channel: "WHATSAPP", channelAccountId: "ca1", customerExternalId: "972541234567" },
    { id: "imp_gone", tenantId: "T", origin: "HISTORICAL_IMPORT", channel: "WHATSAPP", channelAccountId: null, customerExternalId: "972541234567" },
    { id: "live9", tenantId: "T", origin: "LIVE", channel: "WHATSAPP", channelAccountId: "ca1", customerExternalId: "972541234567" },
  ];
});

describe("reply from an imported conversation", () => {
  it("sends through the New-message start on the imported number, to the customer's number, nothing taken from the body", async () => {
    const out = await replyFromImported("T", { userId: "u1" }, "imp1", { messageType: "text", body: "hi", requestId: "req_12345678", channelAccountId: "ca_other", address: "+15550000000", contactId: "c_x" } as any);
    expect(out.conversation.id).toBe("live1");
    expect(H.starts[0].input).toEqual({ messageType: "text", body: "hi", templateId: undefined, variables: undefined, subject: undefined, newThread: undefined, requestId: "req_12345678", channelAccountId: "ca1", address: "+972541234567" });
  });

  it("a template passes through (the window and template rules are the start's own)", async () => {
    await replyFromImported("T", { userId: "u1" }, "imp1", { messageType: "template", templateId: "tp1", variables: { 1: "Dana" } });
    expect(H.starts[0].input).toMatchObject({ messageType: "template", templateId: "tp1", variables: { 1: "Dana" }, channelAccountId: "ca1" });
  });

  it("reach: what may be sent now, on the imported number", async () => {
    const r = await reachFromImported("T", "imp1");
    expect(H.reaches[0]).toEqual({ tenantId: "T", accountId: "ca1", address: "+972541234567" });
    expect(r.mode).toBe("template_only");
  });

  it("refused by name: a live conversation, an unknown or another workspace's id, a removed number", async () => {
    await expect(importedSource("T", "live9")).rejects.toMatchObject({ code: "NOT_IMPORTED", status: 409 });
    await expect(importedSource("T", "nope")).rejects.toMatchObject({ code: "CONVERSATION_NOT_FOUND", status: 404 });
    await expect(importedSource("OTHER", "imp1")).rejects.toMatchObject({ code: "CONVERSATION_NOT_FOUND", status: 404 });
    await expect(importedSource("T", "imp_gone")).rejects.toMatchObject({ code: "CHANNEL_ACCOUNT_GONE", status: 409 });
    expect(H.starts).toEqual([]);
  });
});
