/**
 * Support gap 5 (2026-12-08): a reaction or a revoke is applied to the message it names, on its metadata, with a
 * message:updated event; when that message is not stored, false (the caller keeps today's row).
 */
import { describe, it, expect, vi } from "vitest";
vi.mock("@chatcenter/shared", () => ({ prisma: {}, publishEvent: vi.fn(async () => undefined) }));
import { applyMessageEvent, nextReactions } from "../services/message-event.service";

function fakeDb(row: any) {
  const updates: any[] = [];
  return {
    updates,
    db: {
      message: {
        findFirst: vi.fn(async ({ where }: any) => (row && where.externalMessageId === row.externalMessageId && where.tenantId === row.tenantId ? row : null)),
        update: vi.fn(async (a: any) => { updates.push(a); row.metadata = a.data.metadata; return row; }),
      },
    },
  };
}
const AT = "2026-12-08T14:00:00.000Z";

describe("★ nextReactions", () => {
  it("one per side; a later one replaces it; an empty emoji removes it", () => {
    let r = nextReactions([], "INBOUND", "👍", AT);
    r = nextReactions(r, "OUTBOUND", "❤️", AT);
    r = nextReactions(r, "INBOUND", "😂", AT);
    expect(r).toEqual([{ emoji: "❤️", direction: "OUTBOUND", at: AT }, { emoji: "😂", direction: "INBOUND", at: AT }]);
    expect(nextReactions(r, "INBOUND", "", AT)).toEqual([{ emoji: "❤️", direction: "OUTBOUND", at: AT }]);
  });
});

describe("★ applyMessageEvent", () => {
  it("★ a revoke marks the original deleted, keeps its other metadata, and tells the inbox", async () => {
    const row = { id: "m1", tenantId: "t1", conversationId: "c1", externalMessageId: "wamid.T", metadata: { source: "x" } };
    const { db, updates } = fakeDb(row);
    const publish = vi.fn(async () => undefined);
    expect(await applyMessageEvent({ tenantId: "t1", event: { kind: "revoke", targetExternalId: "wamid.T" }, direction: "OUTBOUND", at: AT }, { db, publish })).toBe(true);
    expect(updates[0]).toEqual({ where: { id: "m1" }, data: { metadata: { source: "x", deletedAt: AT, deletedBy: "OUTBOUND" } } });
    expect(publish).toHaveBeenCalledWith({ event: "message:updated", tenantId: "t1", data: { tenantId: "t1", conversationId: "c1", messageId: "m1", change: "deleted", deletedAt: AT, reactions: [] } });
  });
  it("a second delivery of the revoke keeps the first time", async () => {
    const row = { id: "m1", tenantId: "t1", conversationId: "c1", externalMessageId: "wamid.T", metadata: { deletedAt: "2026-12-08T13:00:00.000Z", deletedBy: "INBOUND" } };
    const { db, updates } = fakeDb(row);
    await applyMessageEvent({ tenantId: "t1", event: { kind: "revoke", targetExternalId: "wamid.T" }, direction: "INBOUND", at: AT }, { db, publish: vi.fn(async () => undefined) });
    expect(updates[0].data.metadata.deletedAt).toBe("2026-12-08T13:00:00.000Z");
  });
  it("★ a reaction attaches to its target (emoji and side)", async () => {
    const row = { id: "m2", tenantId: "t1", conversationId: "c1", externalMessageId: "wamid.T", metadata: null };
    const { db, updates } = fakeDb(row);
    const publish = vi.fn(async () => undefined);
    expect(await applyMessageEvent({ tenantId: "t1", event: { kind: "reaction", targetExternalId: "wamid.T", emoji: "👍" }, direction: "INBOUND", at: AT }, { db, publish })).toBe(true);
    expect(updates[0].data.metadata).toEqual({ reactions: [{ emoji: "👍", direction: "INBOUND", at: AT }] });
    expect((publish.mock.calls[0] as any)[0].data).toMatchObject({ change: "reactions", reactions: [{ emoji: "👍", direction: "INBOUND", at: AT }] });
  });
  it("★ the message is not stored (or is another workspace's): false, nothing written", async () => {
    const row = { id: "m3", tenantId: "t2", conversationId: "c9", externalMessageId: "wamid.T", metadata: {} };
    const { db, updates } = fakeDb(row);
    const publish = vi.fn(async () => undefined);
    expect(await applyMessageEvent({ tenantId: "t1", event: { kind: "reaction", targetExternalId: "wamid.T", emoji: "👍" }, direction: "INBOUND", at: AT }, { db, publish })).toBe(false);
    expect(updates).toEqual([]);
    expect(publish).not.toHaveBeenCalled();
  });
});
