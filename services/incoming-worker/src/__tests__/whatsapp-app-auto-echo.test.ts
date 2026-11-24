/**
 * The WhatsApp Business app's AUTOMATIC message (away/greeting) is not the
 * owner taking over (prod Alea 2026-11-23).
 *
 * Alea's app answered out-of-hours customers with a 210-char away message
 * ("שלום ותודה שפניתם ל ALEA Design Studio... שירות הלקוחות שלנו סגור כרגע..."),
 * echoed 1-5 s around the customer's first message. The echo made each
 * conversation human, handed over and the owner's: no AI reply, no alert, and
 * through the 24h owner-recent rule the NEXT conversation too. Meta's echo has
 * no automated marker (27 raw prod payloads), and repeated texts are mostly
 * people's templates (GOTCHA, Smoovee), so the one rule is time: within 8 s of
 * the customer's inbound, before any business-side person wrote.
 *
 * The shapes below are the real ones: the away echo 1 s BEFORE the inbound and
 * 5 s after it; a person's first-message template with no inbound near it; a
 * person's quick reply 20 s after the inbound.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const DB = vi.hoisted(() => ({
  convs: [] as any[],
  msgs: [] as any[],
  handovers: [] as any[],
  recordHandover: [] as any[],
}));

function matches(row: any, where: any): boolean {
  return Object.entries(where ?? {}).every(([k, v]: [string, any]) => {
    if (k === "conversation") {
      const c = DB.convs.find((x) => x.id === row.conversationId);
      return !!c && matches(c, v);
    }
    if (k === "metadata") return (row.metadata ?? {})[v.path[0]] === v.equals;
    if (v && typeof v === "object" && !(v instanceof Date)) {
      if ("not" in v) return row[k] !== v.not;
      if ("gte" in v || "lte" in v || "lt" in v) {
        const t = new Date(row[k]).getTime();
        return (v.gte === undefined || t >= v.gte.getTime()) && (v.lte === undefined || t <= v.lte.getTime()) && (v.lt === undefined || t < v.lt.getTime());
      }
    }
    return (row[k] ?? null) === (v ?? null);
  });
}
const newest = (rows: any[]) => [...rows].sort((a, b) => +new Date(b.createdAt) - +new Date(a.createdAt))[0] ?? null;

const prisma = vi.hoisted(() => ({
  tenant: { findUnique: async () => ({ status: "ACTIVE" }) },
  channelAccount: { findUnique: async () => ({ id: "ca1", displayName: "ALEA Design", credentials: {} }), findMany: async () => [] },
  message: {
    findFirst: async (a: any) => newest(DB.msgs.filter((m) => matches(m, a.where))),
    create: async (a: any) => { const m = { id: `m${DB.msgs.length + 1}`, createdAt: new Date(), ...a.data }; DB.msgs.push(m); return m; },
  },
  conversation: {
    findFirst: async (a: any) => newest(DB.convs.filter((c) => matches(c, a.where))),
    create: async (a: any) => { const c = { id: `c-new${DB.convs.length}`, createdAt: new Date(), ...a.data }; DB.convs.push(c); return c; },
    update: async (a: any) => { const c = DB.convs.find((x) => x.id === a.where.id); Object.assign(c, a.data); return c; },
  },
  conversationHandover: { findFirst: async (a: any) => DB.handovers.find((h) => matches(h, a.where)) ?? null },
}));

vi.mock("@chatcenter/shared", () => ({
  prisma,
  publishEvent: async () => undefined,
  decryptCredentials: (v: any) => v,
  isInboundExcluded: async () => false,
  assignSoleMemberOnHandoff: async () => null,
  resolveContactByChannelId: async () => null,
  recordHandover: async (input: any) => {
    DB.recordHandover.push(input);
    const c = DB.convs.find((x) => x.id === input.conversationId);
    Object.assign(c, input.data ?? {}, { handledBy: input.to });
    return { id: "h1" };
  },
}));
vi.mock("@chatcenter/shared/src/lib/channel-account-reattach", () => ({ conversationAccountScope: async () => ({}) }));

import { processOutboundEcho } from "../services/outbound-echo.service";
import { awaitInboundNear, AUTO_ECHO_WINDOW_MS } from "../services/auto-echo.service";

const CUSTOMER = "972541111111";
const AWAY = "שלום ותודה שפניתם ל ALEA Design Studio. שירות הלקוחות שלנו סגור כרגע, נחזור אליכם בשעות הפעילות.";
const job = (at: Date, body = AWAY, id = "wamid.E1") => ({
  data: { tenantId: "t1", channel: "WHATSAPP", channelAccountId: "ca1", echo: { externalMessageId: id, customerExternalId: CUSTOMER, timestamp: at.toISOString(), contentType: "text", body, messageType: "text" } },
}) as any;
const aiConv = (o: any = {}) => ({ id: "c1", tenantId: "t1", channel: "WHATSAPP", customerExternalId: CUSTOMER, status: "OPEN", handledBy: null, isHandedOver: false, assignedAgentId: null, chatbotFlowId: null, chatbotNodeId: null, createdAt: new Date(), ...o });
const inbound = (at: Date, conversationId = "c1") => ({ id: `in${DB.msgs.length}`, tenantId: "t1", channel: "WHATSAPP", conversationId, direction: "INBOUND", messageType: "text", body: "היי, יש לכם במלאי?", createdAt: at });
const echoRow = () => DB.msgs.find((m) => m.externalMessageId === "wamid.E1");
const dividers = () => DB.msgs.filter((m) => m.messageType === "system");
const ago = (ms: number) => new Date(Date.now() - ms);

beforeEach(() => { DB.convs = []; DB.msgs = []; DB.handovers = []; DB.recordHandover = []; });

describe("★ the app's automatic message does not take over", () => {
  it("★ the away echo 1 s BEFORE the inbound (a new customer): it waits, lands in the inbound's conversation, and the AI keeps it", async () => {
    const echoAt = new Date();
    // The customer's message is processed a moment after the echo arrives.
    setTimeout(() => { DB.convs.push(aiConv()); DB.msgs.push(inbound(new Date(echoAt.getTime() + 1000))); }, 300);
    await processOutboundEcho(job(echoAt));
    expect(DB.convs).toHaveLength(1);
    expect(DB.convs[0]).toMatchObject({ id: "c1", isHandedOver: false, handledBy: null, assignedAgentId: null });
    expect(echoRow()).toMatchObject({ conversationId: "c1", direction: "OUTBOUND", body: AWAY, metadata: expect.objectContaining({ source: "whatsapp_business_app_auto", autoReason: "near_inbound" }) });
    expect(DB.recordHandover).toHaveLength(0);
    expect(dividers()).toHaveLength(0);
  }, 15_000);

  it("★ a returning customer at night: the away echo 1 s before the inbound, in their open AI conversation: automatic", async () => {
    const echoAt = new Date();
    DB.convs.push(aiConv({ handledBy: "ai_agent" }));
    setTimeout(() => { DB.msgs.push(inbound(new Date(echoAt.getTime() + 1000))); }, 300);
    await processOutboundEcho(job(echoAt));
    expect(echoRow().metadata.source).toBe("whatsapp_business_app_auto");
    expect(DB.recordHandover).toHaveLength(0);
  }, 15_000);

  it("★ a person's phone reply into an open AI conversation takes over within about 3 s, not 8 (nothing stops the AI while it waits)", async () => {
    DB.convs.push(aiConv({ handledBy: "ai_agent" }));
    DB.msgs.push(inbound(ago(40_000)));
    const t0 = Date.now();
    await processOutboundEcho(job(new Date(), "רגע, אני בודקת לך את זה מול המחסן."));
    expect(Date.now() - t0).toBeLessThan(4_500);
    expect(DB.recordHandover).toEqual([expect.objectContaining({ reason: "human_replied" })]);
  }, 15_000);

  it("★ the away echo 5 s after the inbound: kept as automatic, no takeover", async () => {
    const echoAt = ago(9_000);
    DB.convs.push(aiConv({ handledBy: "ai_agent" }));
    DB.msgs.push(inbound(new Date(echoAt.getTime() - 5_000)));
    await processOutboundEcho(job(echoAt));
    expect(echoRow().metadata.source).toBe("whatsapp_business_app_auto");
    expect(DB.convs[0]).toMatchObject({ handledBy: "ai_agent", isHandedOver: false });
    expect(DB.recordHandover).toHaveLength(0);
  });

  it("★ a person's first-message template with no inbound within 8 s: a takeover, as before", async () => {
    const echoAt = ago(9_000);
    await processOutboundEcho(job(echoAt, "היי! ראיתי שהתעניינת ב-GOTCHA, אשמח לספר לך איך זה עובד אצל חנויות כמוך."));
    expect(echoRow().metadata.source).toBe("whatsapp_business_app");
    expect(DB.convs[0]).toMatchObject({ isHandedOver: true, handledBy: "human" });
  });

  it("★ a person's quick reply 20 s after the inbound: a takeover", async () => {
    const echoAt = ago(9_000);
    DB.convs.push(aiConv({ handledBy: "ai_agent" }));
    DB.msgs.push(inbound(new Date(echoAt.getTime() - 20_000)));
    await processOutboundEcho(job(echoAt, "תודה על הפנייה! אני בודקת לך את זה עכשיו."));
    expect(echoRow().metadata.source).toBe("whatsapp_business_app");
    expect(DB.recordHandover).toEqual([expect.objectContaining({ to: "human", reason: "human_replied" })]);
    expect(dividers()[0]?.metadata).toMatchObject({ systemEvent: "whatsapp_app_takeover" });
  });

  it("within 8 s, but a person already wrote from the app earlier in this conversation: a takeover", async () => {
    const echoAt = ago(9_000);
    DB.convs.push(aiConv({ handledBy: "ai_agent" }));
    DB.msgs.push({ id: "old", conversationId: "c1", direction: "OUTBOUND", createdAt: ago(3_600_000), metadata: { source: "whatsapp_business_app" } });
    DB.msgs.push(inbound(new Date(echoAt.getTime() - 2_000)));
    await processOutboundEcho(job(echoAt));
    expect(echoRow().metadata.source).toBe("whatsapp_business_app");
    expect(DB.recordHandover).toHaveLength(1);
  });

  it("within 8 s, but the conversation was handed to a person before (returned to the AI since): a takeover", async () => {
    const echoAt = ago(9_000);
    DB.convs.push(aiConv({ handledBy: "ai_agent" }));
    DB.handovers.push({ conversationId: "c1", toHandler: "human" });
    DB.msgs.push(inbound(new Date(echoAt.getTime() - 2_000)));
    await processOutboundEcho(job(echoAt));
    expect(echoRow().metadata.source).toBe("whatsapp_business_app");
  });

  it("a system line (a divider) near the echo is no customer inbound: a takeover", async () => {
    const echoAt = ago(9_000);
    DB.convs.push(aiConv({ handledBy: "ai_agent" }));
    DB.msgs.push({ ...inbound(new Date(echoAt.getTime() - 2_000)), messageType: "system", body: "" });
    await processOutboundEcho(job(echoAt));
    expect(echoRow().metadata.source).toBe("whatsapp_business_app");
  });

  it("the inbound landed in another open conversation that a person has: decided there, a takeover", async () => {
    const echoAt = ago(9_000);
    DB.convs.push(aiConv({ id: "c1", handledBy: "ai_agent", createdAt: ago(3_600_000) }));
    DB.convs.push(aiConv({ id: "c2", handledBy: "human", isHandedOver: true, createdAt: ago(7_200_000) }));
    DB.msgs.push(inbound(new Date(echoAt.getTime() - 2_000), "c2"));
    await processOutboundEcho(job(echoAt));
    expect(echoRow()).toMatchObject({ conversationId: "c2" });
    expect(echoRow().metadata.source).toBe("whatsapp_business_app");
  });

  it("a person already owns it: stored as theirs, never automatic", async () => {
    const echoAt = ago(9_000);
    DB.convs.push(aiConv({ handledBy: "human", isHandedOver: true }));
    DB.msgs.push(inbound(new Date(echoAt.getTime() - 2_000)));
    await processOutboundEcho(job(echoAt));
    expect(echoRow().metadata.source).toBe("whatsapp_business_app");
  });

  it("the window holds on both sides at exactly 8 s, and not at 9 s", async () => {
    // gap > 0: the inbound came before the echo; gap < 0: after it.
    for (const [gap, auto] of [[AUTO_ECHO_WINDOW_MS, true], [AUTO_ECHO_WINDOW_MS + 1_000, false], [-AUTO_ECHO_WINDOW_MS, true], [-(AUTO_ECHO_WINDOW_MS + 1_000), false]] as const) {
      DB.convs = [aiConv({ handledBy: "ai_agent" })]; DB.msgs = []; DB.recordHandover = [];
      const echoAt = ago(12_000);
      DB.msgs.push(inbound(new Date(echoAt.getTime() - gap)));
      await processOutboundEcho(job(echoAt));
      expect(echoRow().metadata.source, `gap ${gap}`).toBe(auto ? "whatsapp_business_app_auto" : "whatsapp_business_app");
    }
  });
});

describe("awaitInboundNear", () => {
  it("polls until the window past the echo has run out, then gives up", async () => {
    let t = 1_000_000;
    const echoAt = new Date(t);
    const polls: number[] = [];
    const db = { message: { findFirst: async () => { polls.push(t); return null; } } };
    const r = await awaitInboundNear({ tenantId: "t1", channel: "WHATSAPP", customerExternalId: CUSTOMER }, echoAt, { db, now: () => t, sleep: async (ms) => { t += ms; } });
    expect(r).toBeNull();
    expect(polls[0]).toBe(1_000_000);
    expect(polls[polls.length - 1]).toBe(1_000_000 + AUTO_ECHO_WINDOW_MS);
  });
  it("an old echo (a redelivery) does not wait at all", async () => {
    let calls = 0;
    const db = { message: { findFirst: async () => { calls++; return null; } } };
    await awaitInboundNear({ tenantId: "t1", channel: "WHATSAPP", customerExternalId: CUSTOMER }, ago(60_000), { db, sleep: async () => { throw new Error("waited"); } });
    expect(calls).toBe(1);
  });
});
