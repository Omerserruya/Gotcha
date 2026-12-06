import { describe, it, expect, vi } from "vitest";

const lots: Record<string, boolean> = { t_live: true };
vi.mock("@chatcenter/shared", () => ({
  withCrossTenantAccess: (fn: any) => fn(),
  periodKeyFor: (d: Date) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`,
  grantUnits: vi.fn(),
  prisma: {
    subscription: { findMany: vi.fn(async () => [
      { id: "s1", billableEntityId: "e1", planKey: "ai_workforce", planVersion: 7, trialEndsAt: new Date("2026-12-20T21:59:59Z"), creditsOverride: null, snapshotIncludedCredits: 1250 },
      { id: "s2", billableEntityId: "e2", planKey: "ai_workforce", planVersion: 7, trialEndsAt: new Date("2027-03-01T21:59:59Z"), creditsOverride: 2000, snapshotIncludedCredits: 1250 },
      { id: "s3", billableEntityId: "e3", planKey: "ai_workforce", planVersion: 7, trialEndsAt: new Date("2027-03-01T21:59:59Z"), creditsOverride: null, snapshotIncludedCredits: 1250 },
    ]) },
    billableEntityTenant: { findMany: vi.fn(async ({ where }: any) => [{ tenantId: { e1: "t_silent", e2: "t_override", e3: "t_live" }[where.billableEntityId as "e1"] }]) },
    aiUnitLot: { findFirst: vi.fn(async ({ where }: any) => (lots[where.tenantId] ? { unitsRemaining: "10" } : null)) },
  },
}));

import { run } from "../scripts/grant-missing-console-credits";
const NOW = new Date("2026-12-06T12:00:00Z");

describe("grant-missing-console-credits", () => {
  it("dry run: who has no live included credits, nothing granted", async () => {
    const grant = vi.fn();
    const rows = await run({ dryRun: true, tenants: [] }, NOW, { grant });
    expect(grant).not.toHaveBeenCalled();
    expect(rows.map((r) => [r.tenantId, r.outcome])).toEqual([["t_silent", "WOULD GRANT 1250"], ["t_override", "WOULD GRANT 2000"], ["t_live", "SKIPPED has live included credits"]]);
  });
  it("real run: the edit's grant (INCLUDED PLAN, its month, ends at the first charge), once per tenant", async () => {
    const grant = vi.fn(async () => ({ lotId: "lot1" }));
    await run({ dryRun: false, tenants: ["t_silent"] }, NOW, { grant: grant as any });
    expect(grant).toHaveBeenCalledTimes(1);
    expect((grant.mock.calls[0] as any[])[0]).toEqual({ tenantId: "t_silent", bucket: "INCLUDED", grantType: "PLAN", units: 1250, periodKey: "2026-12", expiresAt: new Date("2026-12-20T21:59:59Z"), source: "console:ai_workforce", includedAllowance: 1250 });
  });
});
