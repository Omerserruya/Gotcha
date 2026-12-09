/** Meta removal acted on (services/meta-user-removal.service.ts, 2026-12-09). */
import { describe, it, expect, vi } from "vitest";
vi.mock("@chatcenter/shared", () => ({ prisma: {}, createWorker: vi.fn(), withCrossTenantAccess: (f: any) => f() }));
vi.mock("../services/channel-removal.service", () => ({ deleteChannelAccount: vi.fn(), disconnectChannelAccount: vi.fn() }));
import { runMetaUserRemoval, META_REMOVAL_ATTEMPTS } from "../services/meta-user-removal.service";

const mk = (req: any, accounts: any[]) => {
  const updates: any[] = [];
  const db = {
    dataDeletionRequest: { findUnique: async () => req, update: async (a: any) => { updates.push(a.data); return {}; } },
    channelAccount: { findMany: async ({ where }: any) => accounts.filter((a) => where.OR.some((o: any) => (o.platformMeta && a.platformMeta?.metaUserId === o.platformMeta.equals) || (o.channel === a.channel && o.externalId === a.externalId))) },
  };
  return { db, updates };
};
const accts = [
  { id: "p1", tenantId: "t1", channel: "MESSENGER", externalId: "page", platformMeta: { metaUserId: "42" } },
  { id: "i1", tenantId: "t2", channel: "INSTAGRAM", externalId: "42", platformMeta: null },
  { id: "o1", tenantId: "t1", channel: "MESSENGER", externalId: "other", platformMeta: { metaUserId: "9" } },
];

describe("meta user removal", () => {
  it("★ deletion: deletes the login's channels in every workspace (Instagram by its own id); completed with counts", async () => {
    const { db, updates } = mk({ id: "r1", kind: "deletion", app: "instagram", metaUserId: "42", status: "received" }, accts);
    const remove = vi.fn(async (a: any) => ({ ok: true as const, providerUnsubscribed: true, purge: { jobId: `channel-purge-${a.id}`, conversations: 3 } }));
    expect(await runMetaUserRemoval({ data: { requestId: "r1" } }, { db, remove })).toEqual({ status: "completed", channelsMatched: 2 });
    expect(remove.mock.calls.map((c: any) => c[0].id)).toEqual(["p1", "i1"]);
    expect(updates[0]).toMatchObject({ status: "completed", channelsMatched: 2, detail: { workspaces: 2, byChannel: { MESSENGER: 1, INSTAGRAM: 1 } } });
  });
  it("deauthorize disconnects, never deletes; the Facebook app does not match by Instagram id", async () => {
    const { db } = mk({ id: "r2", kind: "deauthorize", app: "facebook", metaUserId: "42", status: "received" }, accts);
    const remove = vi.fn(); const disconnect = vi.fn(async () => {});
    await runMetaUserRemoval({ data: { requestId: "r2" } }, { db, remove: remove as any, disconnect });
    expect(remove).not.toHaveBeenCalled();
    expect(disconnect.mock.calls.map((c: any) => c[0].id)).toEqual(["p1"]);
  });
  it("no channel: no_data; a purge that cannot be queued retries, and fails on the last attempt", async () => {
    const a = mk({ id: "r3", kind: "deletion", app: "facebook", metaUserId: "1", status: "received" }, accts);
    expect((await runMetaUserRemoval({ data: { requestId: "r3" } }, { db: a.db })).status).toBe("no_data");
    const b = mk({ id: "r4", kind: "deletion", app: "facebook", metaUserId: "42", status: "received" }, accts);
    const remove = vi.fn(async () => ({ ok: false as const, code: "CHANNEL_PURGE_UNAVAILABLE" as const }));
    await expect(runMetaUserRemoval({ data: { requestId: "r4" }, attemptsMade: 0 }, { db: b.db, remove })).rejects.toThrow("CHANNEL_PURGE_UNAVAILABLE");
    expect(b.updates).toEqual([]);
    await expect(runMetaUserRemoval({ data: { requestId: "r4" }, attemptsMade: META_REMOVAL_ATTEMPTS - 1 }, { db: b.db, remove })).rejects.toThrow();
    expect(b.updates[0]).toMatchObject({ status: "failed" });
  });
});
