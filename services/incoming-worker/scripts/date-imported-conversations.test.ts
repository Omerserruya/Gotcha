/** The backfill that dates imported conversations by their last message (item 2, 2026-12-09). */
import { describe, it, expect, vi } from "vitest";

vi.mock("@chatcenter/shared", () => ({ prisma: {}, withCrossTenantAccess: (f: any) => f(), withHistoricalRecords: (f: any) => f() }));

import { planRow, parseArgs } from "./date-imported-conversations";

const at = new Date("2026-06-01T10:00:00Z");
const row = (o: any = {}) => ({ id: "c", tenantId: "t", lastMessageAt: null, closedAt: new Date("2026-12-01T00:00:00Z"), ...o });

describe("date-imported-conversations", () => {
  it("an undated row, or one closed on the import day, is dated", () => {
    expect(planRow(row(), at)).toBe("date");
    expect(planRow(row({ lastMessageAt: at }), at)).toBe("date");
  });
  it("already dated: nothing to do (re-running is a no-op)", () => {
    expect(planRow(row({ lastMessageAt: new Date(at), closedAt: new Date(at) }), at)).toBe("already_dated");
  });
  it("no message: left as it is", () => {
    expect(planRow(row(), null)).toBe("no_messages");
  });
  it("dry run unless --apply; --tenant repeats", () => {
    expect(parseArgs([])).toEqual({ apply: false, tenants: [] });
    expect(parseArgs(["--apply", "--tenant", "a", "--tenant", "b"])).toEqual({ apply: true, tenants: ["a", "b"] });
  });
});
