import { describe, it, expect, vi } from "vitest";

vi.mock("@chatcenter/shared", () => ({ prisma: {}, withCrossTenantAccess: (f: any) => f(), writeDurableSetting: async () => undefined }));
vi.mock("../services/learning/daily-learning.service", () => ({ ENABLED_KEY: "learning:enabled" }));

import { planReenable, parseArgs, isOff } from "../scripts/learning-reenable";

const at = (iso: string) => new Date(iso);
const rows = [
  { tenantId: "t1", value: false, updatedAt: at("2026-12-09T15:00:00Z") },
  { tenantId: "t2", value: "false", updatedAt: at("2026-12-09T15:01:00Z") },
  { tenantId: "t3", value: "true", updatedAt: at("2026-12-09T15:02:00Z") },
  { tenantId: "t4", value: false, updatedAt: at("2026-11-01T10:00:00Z") },
];

describe("learning re-enable script", () => {
  it("clears only switched-off rows", () => {
    expect(isOff(false)).toBe(true);
    expect(isOff("false")).toBe(true);
    expect(isOff("true")).toBe(false);
    expect(planReenable(rows)).toEqual({ off: 3, skippedOlder: 0, clear: ["t1", "t2", "t4"] });
  });

  it("--since keeps a workspace switched off before then as it is", () => {
    expect(planReenable(rows, { since: at("2026-12-09T00:00:00Z") })).toEqual({ off: 3, skippedOlder: 1, clear: ["t1", "t2"] });
  });

  it("--tenant limits it to those workspaces", () => {
    expect(planReenable(rows, { tenants: ["t2", "t3"] })).toEqual({ off: 1, skippedOlder: 0, clear: ["t2"] });
  });

  it("dry by default; flags parse; a bad --since throws", () => {
    expect(parseArgs([])).toEqual({ apply: false, tenants: [], since: null });
    expect(parseArgs(["--apply", "--tenant", "a", "--tenant", "b", "--since", "2026-12-09T00:00:00Z"])).toEqual({ apply: true, tenants: ["a", "b"], since: at("2026-12-09T00:00:00Z") });
    expect(() => parseArgs(["--since", "nope"])).toThrow();
  });
});
