/**
 * Support gap 5 (2026-12-08): a reaction or a revoke is applied to the message it names, on its metadata, with a
 * message:updated event; when that message is not stored, false (the caller keeps today's row).
 */
import { describe, it, expect, vi } from "vitest";
vi.mock("@chatcenter/shared", () => ({ prisma: {}, publishEvent: vi.fn(async () => undefined), storedUploadName: (s: unknown) => (typeof s === "string" && /^\/api\/uploads\/[0-9a-f-]{36}\.[a-z0-9]{1,8}$/i.test(s) ? s.slice("/api/uploads/".length) : null) }));
import { applyMessageEvent, nextReactions, eraseContentKeys } from "../services/message-event.service";

function fakeDb(row: any, sharedMedia = 0) {
  const updates: any[] = [];
  return {
    updates,
    db: {
      message: {
        findFirst: vi.fn(async ({ where }: any) => (row && where.externalMessageId === row.externalMessageId && where.tenantId === row.tenantId ? row : null)),
        update: vi.fn(async (a: any) => { updates.push(a); Object.assign(row, a.data); return row; }),
        count: vi.fn(async (a: any) => { if (!a?.where?.tenantId) throw new Error("[TenantGuard] Message.count blocked: where clause is missing tenantId"); return sharedMedia; }),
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
    expect(updates[0]).toEqual({ where: { id: "m1" }, data: { metadata: { source: "x", deletedAt: AT, deletedBy: "OUTBOUND" }, body: "", mediaUrl: null, fileName: null } });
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

describe("★ a revoke erases the content (Omer 2026-12-09), both directions", () => {
  const UP = "/api/uploads/0f6daf80-6dd8-4c9d-8c2b-2eef8129236f.jpg";
  for (const direction of ["INBOUND", "OUTBOUND"] as const) {
    it(`${direction}: body, media, file name and every content key go; the markers and reactions stay; the stored file is removed`, async () => {
      const row = {
        id: "m1", tenantId: "t1", conversationId: "c1", externalMessageId: "wamid.T", body: "my card is 4580", mediaUrl: UP, fileName: "photo.jpg",
        metadata: { source: "whatsapp", caption: "secret caption", media: { mime: "image/jpeg" }, unsupported: { raw: { text: "x" } }, translatedBody: "t", interactiveReply: { title: "Yes" }, reactions: [{ emoji: "👍", direction: "INBOUND", at: AT }] },
      };
      const { db } = fakeDb(row);
      const removeUpload = vi.fn(async () => undefined);
      expect(await applyMessageEvent({ tenantId: "t1", event: { kind: "revoke", targetExternalId: "wamid.T" }, direction, at: AT }, { db, publish: vi.fn(async () => undefined), removeUpload })).toBe(true);
      expect(row.body).toBe("");
      expect(row.mediaUrl).toBeNull();
      expect(row.fileName).toBeNull();
      expect(row.metadata).toEqual({ source: "whatsapp", reactions: [{ emoji: "👍", direction: "INBOUND", at: AT }], deletedAt: AT, deletedBy: direction });
      expect(JSON.stringify(row)).not.toMatch(/4580|secret caption|photo\.jpg/);
      expect(removeUpload).toHaveBeenCalledWith("0f6daf80-6dd8-4c9d-8c2b-2eef8129236f.jpg");
    });
  }
  it("a file another message still uses (a broadcast) is kept; a Meta link is never a file of ours", async () => {
    const shared = { id: "m1", tenantId: "t1", conversationId: "c1", externalMessageId: "wamid.T", body: "", mediaUrl: UP, metadata: {} };
    const a = fakeDb(shared, 3);
    const removeUpload = vi.fn(async () => undefined);
    await applyMessageEvent({ tenantId: "t1", event: { kind: "revoke", targetExternalId: "wamid.T" }, direction: "OUTBOUND", at: AT }, { db: a.db, publish: vi.fn(async () => undefined), removeUpload });
    expect(removeUpload).not.toHaveBeenCalled();
    const cdn = { id: "m2", tenantId: "t1", conversationId: "c1", externalMessageId: "wamid.T", body: "", mediaUrl: "https://lookaside.fbsbx.com/x", metadata: {} };
    await applyMessageEvent({ tenantId: "t1", event: { kind: "revoke", targetExternalId: "wamid.T" }, direction: "INBOUND", at: AT }, { db: fakeDb(cdn).db, publish: vi.fn(async () => undefined), removeUpload });
    expect(removeUpload).not.toHaveBeenCalled();
    expect(cdn.mediaUrl).toBeNull();
  });
  it("a revoke of a message not stored here: false, nothing changed", async () => {
    const row = { id: "m3", tenantId: "t1", conversationId: "c1", externalMessageId: "wamid.OTHER", body: "keep", mediaUrl: null, metadata: {} };
    const { db, updates } = fakeDb(row);
    expect(await applyMessageEvent({ tenantId: "t1", event: { kind: "revoke", targetExternalId: "wamid.T" }, direction: "INBOUND", at: AT }, { db, publish: vi.fn(async () => undefined) })).toBe(false);
    expect(updates).toHaveLength(0);
    expect(row.body).toBe("keep");
  });
  it("eraseContentKeys keeps operational keys", () => {
    expect(eraseContentKeys({ source: "x", aiGenerated: true, wamidStatus: "read", caption: "c", linkPreview: {}, deletedAt: AT })).toEqual({ source: "x", aiGenerated: true, wamidStatus: "read", deletedAt: AT });
  });
});

