/**
 * The flow step "continue on WhatsApp" (2026-11-27, Omer's batch item E). The ai service is a fetch double.
 */
import { describe, it, expect, vi } from "vitest";

vi.mock("@chatcenter/shared", async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    prisma: { ...actual.prisma, channelAccount: { findFirst: vi.fn(async (a: any) => (a.where.id === "wa1" && a.where.tenantId === "t1" ? { id: "wa1", externalId: "phone-1", credentials: { accessToken: "x" } } : null)) } },
    decryptCredentials: (x: any) => x,
  };
});
import { continueOnWhatsapp } from "../services/flow-executor.service";

const ctx = (o: any = {}) => ({ tenantId: "t1", conversationId: "c1", message: "", channel: "webchat", sendCtx: null, vars: { phone: "0501234567" }, flowScope: "main", flowId: "f1", trace: [], ...o }) as any;
const ai = (status: number, data: any) => vi.fn(async () => ({ ok: status < 400, status, json: async () => (status < 400 ? { data } : { error: data.outcome }) })) as any;

describe("★ continue on WhatsApp (flow step)", () => {
  it("phone: the ai service sends; the steps after it send on WhatsApp to that number", async () => {
    const f = ai(200, { outcome: "sent", digits: "972501234567", channelAccountId: "wa1" });
    const r = await continueOnWhatsapp({ mode: "phone" }, ctx(), { fetch: f });
    expect(r.branch).toBe("next");
    expect(r.sendCtx).toMatchObject({ channel: "WHATSAPP", recipientId: "972501234567", channelAccountExternalId: "phone-1" });
    const body = JSON.parse((f.mock.calls[0] as any)[1].body);
    expect(body).toMatchObject({ tenantId: "t1", conversationId: "c1", mode: "phone", phone: "0501234567", flowId: "f1" });
    expect(String((f.mock.calls[0] as any)[0])).toMatch(/\/api\/internal\/automation-actions\/whatsapp-continue$/);
  });
  it("code: the wa.me link for the next step, no sending switch", async () => {
    const r = await continueOnWhatsapp({ mode: "code" }, ctx({ vars: {} }), { fetch: ai(200, { outcome: "link", url: "https://wa.me/972500000000?text=X" }) });
    expect(r).toMatchObject({ branch: "next", link: "https://wa.me/972500000000?text=X" });
    expect(r.sendCtx).toBeUndefined();
  });
  it("no number in the flow, the business has no WhatsApp number, not a website chat, ai down", async () => {
    expect((await continueOnWhatsapp({ mode: "phone" }, ctx({ vars: {} }), { fetch: vi.fn() as any })).branch).toBe("no_number");
    expect((await continueOnWhatsapp({ mode: "phone" }, ctx(), { fetch: ai(404, { outcome: "no_number" }) })).branch).toBe("no_number");
    const working = ai(200, { outcome: "sent", digits: "972501234567", channelAccountId: "wa1" });
    expect((await continueOnWhatsapp({ mode: "phone" }, ctx({ channel: "whatsapp" }), { fetch: working })).branch).toBe("failed");
    expect(working).not.toHaveBeenCalled();
    expect((await continueOnWhatsapp({ mode: "phone" }, ctx(), { fetch: vi.fn(async () => { throw new Error("down"); }) as any })).branch).toBe("failed");
  });
  it("another tenant's number is never used to send", async () => {
    const r = await continueOnWhatsapp({ mode: "phone" }, ctx({ tenantId: "t2" }), { fetch: ai(200, { outcome: "sent", digits: "972501234567", channelAccountId: "wa1" }) });
    expect(r.sendCtx).toBeUndefined();
  });
});
