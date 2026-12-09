/** The Facebook login's app-scoped id captured at connect (channels.ts metaUserIdOf / withMetaUser, 2026-12-09). */
import { describe, it, expect, vi } from "vitest";
vi.mock("ioredis", () => ({ default: class { on = vi.fn(); async del() { return 0; } async get() { return null; } async set() { return "OK"; } } }));
vi.mock("axios", () => { const m = { get: vi.fn(), post: vi.fn(), delete: vi.fn() }; return { default: m, ...m }; });
import { metaUserIdOf, withMetaUser } from "../routes/channels";

describe("metaUserIdOf", () => {
  it("reads /me once per token; a failure or an odd id is null, never a throw", async () => {
    const get = vi.fn(async (_u: string, _c: any) => ({ data: { id: "10225" } }));
    expect(await metaUserIdOf("tokA", get)).toBe("10225");
    expect(await metaUserIdOf("tokA", get)).toBe("10225");
    expect(get).toHaveBeenCalledTimes(1);
    expect(get.mock.calls[0][0]).toMatch(/\/me$/);
    expect(await metaUserIdOf("tokB", async () => { throw new Error("400"); })).toBeNull();
    expect(await metaUserIdOf("tokC", async () => ({ data: { id: "abc" } }))).toBeNull();
    expect(await metaUserIdOf(null)).toBeNull();
  });
});
describe("withMetaUser", () => {
  it("merges the id into platformMeta; without one, the meta is unchanged", () => {
    expect(withMetaUser({ wabaId: "W" }, "1")).toEqual({ wabaId: "W", metaUserId: "1" });
    expect(withMetaUser(null, "1")).toEqual({ metaUserId: "1" });
    expect(withMetaUser({ wabaId: "W" }, null)).toEqual({ wabaId: "W" });
  });
});
