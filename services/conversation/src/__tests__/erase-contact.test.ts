/**
 * A person's erasure (lib/erase-contact.ts, 2026-12-09): besides the conversations, messages and contacts, the
 * import's historical_customers rows (SetNull FK: the name stayed) and the AI's profiles and briefs about the person go.
 * The client below records every call in order.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const H = vi.hoisted(() => ({ calls: [] as Array<{ op: string; where: any; historical: boolean }>, historical: false, removed: [] as string[][] }));

vi.mock("@chatcenter/shared", () => {
  const rec = (op: string, ret: any) => async (a: any) => { H.calls.push({ op, where: a?.where, historical: H.historical }); return typeof ret === "function" ? ret(a) : ret; };
  const tables: Record<string, any> = {
    contact: { findMany: rec("contact.findMany", (a: any) => (a.where.mergedIntoId ? [{ id: "m1", personId: null, externalId: "e-old", avatarUrl: null }] : [{ id: "c1", personId: "p1", externalId: "e1", avatarUrl: "/api/uploads/a1.jpg", phone: "+972 50-123-4567" }, { id: "c2", personId: "p1", externalId: "e2", avatarUrl: null }])), deleteMany: rec("contact.deleteMany", { count: 3 }) },
    conversation: { findMany: rec("conversation.findMany", [{ id: "v1", customerAvatarUrl: "/api/uploads/v1.jpg" }]), deleteMany: rec("conversation.deleteMany", { count: 1 }) },
    message: { findMany: rec("message.findMany", [{ mediaUrl: "/api/uploads/m1.png" }]), deleteMany: rec("message.deleteMany", { count: 4 }) },
    scheduledMessage: { findMany: rec("scheduledMessage.findMany", []) },
    consentRecord: { deleteMany: rec("consentRecord.deleteMany", { count: 0 }) },
    customerProfile: { deleteMany: rec("customerProfile.deleteMany", { count: 1 }) },
    customerBrief: { deleteMany: rec("customerBrief.deleteMany", { count: 2 }) },
    historicalCustomer: { deleteMany: rec("historicalCustomer.deleteMany", { count: 1 }) },
    tenantSetting: { deleteMany: rec("tenantSetting.deleteMany", { count: 0 }) },
    customerHistoricalMemory: { deleteMany: rec("customerHistoricalMemory.deleteMany", { count: 0 }) },
  };
  const prisma: any = { ...tables, $transaction: async (fn: any) => fn(tables) };
  return {
    prisma,
    withHistoricalRecords: async (fn: any) => { H.historical = true; try { return await fn(); } finally { H.historical = false; } },
  };
});
vi.mock("../lib/erase-uploads", () => ({
  uploadNameOf: (u: any) => (typeof u === "string" && u.startsWith("/api/uploads/") ? u.slice(13) : null),
  removeUnnamedUploads: async (_t: string, names: string[]) => { H.removed.push(names); return { removed: names.length, kept: [], left: [] }; },
}));

import { eraseContactFamily, aboutPerson } from "../lib/erase-contact";

beforeEach(() => { H.calls = []; H.removed = []; });

describe("eraseContactFamily", () => {
  it("removes the historical_customers rows BEFORE the conversations, and the profiles and briefs, tenant-scoped", async () => {
    const r = await eraseContactFamily("t1", { id: "c1", personId: "p1", externalId: "e1", avatarUrl: "/api/uploads/a1.jpg", phone: "+972 50-123-4567" });
    const ops = H.calls.map((c) => c.op);
    expect(ops.indexOf("historicalCustomer.deleteMany")).toBeLessThan(ops.indexOf("conversation.deleteMany"));
    const hist = H.calls.find((c) => c.op === "historicalCustomer.deleteMany")!.where;
    expect(hist.tenantId).toBe("t1");
    expect(hist.OR).toEqual(expect.arrayContaining([{ externalId: { in: ["e1", "e2"] } }, { conversationId: { in: ["v1"] } }, { contactId: { in: ["c1", "c2", "m1"] } }, { normalizedPhone: { in: ["972501234567"] } }]));
    for (const op of ["customerProfile.deleteMany", "customerBrief.deleteMany"]) {
      const w = H.calls.find((c) => c.op === op)!.where;
      expect(w.tenantId).toBe("t1");
      expect(w.OR).toEqual(expect.arrayContaining([{ contactId: { in: ["c1", "c2", "m1"] } }, { identityKey: { in: ["contact:c1", "contact:c2", "contact:m1"] } }, { personId: { in: ["p1"] } }, { identityKey: { in: ["person:p1"] } }]));
    }
    // Every call tenant-scoped, the conversation and message reads inside the history scope.
    for (const c of H.calls) expect(c.where?.tenantId).toBe("t1");
    expect(H.calls.filter((c) => /^(conversation|message)\./.test(c.op)).every((c) => c.historical)).toBe(true);
    expect(r).toMatchObject({ conversations: 1, messages: 4, contacts: 3, historicalCustomers: 1, profiles: 1, briefs: 2, uploadsRemoved: 3 });
    expect(H.removed[0].sort()).toEqual(["a1.jpg", "m1.png", "v1.jpg"]);
  });
  it("aboutPerson: no ids, no query (never a tenant-wide delete)", () => {
    expect(aboutPerson("t1", [], [])).toBeNull();
    expect(aboutPerson("t1", ["c1"], [])).toEqual({ tenantId: "t1", OR: [{ contactId: { in: ["c1"] } }, { identityKey: { in: ["contact:c1"] } }] });
  });
});
