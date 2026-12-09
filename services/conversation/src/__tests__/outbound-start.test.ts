/**
 * ★ Outbound to one customer (Omer's roadmap 1, 2026-12-06), through the real routes:
 * - the window is checked before anything is written (WhatsApp: template only after 24h; Instagram/Messenger:
 *   nothing), with the same codes the inbox composer gets;
 * - a new conversation starts human-owned and assigned to the sender; an open one is taken over (human_replied);
 * - email needs a subject for a new conversation and goes out as a new thread;
 * - opted out, a browser chat, another channel's number or a disconnected one: refused, nothing written;
 * - the same requestId twice is one send;
 * - reach lists every channel row x connected account with what may be sent; search folds a person's rows.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

const HOUR = 60 * 60 * 1000;
const H = vi.hoisted(() => ({
  contacts: [] as any[], accounts: [] as any[], templates: [] as any[], conversations: [] as any[], messages: [] as any[],
  jobs: [] as any[], audits: [] as any[], takeovers: [] as any[], lastInbound: new Map<string, Date | null>(), redis: new Map<string, string>(), health: {} as Record<string, any>,
}));

vi.mock("@chatcenter/shared", async (importOriginal) => {
  const actual: any = await importOriginal();
  const pass = (_q: any, _s: any, n: any) => n();
  const match = (row: any, where: any): boolean => Object.entries(where ?? {}).every(([k, v]: [string, any]) => {
    if (k === "OR") return (v as any[]).some((w) => match(row, w));
    if (k === "AND") return (v as any[]).every((w) => match(row, w));
    if (v && typeof v === "object" && !(v instanceof Date)) {
      if ("in" in v) return v.in.includes(row[k]);
      if ("contains" in v) return String(row[k] ?? "").toLowerCase().includes(String(v.contains).toLowerCase());
      return true;
    }
    return row[k] === v;
  });
  return {
    ...actual,
    authenticate: (req: any, _r: any, n: any) => { req.user = { userId: "u1", email: "agent@biz.test", role: "AGENT" }; n(); },
    resolveTenant: (req: any, _r: any, n: any) => { req.tenantId = "T"; n(); },
    requireActiveTenant: () => pass,
    requireRole: () => pass,
    requirePermissionOrRole: () => pass,
    writeAudit: async (e: any) => { H.audits.push(e); },
    lastInboundAtForRecipient: async (a: any) => H.lastInbound.get(`${a.channelAccountId}:${a.customerExternalId}`) ?? null,
    getRedis: () => ({
      set: async (k: string, v: string, ...opts: any[]) => { if (opts.includes("NX") && H.redis.has(k)) return null; H.redis.set(k, v); return "OK"; },
      get: async (k: string) => H.redis.get(k) ?? null,
      del: async (k: string) => { H.redis.delete(k); return 1; },
    }),
    outgoingMessageQueue: { add: async (_n: string, data: any) => { H.jobs.push(data); } },
    numberHealthFor: async (_t: string, acc: any) => { const h = H.health?.[acc.id]; return actual.numberHealth(h?.state ?? "unknown", h?.paymentIssue ?? false, h?.codes ?? []); },
    prisma: {
      contact: {
        findFirst: async (a: any) => H.contacts.find((c) => match(c, a.where)) ?? null,
        findMany: async (a: any) => H.contacts.filter((c) => match(c, a.where)).slice(0, a.take ?? 1000),
        create: async (a: any) => {
          if (H.contacts.some((c) => c.tenantId === a.data.tenantId && c.channel === a.data.channel && c.externalId === a.data.externalId)) throw Object.assign(new Error("unique"), { code: "P2002" });
          const c = { id: `k_new${H.contacts.length}`, personId: null, mergedIntoId: null, optOutChannels: [], phone: null, email: null, ...a.data };
          H.contacts.push(c);
          return c;
        },
      },
      channelAccount: {
        findFirst: async (a: any) => H.accounts.find((c) => match(c, a.where)) ?? null,
        findMany: async (a: any) => H.accounts.filter((c) => match(c, a.where)),
      },
      messageTemplate: { findMany: async (a: any) => H.templates.filter((t) => t.tenantId === a.where.tenantId && t.status === "APPROVED" && (t.channelAccountId === null || t.channelAccountId === a.where.AND[0].OR[0].channelAccountId)) },
      conversation: {
        findFirst: async (a: any) => H.conversations.find((c) => match(c, a.where)) ?? null,
        create: async (a: any) => { const c = { id: `c${H.conversations.length + 1}`, ...a.data }; H.conversations.push(c); return c; },
        update: async (a: any) => { const c = H.conversations.find((x) => x.id === a.where.id); Object.assign(c, a.data); return c; },
      },
      message: { findFirst: async (a: any) => H.messages.find((m) => m.id === a.where.id) ?? null },
    },
  };
});
vi.mock("@chatcenter/shared/src/lib/channel-account-reattach", async (importOriginal) => ({ ...(await importOriginal<any>()), conversationAccountScope: async (_db: any, a: any) => ({ channelAccountId: a.channelAccountId }) }));
vi.mock("../services/message.service", () => ({ create: async (d: any) => { const m = { id: `m${H.messages.length + 1}`, ...d }; H.messages.push(m); return m; } }));
vi.mock("../services/reopen-on-send", () => ({ takeOverOnHumanReply: async (_t: string, c: any) => { H.takeovers.push(c.id); return true; } }));

import router from "../routes/contacts";
import { addressFor, foldPeople, phoneDigits, validateStart } from "../services/outbound-start.service";
const app = express();
app.use(express.json());
app.use("/api/contacts", router);

const contact = (id: string, channel: string, externalId: string, extra: any = {}) => ({ id, tenantId: "T", channel, externalId, displayName: "Dana", phone: null, email: null, personId: null, mergedIntoId: null, optOutChannels: [], updatedAt: new Date("2026-12-01T00:00:00Z"), ...extra });
const account = (id: string, channel: string, extra: any = {}) => ({ id, tenantId: "T", channel, displayName: `${channel} ${id}`, isActive: true, connectionStatus: "CONNECTED", createdAt: new Date(), ...extra });
const post = (body: any) => request(app).post("/api/contacts/initiate-conversation").send(body);

beforeEach(() => {
  for (const k of ["contacts", "accounts", "templates", "conversations", "messages", "jobs", "audits", "takeovers"] as const) (H as any)[k] = [];
  H.lastInbound.clear(); H.redis.clear(); H.health = {};
  H.contacts.push(
    contact("k_wa", "WHATSAPP", "972521234567", { personId: "p1", phone: "+972521234567" }),
    contact("k_ig", "INSTAGRAM", "ig_77", { personId: "p1" }),
    contact("k_mail", "GMAIL", "dana@example.test", { personId: "p1", email: "dana@example.test" }),
    contact("k_web", "WEBCHAT", "visitor_1", { personId: "p1" }),
    contact("k_out", "WHATSAPP", "972500000000", { optOutChannels: ["whatsapp"] }),
  );
  H.accounts.push(account("wa1", "WHATSAPP"), account("wa2", "WHATSAPP"), account("ig1", "INSTAGRAM"), account("gm1", "GMAIL"), account("wa_off", "WHATSAPP", { connectionStatus: "ERROR" }));
  H.templates.push({ id: "tp1", tenantId: "T", name: "gotcha_reopen", language: "he", status: "APPROVED", channelAccountId: "wa1", category: "UTILITY", body: "שלום {{1}}", components: [] });
});

describe("pure parts", () => {
  it("phone digits drop the leading 0 so a local number finds the international one", () => {
    expect(phoneDigits("052-123 4567")).toBe("521234567");
    expect(phoneDigits("dana")).toBeNull();
  });
  it("people are folded by personId, each channel row once", () => {
    const rows = [
      { id: "a", personId: "p", channel: "WHATSAPP", externalId: "1", displayName: null, phone: "+1", email: null },
      { id: "b", personId: "p", channel: "GMAIL", externalId: "x@y", displayName: "Dana", phone: null, email: "x@y" },
      { id: "a", personId: "p", channel: "WHATSAPP", externalId: "1", displayName: null, phone: "+1", email: null },
      { id: "c", personId: null, channel: "INSTAGRAM", externalId: "ig", displayName: "Other", phone: null, email: null },
    ];
    expect(foldPeople(rows)).toEqual([
      { id: "p", displayName: "Dana", phone: "+1", email: "x@y", avatarUrl: null, channels: [{ contactId: "a", channel: "WHATSAPP", address: "1" }, { contactId: "b", channel: "GMAIL", address: "x@y" }] },
      { id: "c", displayName: "Other", phone: null, email: null, avatarUrl: null, channels: [{ contactId: "c", channel: "INSTAGRAM", address: "ig" }] },
    ]);
  });
  it("shape errors before any read", () => {
    expect(() => validateStart({ channelAccountId: "", contactId: "k" } as any)).toThrow("CHANNEL_ACCOUNT_REQUIRED");
    expect(() => validateStart({ channelAccountId: "a" } as any)).toThrow("CONTACT_REQUIRED");
    expect(() => validateStart({ channelAccountId: "a", contactId: "k", body: "  " })).toThrow("TEXT_REQUIRED");
    expect(() => validateStart({ channelAccountId: "a", contactId: "k", body: "x".repeat(4097) })).toThrow("TEXT_TOO_LONG");
    expect(() => validateStart({ channelAccountId: "a", contactId: "k", messageType: "template" })).toThrow("TEMPLATE_REQUIRED_ID");
    expect(() => validateStart({ channelAccountId: "a", contactId: "k", body: "hi", requestId: "bad id!" })).toThrow("REQUEST_ID_INVALID");
  });
});

describe("★ starting a conversation", () => {
  it("WhatsApp inside 24h: a new conversation, human-owned and assigned to the sender; the inbox send's job; an audit row", async () => {
    H.lastInbound.set("wa1:972521234567", new Date(Date.now() - 2 * HOUR));
    const r = await post({ contactId: "k_wa", channelAccountId: "wa1", body: "  היי דנה  " });
    expect(r.status).toBe(201);
    expect(H.conversations[0]).toMatchObject({ channelAccountId: "wa1", handledBy: "human", isHandedOver: true, assignedAgentId: "u1", status: "OPEN" });
    expect(H.jobs).toEqual([expect.objectContaining({ channel: "WHATSAPP", channelAccountId: "wa1", recipientExternalId: "972521234567", body: "היי דנה", messageType: "text", humanAgent: true })]);
    expect(H.messages[0].metadata.outboundStart).toEqual({ requestId: null, newConversation: true });
    expect(H.audits).toEqual([expect.objectContaining({ action: "conversation.outbound_started", actorId: "u1", targetId: "c1" })]);
  });

  it("WhatsApp past 24h: free text refused with TEMPLATE_REQUIRED and the window, nothing written", async () => {
    H.lastInbound.set("wa1:972521234567", new Date(Date.now() - 30 * HOUR));
    const r = await post({ contactId: "k_wa", channelAccountId: "wa1", body: "hi" });
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: "TEMPLATE_REQUIRED", replyWindow: { mode: "template_only", open: false } });
    expect([H.conversations, H.messages, H.jobs]).toEqual([[], [], []]);
  });

  it("WhatsApp past 24h with the number's approved template: sent as a template; another number's template is refused", async () => {
    const ok = await post({ contactId: "k_wa", channelAccountId: "wa1", messageType: "template", templateId: "tp1", variables: { 1: "דנה" } });
    expect(ok.status).toBe(201);
    expect(H.jobs[0]).toMatchObject({ messageType: "template", templateName: "gotcha_reopen", templateLanguage: "he" });
    expect(H.messages[0].metadata.template).toEqual({ id: "tp1", name: "gotcha_reopen", language: "he" });
    const other = await post({ contactId: "k_wa", channelAccountId: "wa2", messageType: "template", templateId: "tp1" });
    expect(other.status).toBe(409);
    expect(other.body.code).toBe("TEMPLATE_NOT_USABLE");
  });

  it("Instagram past its window: REPLY_WINDOW_CLOSED (HUMAN_AGENT_TAG is off)", async () => {
    H.lastInbound.set("ig1:ig_77", new Date(Date.now() - 30 * HOUR));
    const r = await post({ contactId: "k_ig", channelAccountId: "ig1", body: "hi" });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("REPLY_WINDOW_CLOSED");
    expect(H.jobs).toEqual([]);
  });

  it("email: a new conversation needs a subject and goes out as a new thread with it", async () => {
    const none = await post({ contactId: "k_mail", channelAccountId: "gm1", body: "hello" });
    expect(none.status).toBe(400);
    expect(none.body.code).toBe("SUBJECT_REQUIRED");
    expect(H.conversations).toEqual([]);
    const r = await post({ contactId: "k_mail", channelAccountId: "gm1", body: "hello", subject: "Your order" });
    expect(r.status).toBe(201);
    expect(H.jobs[0]).toMatchObject({ channel: "GMAIL", emailThread: { subject: "Your order" }, emailReplyMode: "new" });
  });

  it("refused before anything is written: opted out, browser chat, another channel's number, a disconnected number", async () => {
    const cases: Array<[any, number, string]> = [
      [{ contactId: "k_out", channelAccountId: "wa1", body: "x" }, 409, "OPTED_OUT"],
      [{ contactId: "k_web", channelAccountId: "wa1", body: "x" }, 409, "BROWSER_ONLY"],
      [{ contactId: "k_wa", channelAccountId: "ig1", body: "x" }, 400, "CHANNEL_MISMATCH"],
      [{ contactId: "k_wa", channelAccountId: "wa_off", body: "x" }, 409, "CHANNEL_NOT_CONNECTED"],
      [{ contactId: "nope", channelAccountId: "wa1", body: "x" }, 404, "CONTACT_NOT_FOUND"],
    ];
    for (const [body, status, code] of cases) {
      const r = await post(body);
      expect([r.status, r.body.code]).toEqual([status, code]);
    }
    expect([H.conversations, H.messages, H.jobs]).toEqual([[], [], []]);
  });

  it("an open conversation is continued and taken over, never a second one", async () => {
    H.conversations.push({ id: "c_open", tenantId: "T", channel: "WHATSAPP", channelAccountId: "wa1", customerExternalId: "972521234567", status: "OPEN", assignedAgentId: null, handledBy: "ai", isHandedOver: false });
    H.lastInbound.set("wa1:972521234567", new Date(Date.now() - HOUR));
    const r = await post({ contactId: "k_wa", channelAccountId: "wa1", body: "hi" });
    expect(r.status).toBe(201);
    expect(H.conversations).toHaveLength(1);
    expect(H.takeovers).toEqual(["c_open"]);
    expect(H.conversations[0].assignedAgentId).toBe("u1");
    expect(H.messages[0].metadata.outboundStart.newConversation).toBe(false);
  });

  it("the same requestId twice is one send: the second returns the first", async () => {
    H.lastInbound.set("wa1:972521234567", new Date(Date.now() - HOUR));
    const body = { contactId: "k_wa", channelAccountId: "wa1", body: "hi", requestId: "req_12345678" };
    const a = await post(body);
    const b = await post(body);
    expect([a.status, b.status]).toEqual([201, 200]);
    expect(b.body.replayed).toBe(true);
    expect(b.body.data.message.id).toBe(a.body.data.message.id);
    expect(H.jobs).toHaveLength(1);
  });

  it("a refused send frees its requestId: the corrected send goes", async () => {
    H.lastInbound.set("wa1:972521234567", new Date(Date.now() - 30 * HOUR));
    const refused = await post({ contactId: "k_wa", channelAccountId: "wa1", body: "hi", requestId: "req_abcdefgh" });
    expect(refused.status).toBe(409);
    const ok = await post({ contactId: "k_wa", channelAccountId: "wa1", messageType: "template", templateId: "tp1", requestId: "req_abcdefgh" });
    expect(ok.status).toBe(201);
  });
});

describe("★ the number's health (2026-12-09)", () => {
  it("Meta BLOCKED: every send refused with NUMBER_BLOCKED and the health, nothing written", async () => {
    H.health.wa1 = { state: "blocked", paymentIssue: false, codes: [131031] };
    H.lastInbound.set("wa1:972521234567", new Date(Date.now() - 2 * HOUR));
    const r = await post({ contactId: "k_wa", channelAccountId: "wa1", body: "hi" });
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: "NUMBER_BLOCKED", health: { state: "blocked", codes: [131031], metaBlocked: true } });
    expect([H.conversations, H.messages, H.jobs]).toEqual([[], [], []]);
  });

  it("a payment failure in the last day: a template is refused with PAYMENT_ISSUE; a free reply in the window goes with a warning", async () => {
    H.health.wa1 = { state: "available", paymentIssue: true, codes: [] };
    const t = await post({ contactId: "k_wa", channelAccountId: "wa1", messageType: "template", templateId: "tp1", variables: { 1: "דנה" } });
    expect(t.status).toBe(409);
    expect(t.body.code).toBe("PAYMENT_ISSUE");
    expect(H.jobs).toEqual([]);
    H.lastInbound.set("wa1:972521234567", new Date(Date.now() - 2 * HOUR));
    const r = await post({ contactId: "k_wa", channelAccountId: "wa1", body: "hi" });
    expect(r.status).toBe(201);
    expect(r.body.data.warning).toBe("PAYMENT_ISSUE");
    expect(H.jobs).toHaveLength(1);
  });

  it("Meta LIMITED: the send goes with NUMBER_LIMITED; another number is not affected", async () => {
    H.health.wa1 = { state: "limited", paymentIssue: false, codes: [] };
    const r = await post({ contactId: "k_wa", channelAccountId: "wa1", messageType: "template", templateId: "tp1", variables: { 1: "x" } });
    expect(r.status).toBe(201);
    expect(r.body.data.warning).toBe("NUMBER_LIMITED");
    H.lastInbound.set("wa2:972521234567", new Date(Date.now() - 2 * HOUR));
    const ok = await post({ contactId: "k_wa", channelAccountId: "wa2", body: "hi" });
    expect(ok.status).toBe(201);
    expect(ok.body.data.warning).toBeUndefined();
  });

  it("reach shows each WhatsApp number's health; other channels carry none", async () => {
    H.health.wa2 = { state: "blocked", paymentIssue: false, codes: [368] };
    const res = await request(app).get("/api/contacts/k_wa/reach");
    const rows = res.body.data as any[];
    expect(rows.find((o) => o.channelAccountId === "wa1").health).toEqual({ state: "unknown", paymentIssue: false, codes: [], noCredit: false, metaWarning: false, metaBlocked: false });
    expect(rows.find((o) => o.channelAccountId === "wa2").health).toEqual({ state: "blocked", paymentIssue: false, codes: [368], noCredit: false, metaWarning: false, metaBlocked: true });
    expect(rows.find((o) => o.channel === "INSTAGRAM").health).toBeUndefined();
  });
});

describe("★ a customer who is no contact yet (typed address)", () => {
  it("the address as the contact row keeps it; only WhatsApp and email can be typed", () => {
    expect(addressFor("WHATSAPP", "+972 50-123-4567")).toEqual({ externalId: "972501234567", phone: "+972501234567" });
    expect(() => addressFor("WHATSAPP", "050-123-4567")).toThrow("ADDRESS_INVALID");
    expect(addressFor("GMAIL", " Dana@Example.TEST ")).toEqual({ externalId: "dana@example.test", email: "dana@example.test" });
    expect(() => addressFor("GMAIL", "not-an-email")).toThrow("ADDRESS_INVALID");
    expect(() => addressFor("INSTAGRAM", "someone")).toThrow("ADDRESS_CHANNEL_UNSUPPORTED");
  });
  it("WhatsApp: a new number has no window, so free text is refused and no contact is made", async () => {
    const r = await post({ channelAccountId: "wa1", address: "+972 54-999-0000", body: "hi" });
    expect([r.status, r.body.code]).toEqual([409, "TEMPLATE_REQUIRED"]);
    expect(H.contacts.find((c) => c.externalId === "972549990000")).toBeUndefined();
    expect(H.conversations).toEqual([]);
  });
  it("WhatsApp with a template: the contact, then a human-owned conversation, then the template", async () => {
    const r = await post({ channelAccountId: "wa1", address: "+972549990000", name: "Noa", messageType: "template", templateId: "tp1", variables: { "1": "Noa" } });
    expect(r.status).toBe(201);
    expect(H.contacts.at(-1)).toMatchObject({ channel: "WHATSAPP", externalId: "972549990000", phone: "+972549990000", displayName: "Noa", source: "outbound" });
    expect(H.conversations[0]).toMatchObject({ customerExternalId: "972549990000", handledBy: "human", assignedAgentId: "u1" });
    expect(H.jobs[0]).toMatchObject({ recipientExternalId: "972549990000", templateName: "gotcha_reopen" });
    expect(H.audits[0].metadata).toMatchObject({ newContact: true, newConversation: true });
  });
  it("an address that is already a contact uses it, never a second one", async () => {
    H.lastInbound.set("wa1:972521234567", new Date(Date.now() - HOUR));
    const before = H.contacts.length;
    const r = await post({ channelAccountId: "wa1", address: "+972521234567", body: "hi" });
    expect(r.status).toBe(201);
    expect(H.contacts).toHaveLength(before);
    expect(H.audits[0].metadata).toMatchObject({ contactId: "k_wa", newContact: false });
  });
  it("email: a new address needs a subject; with one, the contact and a new thread", async () => {
    expect((await post({ channelAccountId: "gm1", address: "new@shop.test", body: "Hello" })).body.code).toBe("SUBJECT_REQUIRED");
    expect(H.contacts.find((c) => c.externalId === "new@shop.test")).toBeUndefined();
    const r = await post({ channelAccountId: "gm1", address: "New@Shop.test", body: "Hello", subject: "Your quote" });
    expect(r.status).toBe(201);
    expect(H.contacts.at(-1)).toMatchObject({ channel: "GMAIL", externalId: "new@shop.test", email: "new@shop.test" });
    expect(H.jobs[0]).toMatchObject({ emailThread: { subject: "Your quote" }, emailReplyMode: "new" });
  });
});

describe("★ reach for a typed address", () => {
  const reach = (q: string) => request(app).get(`/api/contacts/reach-for-address?${q}`);
  it("a new WhatsApp number: no contact, template only, the templates with their text", async () => {
    const r = await reach("channelAccountId=wa1&address=%2B972%2054-999-0000");
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ contactId: null, channel: "WHATSAPP", address: "972549990000", channelAccountId: "wa1", mode: "template_only", refusal: null, openConversationId: null });
    expect(r.body.data.templates[0]).toMatchObject({ id: "tp1", body: "שלום {{1}}", placeholders: [{ key: "1", sample: null }] });
    expect(H.contacts.find((c) => c.externalId === "972549990000")).toBeUndefined();
  });
  it("an address that is a contact: its window and its open conversation", async () => {
    H.lastInbound.set("wa1:972521234567", new Date(Date.now() - HOUR));
    H.conversations.push({ id: "openwa", tenantId: "T", channel: "WHATSAPP", channelAccountId: "wa1", customerExternalId: "972521234567", status: "OPEN" });
    const r = await reach("channelAccountId=wa1&address=%2B972521234567");
    expect(r.body.data).toMatchObject({ contactId: "k_wa", mode: "free", openConversationId: "openwa" });
  });
  it("email: free, a subject asked for when nothing is open; an opted-out contact is refused", async () => {
    expect((await reach("channelAccountId=gm1&address=New%40Shop.test")).body.data).toMatchObject({ contactId: null, address: "new@shop.test", mode: "free", needsSubject: true });
    expect((await reach("channelAccountId=wa1&address=%2B972500000000")).body.data).toMatchObject({ contactId: "k_out", refusal: "OPTED_OUT", mode: null });
    expect((await reach("channelAccountId=wa_off&address=%2B972549990000")).body.data).toMatchObject({ refusal: "NO_CONNECTED_ACCOUNT" });
  });
  it("the initiate codes: a bad address, a channel that can't be typed, an unknown account", async () => {
    expect((await reach("channelAccountId=wa1&address=0541234567")).body.code).toBe("ADDRESS_INVALID");
    expect((await reach("channelAccountId=ig1&address=someone")).body.code).toBe("ADDRESS_CHANNEL_UNSUPPORTED");
    const r = await reach("channelAccountId=nope&address=%2B972549990000");
    expect([r.status, r.body.code]).toEqual([404, "CHANNEL_ACCOUNT_NOT_FOUND"]);
  });
});

describe("★ email on an open conversation", () => {
  beforeEach(() => { H.conversations.push({ id: "open1", tenantId: "T", channel: "GMAIL", channelAccountId: "gm1", customerExternalId: "dana@example.test", status: "OPEN", assignedAgentId: "u9" }); });
  it("replies in its thread: no subject needed, a subject sent is not used", async () => {
    const r = await post({ channelAccountId: "gm1", contactId: "k_mail", body: "Following up", subject: "ignored" });
    expect(r.status).toBe(201);
    expect(r.body.data.conversation.id).toBe("open1");
    expect(H.jobs[0]).toMatchObject({ emailReplyMode: "reply" });
    expect(H.jobs[0].emailThread).toBeUndefined();
  });
  it("a new thread only when the agent asks, with its subject", async () => {
    expect((await post({ channelAccountId: "gm1", contactId: "k_mail", body: "x", newThread: true })).body.code).toBe("SUBJECT_REQUIRED");
    await post({ channelAccountId: "gm1", contactId: "k_mail", body: "x", newThread: true, subject: "New order" });
    expect(H.jobs[0]).toMatchObject({ emailThread: { subject: "New order" }, emailReplyMode: "new", conversationId: "open1" });
  });
  it("reach: the open conversation's id, and no subject asked for on it", async () => {
    const r = await request(app).get("/api/contacts/k_wa/reach");
    const gm = r.body.data.find((o: any) => o.channelAccountId === "gm1");
    expect(gm).toMatchObject({ openConversationId: "open1" });
    expect(gm.needsSubject).toBeUndefined();
    expect(r.body.data.find((o: any) => o.channelAccountId === "wa1").openConversationId).toBeNull();
  });
});

describe("★ reach and search", () => {
  it("every channel row x connected account, with what may be sent now", async () => {
    H.lastInbound.set("wa1:972521234567", new Date(Date.now() - HOUR));
    H.lastInbound.set("ig1:ig_77", new Date(Date.now() - 30 * HOUR));
    const r = await request(app).get("/api/contacts/k_wa/reach");
    expect(r.status).toBe(200);
    const by = (ch: string, acc: string | null) => r.body.data.find((o: any) => o.channel === ch && o.channelAccountId === acc);
    expect(by("WHATSAPP", "wa1")).toMatchObject({ mode: "free", refusal: null, templates: [{ id: "tp1", name: "gotcha_reopen" }] });
    // The template as the customer reads it, and what the agent fills in (an agent can't read /api/templates).
    expect(by("WHATSAPP", "wa1").templates[0]).toMatchObject({ body: "שלום {{1}}", headerType: null, footer: null, buttons: [], placeholders: [{ key: "1", sample: null }] });
    expect(by("WHATSAPP", "wa2")).toMatchObject({ mode: "template_only", templates: [] });
    expect(r.body.data.some((o: any) => o.channelAccountId === "wa_off")).toBe(false);
    expect(by("INSTAGRAM", "ig1")).toMatchObject({ mode: "closed" });
    expect(by("GMAIL", "gm1")).toMatchObject({ mode: "free", needsSubject: true });
    expect(by("WEBCHAT", null)).toMatchObject({ mode: null, refusal: "BROWSER_ONLY" });
  });

  it("an opted-out channel is listed as refused", async () => {
    const r = await request(app).get("/api/contacts/k_out/reach");
    expect(r.body.data).toEqual([expect.objectContaining({ channel: "WHATSAPP", refusal: "OPTED_OUT", mode: null })]);
  });

  it("search folds the person's rows; under 2 characters returns nothing", async () => {
    const r = await request(app).get("/api/contacts/search").query({ q: "052-123 4567" });
    expect(r.status).toBe(200);
    expect(r.body.data).toHaveLength(1);
    expect(r.body.data[0].id).toBe("p1");
    expect(r.body.data[0].channels.map((c: any) => c.channel).sort()).toEqual(["GMAIL", "INSTAGRAM", "WEBCHAT", "WHATSAPP"]);
    expect((await request(app).get("/api/contacts/search").query({ q: "d" })).body).toEqual({ data: [], nextCursor: null });
  });
});
