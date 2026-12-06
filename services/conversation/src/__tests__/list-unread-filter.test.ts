/**
 * "לא נקראו" (2026-11-26, Omer): GET /api/conversations?unread=true lists only the conversations unread for the
 * requesting person, by the unread rule (lib/unread-state), inside the list's own where, so a page, the keyset and the
 * total all see it.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const H = vi.hoisted(() => ({ ids: [] as string[], asked: [] as Array<[string, string]> }));
vi.mock("../lib/unread-state", async (orig) => ({
  ...((await orig()) as any),
  unreadConversationIds: async (tenantId: string, userId: string) => { H.asked.push([tenantId, userId]); return H.ids; },
}));
import { listWhere } from "../services/conversation.service";

beforeEach(() => { H.ids = []; H.asked = []; });
const idsClause = (w: any) => (w.AND ?? []).find((c: any) => c && c.id && "in" in c.id);

describe("★ the unread filter", () => {
  it("★ only the viewer's unread ids, beside every other filter", async () => {
    H.ids = ["c1", "c3"];
    const w = await listWhere("T", { unread: true, userId: "u1", channel: "WHATSAPP" as any, search: "dana" });
    expect(H.asked).toEqual([["T", "u1"]]);
    expect(idsClause(w)).toEqual({ id: { in: ["c1", "c3"] } });
    expect(w.channel).toBe("WHATSAPP");
    expect((w.AND ?? []).some((c: any) => c.OR?.some((o: any) => o.customerName))).toBe(true);
  });
  it("nothing unread: an empty match, never everything", async () => {
    const w = await listWhere("T", { unread: true, userId: "u1" });
    expect(idsClause(w)).toEqual({ id: { in: [] } });
  });
  it("no viewer: an empty match, and nobody's state is read", async () => {
    const w = await listWhere("T", { unread: true });
    expect(idsClause(w)).toEqual({ id: { in: [] } });
    expect(H.asked).toEqual([]);
  });
  it("without the filter: no unread read and no clause", async () => {
    const w = await listWhere("T", { userId: "u1" });
    expect(idsClause(w)).toBeUndefined();
    expect(H.asked).toEqual([]);
  });
});
