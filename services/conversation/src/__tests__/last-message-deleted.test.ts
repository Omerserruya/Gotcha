/** A conversation whose last message was deleted since is previewed without its text (support gap 5, 2026-12-08). */
import { describe, it, expect, vi } from "vitest";
vi.mock("@chatcenter/shared", async (orig) => ({ ...((await orig()) as any), prisma: {} }));
import { deletedMessageIds } from "../services/conversation.service";

describe("★ deletedMessageIds", () => {
  it("only rows whose metadata says deleted; none asked, no read; a failed read, none", async () => {
    const db = { message: { findMany: vi.fn(async () => [{ id: "a", metadata: { deletedAt: "2026-12-08T14:00:00.000Z" } }, { id: "b", metadata: { reactions: [] } }, { id: "c", metadata: null }]) } };
    expect([...(await deletedMessageIds(["a", "b", "c"], db))]).toEqual(["a"]);
    expect(db.message.findMany).toHaveBeenCalledWith({ where: { id: { in: ["a", "b", "c"] } }, select: { id: true, metadata: true } });
    const none = { message: { findMany: vi.fn() } };
    expect((await deletedMessageIds([], none)).size).toBe(0);
    expect(none.message.findMany).not.toHaveBeenCalled();
    expect((await deletedMessageIds(["a"], { message: { findMany: vi.fn(async () => { throw new Error("db"); }) } })).size).toBe(0);
  });
});
