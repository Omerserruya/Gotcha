/**
 * A caller lands on a customer card (2026-12-14): a new caller gets a VOICE contact, a known WhatsApp customer who
 * calls is found (no duplicate), and a repeat caller reuses their contact. The call's sessions are linked each time.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
vi.mock("@chatcenter/shared", () => ({ prisma: {}, unifyContact: vi.fn() }));
import { ensureVoiceCallerContact } from "../lib/voice-caller-contact";

type Row = { id: string; tenantId: string; channel: string; externalId: string; phone: string | null; mergedIntoId: string | null; createdAt: number };
let contacts: Row[];
let sessions: Array<{ tenantId: string; conversationId: string; customerId: string | null }>;
let conv: any;
const unify = vi.fn(async (_t: string, c: any) => c);

const matches = (c: Row, where: any) =>
  c.tenantId === where.tenantId && c.mergedIntoId === null
  && where.OR.some((o: any) => (o.phone ? String(c.phone ?? "").endsWith(o.phone.endsWith) : o.channel.in.includes(c.channel) && o.externalId.in.includes(c.externalId)));

const db = () => ({
  conversation: { findFirst: vi.fn(async (a: any) => (conv && a.where.id === conv.id && a.where.channel === "VOICE" ? conv : null)) },
  contact: {
    findMany: vi.fn(async (a: any) => contacts.filter((c) => matches(c, a.where)).sort((x, y) => x.createdAt - y.createdAt)),
    upsert: vi.fn(async (a: any) => {
      const k = a.where.tenantId_channel_externalId;
      const found = contacts.find((c) => c.tenantId === k.tenantId && c.channel === k.channel && c.externalId === k.externalId);
      if (found) return found;
      const row = { id: `k${contacts.length + 1}`, mergedIntoId: null, createdAt: Date.now(), ...a.create };
      contacts.push(row);
      return row;
    }),
    update: vi.fn(async () => ({})),
  },
  voiceCallSession: {
    updateMany: vi.fn(async (a: any) => {
      const hit = sessions.filter((s) => s.tenantId === a.where.tenantId && s.conversationId === a.where.conversationId && s.customerId === null);
      hit.forEach((s) => { s.customerId = a.data.customerId; });
      return { count: hit.length };
    }),
  },
});

beforeEach(() => {
  contacts = [];
  sessions = [{ tenantId: "t1", conversationId: "c1", customerId: null }];
  conv = { id: "c1", customerExternalId: "+972501234567", customerName: "+972501234567" };
  unify.mockClear();
});

describe("★ the caller's contact", () => {
  it("a new caller: one VOICE contact keyed by the E.164 number, phone set, no number as a name, person unified, call linked", async () => {
    const d = db();
    const out = await ensureVoiceCallerContact("t1", "c1", d, unify);
    expect(out).toEqual({ contactId: "k1", created: true, linkedSessions: 1 });
    expect(contacts[0]).toMatchObject({ channel: "VOICE", externalId: "+972501234567", phone: "+972501234567", displayName: null, source: "inbound:voice" });
    expect(unify).toHaveBeenCalledTimes(1);
    expect(sessions[0].customerId).toBe("k1");
  });

  it("★ a known WhatsApp customer calls: found by the WhatsApp id (no '+'), no duplicate", async () => {
    contacts.push({ id: "wa1", tenantId: "t1", channel: "WHATSAPP", externalId: "972501234567", phone: null, mergedIntoId: null, createdAt: 1 });
    const d = db();
    const out = await ensureVoiceCallerContact("t1", "c1", d, unify);
    expect(out).toEqual({ contactId: "wa1", created: false, linkedSessions: 1 });
    expect(d.contact.upsert).not.toHaveBeenCalled();
    expect(contacts).toHaveLength(1);
  });

  it("a known customer by a local phone column ('05...') is found too; another tenant's never is", async () => {
    contacts.push({ id: "other", tenantId: "t2", channel: "WHATSAPP", externalId: "972501234567", phone: null, mergedIntoId: null, createdAt: 0 });
    contacts.push({ id: "web1", tenantId: "t1", channel: "WEBCHAT", externalId: "sess_x", phone: "0501234567", mergedIntoId: null, createdAt: 2 });
    // A phone column in local form, and a lookalike whose last 7 digits match but whose number does not.
    contacts.push({ id: "near", tenantId: "t1", channel: "WEBCHAT", externalId: "sess_y", phone: "0521234567", mergedIntoId: null, createdAt: 1 });
    const d = db();
    const out = await ensureVoiceCallerContact("t1", "c1", d, unify);
    expect(out).toEqual({ contactId: "web1", created: false, linkedSessions: 1 });
    expect(d.contact.upsert).not.toHaveBeenCalled();
  });

  it("★ a repeat caller: the same VOICE contact, nothing new, the new call linked", async () => {
    await ensureVoiceCallerContact("t1", "c1", db(), unify);
    conv = { id: "c2", customerExternalId: "+972501234567", customerName: "דנה" };
    sessions.push({ tenantId: "t1", conversationId: "c2", customerId: null });
    const out = await ensureVoiceCallerContact("t1", "c2", db(), unify);
    expect(out).toEqual({ contactId: "k1", created: false, linkedSessions: 1 });
    expect(contacts).toHaveLength(1);
  });

  it("a withheld number, a non-VOICE conversation, or a failure: nothing made, never a throw", async () => {
    conv = { id: "c1", customerExternalId: "anonymous", customerName: null };
    expect(await ensureVoiceCallerContact("t1", "c1", db(), unify)).toBeNull();
    expect(await ensureVoiceCallerContact("t1", "nope", db(), unify)).toBeNull();
    conv = { id: "c1", customerExternalId: "+972501234567", customerName: null };
    const broken = db();
    broken.contact.findMany = vi.fn(async () => { throw new Error("db down"); });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await ensureVoiceCallerContact("t1", "c1", broken, unify)).toBeNull();
    expect(contacts).toHaveLength(0);
  });
});
