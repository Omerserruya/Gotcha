/** Support gap 5 (2026-12-08): the model reads a deleted WhatsApp message as "(message deleted)" only. */
import { describe, it, expect, vi } from "vitest";
const H = vi.hoisted(() => ({ rows: [] as any[] }));
vi.mock("@chatcenter/shared", () => ({ prisma: { message: { findMany: vi.fn(async () => H.rows), findFirst: vi.fn(async () => null) } } }));
import { loadRecentHistory, withDeletedRedacted, DELETED_MESSAGE_TEXT } from "../services/conversation-history.service";

describe("★ deleted messages in the model's history", () => {
  it("★ a deleted photo with a caption: only the marker; other rows untouched (same object)", () => {
    const keep = { id: "a", direction: "INBOUND", body: "hi", metadata: {} };
    const gone = { id: "b", direction: "INBOUND", body: "my card 4580", messageType: "image", mediaUrl: "https://x/y.jpg", metadata: { deletedAt: "2026-12-08T14:00:00.000Z" } };
    const [a, b] = withDeletedRedacted([keep, gone] as any[]) as any[];
    expect(a).toBe(keep);
    expect(b).toMatchObject({ id: "b", body: DELETED_MESSAGE_TEXT, messageType: "text", mediaUrl: null });
    expect(DELETED_MESSAGE_TEXT).toBe("(message deleted)");
  });
  it("loadRecentHistory reads them so, oldest first", async () => {
    H.rows = [
      { id: "2", direction: "INBOUND", body: "secret", metadata: { deletedAt: "2026-12-08T14:00:00.000Z" } },
      { id: "1", direction: "OUTBOUND", body: "שלום", metadata: null },
    ];
    const out: any[] = await loadRecentHistory("T", "C", 2);
    expect(out.map((r) => [r.id, r.body])).toEqual([["1", "שלום"], ["2", DELETED_MESSAGE_TEXT]]);
  });
});
