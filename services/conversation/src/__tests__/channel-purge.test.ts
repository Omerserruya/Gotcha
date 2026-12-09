/** A deleted channel's conversations and people (lib/channel-purge.ts, Meta deletion item 2, 2026-12-09). */
import { describe, it, expect, vi, beforeEach } from "vitest";

const DB = vi.hoisted(() => ({ t: {} as Record<string, any[]>, erased: [] as string[], unlinked: [] as string[] }));
const isObj = (v: any) => v && typeof v === "object" && !Array.isArray(v);
const cond = (a: any, v: any): boolean => isObj(v) ? ("in" in v ? v.in.includes(a) : "not" in v ? a !== v.not : true) : a === v;
const match = (r: any, w: any = {}): boolean => Object.entries(w).every(([k, v]: any) => k === "OR" ? v.some((o: any) => match(r, o)) : cond(r[k], v));
vi.mock("@chatcenter/shared", () => {
  const model = (name: string) => ({
    findMany: async ({ where }: any = {}) => (DB.t[name] ?? []).filter((r) => match(r, where)),
    findFirst: async ({ where }: any = {}) => (DB.t[name] ?? []).find((r) => match(r, where)) ?? null,
    deleteMany: async ({ where }: any) => { const before = (DB.t[name] ?? []).length; DB.t[name] = (DB.t[name] ?? []).filter((r) => !match(r, where)); return { count: before - DB.t[name].length }; },
  });
  const names = ["conversation", "message", "scheduledMessage", "contact", "channelAccount", "historicalCustomer", "customerNote", "customerVerification", "knowledgeCandidateEvidence", "commerceLinkToken", "intelligenceFact", "intelligenceReview", "consentRecord"];
  const prisma: any = Object.fromEntries(names.map((n) => [n, model(n)]));
  prisma.$transaction = async (x: any) => (typeof x === "function" ? x(prisma) : Promise.all(x));
  return { prisma, withHistoricalRecords: (f: any) => f() };
});
vi.mock("../lib/erase-contact", () => ({ eraseContactFamily: async (_t: string, c: any) => { DB.erased.push(c.id); DB.t.contact = DB.t.contact.filter((x) => x.personId ? x.personId !== c.personId : x.id !== c.id); } }));
vi.mock("../lib/erase-uploads", async (orig) => ({ ...(await orig<any>()), removeUnnamedUploads: async (_t: string, n: string[]) => { DB.unlinked.push(...n); return { removed: n.length, missing: 0, kept: [], left: [] }; } }));
import { channelPurgePreview, purgeChannel, channelConversations } from "../lib/channel-purge";

const F = (n: number) => `/api/uploads/0f8fad5b-d9cb-469f-a165-${String(n).padStart(12, "0")}.jpg`;
beforeEach(() => {
  DB.erased = []; DB.unlinked = [];
  DB.t = {
    channelAccount: [{ id: "page1", tenantId: "t1", channel: "MESSENGER" }],
    conversation: [
      { id: "c1", tenantId: "t1", channelAccountId: "page1", channel: "MESSENGER", customerExternalId: "psidA", customerAvatarUrl: F(1) },
      { id: "c2", tenantId: "t1", channelAccountId: "page1", channel: "MESSENGER", customerExternalId: "psidB" },
      { id: "c3", tenantId: "t1", channelAccountId: "page1", channel: "MESSENGER", customerExternalId: "psidC" },
      { id: "c4", tenantId: "t1", channelAccountId: "wa1", channel: "WHATSAPP", customerExternalId: "972500000001" },
      { id: "c5", tenantId: "t1", channelAccountId: "page2", channel: "MESSENGER", customerExternalId: "psidC" },
      { id: "x1", tenantId: "t2", channelAccountId: "page1", channel: "MESSENGER", customerExternalId: "psidA" },
    ],
    message: [{ id: "m1", tenantId: "t1", conversationId: "c1", mediaUrl: F(2) }, { id: "m2", tenantId: "t1", conversationId: "c2", mediaUrl: null }, { id: "m4", tenantId: "t1", conversationId: "c4", mediaUrl: null }],
    scheduledMessage: [{ id: "s1", tenantId: "t1", conversationId: "c2", mediaUrl: null }],
    customerNote: [{ id: "n1", tenantId: "t1", conversationId: "c1" }, { id: "n4", tenantId: "t1", conversationId: "c4" }],
    // A: only here (erase). B: same person also on WhatsApp (trim). C: also on another page (keep).
    contact: [
      { id: "kA", tenantId: "t1", channel: "MESSENGER", externalId: "psidA", personId: "pA", avatarUrl: null },
      { id: "kB", tenantId: "t1", channel: "MESSENGER", externalId: "psidB", personId: "pB", avatarUrl: F(3) },
      { id: "kB2", tenantId: "t1", channel: "WHATSAPP", externalId: "972500000001", personId: "pB", avatarUrl: null },
      { id: "kC", tenantId: "t1", channel: "MESSENGER", externalId: "psidC", personId: null, avatarUrl: null },
    ],
    consentRecord: [{ id: "cr", tenantId: "t1", subjectType: "contact", subjectId: "kB" }],
  };
});

describe("channel purge", () => {
  it("preview: the channel's conversations, and who is erased, trimmed or kept", async () => {
    expect(await channelPurgePreview("t1", "page1")).toEqual({ conversations: 3, contacts: 2, contactsErased: 1, contactsTrimmed: 1, contactsKept: 1 });
    expect(await channelPurgePreview("t2", "page1")).toBeNull();
  });
  it("★ deletes the channel's conversations and their rows; erases, trims, keeps; never another channel's or workspace's", async () => {
    const snap = await channelConversations("t1", "page1");
    const progress: any[] = [];
    const r = await purgeChannel({ tenantId: "t1", channel: "MESSENGER", conversationIds: snap.ids, externalIds: snap.externalIds }, (p) => { progress.push(p); });
    expect(DB.t.conversation.map((c) => c.id).sort()).toEqual(["c4", "c5", "x1"]);
    expect(DB.t.message.map((m) => m.id)).toEqual(["m4"]);
    expect(DB.t.scheduledMessage).toEqual([]);
    expect(DB.t.customerNote.map((n) => n.id)).toEqual(["n4"]);
    expect(DB.erased).toEqual(["kA"]);
    expect(DB.t.contact.map((c) => c.id).sort()).toEqual(["kB2", "kC"]);
    expect(DB.t.consentRecord).toEqual([]);
    expect(DB.unlinked.sort()).toEqual([1, 2, 3].map((n) => F(n).split("/").pop()).sort());
    expect(r).toMatchObject({ conversations: 3, messages: 2, contactsErased: 1, contactsTrimmed: 1, contactsKept: 1 });
    expect(progress.at(-1)).toEqual({ phase: "done", done: 3, total: 3 });
  });
  it("a retry starts from the conversations still present", async () => {
    DB.t.conversation = DB.t.conversation.filter((c) => c.id !== "c1");
    const progress: any[] = [];
    await purgeChannel({ tenantId: "t1", channel: "MESSENGER", conversationIds: ["c1", "c2", "c3"], externalIds: ["psidB", "psidC"] }, (p) => { progress.push(p); });
    expect(progress[0]).toEqual({ phase: "conversations", done: 1, total: 3 });
  });
});
