/**
 * set-charge-dates-from-poc (2026-12-06): the date is the POC end in Israel time, clamped to today + 365, a past or
 * same-day end skipped; the real run calls provisionConsoleBilling exactly as the console edit (no plan); the dry run
 * writes nothing; a refusal on one tenant does not stop the rest.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const subs: any[] = [];
const links: Record<string, string[]> = {};
vi.mock("@chatcenter/shared", () => ({
  withCrossTenantAccess: (fn: any) => fn(),
  prisma: {
    subscription: {
      findMany: vi.fn(async () => subs),
      findUnique: vi.fn(async ({ where }: any) => subs.find((s) => s.id === where.id) ?? null),
    },
    billableEntityTenant: { findMany: vi.fn(async ({ where }: any) => (links[where.billableEntityId] ?? []).map((tenantId) => ({ tenantId }))) },
    tenant: { findUnique: vi.fn(async () => ({ status: "ACTIVE" })) },
    aiUnitLot: { findMany: vi.fn(async ({ where }: any) => (where.tenantId === "t_live" ? [{ unitsRemaining: "4000", expiresAt: new Date("2027-01-31T00:00:00Z") }] : [])) },
  },
}));
vi.mock("../services/console-billing.service", async (orig) => {
  const real: any = await orig();
  return {
    ...real,
    defaultPlanVersionId: vi.fn(async () => "plan_v7"),
    consoleQuote: vi.fn(async (input: any) => {
      if (input.tenantId === "t_refused") throw new real.ConsoleBillingRefusal("subscription_in_dunning", 409);
      return { plan: { key: "ai_workforce", version: 7 }, currency: "USD", fullAmount: input.tenantId === "t_norate" ? "no_rate" : "97.00", planIncludedCredits: 1250, _trialEndsAt: real.israelEndOfDay(input.firstChargeAt) };
    }),
    editGuard: vi.fn(),
    chargeableCurrency: vi.fn(async (_c: string, amount: any) => amount !== "no_rate"),
    provisionConsoleBilling: vi.fn(),
  };
});

import { chooseDate, run } from "../scripts/set-charge-dates-from-poc";

// 2026-12-06 10:00 in Israel.
const NOW = new Date("2026-12-06T08:00:00Z");

describe("the first charge date from the POC end", () => {
  it("the POC end's Israel calendar date", () => {
    // 22:30 UTC on the 8th is already the 9th in Israel.
    expect(chooseDate(new Date("2026-12-08T22:30:00Z"), NOW)).toEqual({ kind: "set", date: "2026-12-09", clamped: false });
    expect(chooseDate(new Date("2027-03-15T10:00:00Z"), NOW)).toEqual({ kind: "set", date: "2027-03-15", clamped: false });
  });
  it("more than 365 days out is clamped to today + 365; exactly 365 is not", () => {
    expect(chooseDate(new Date("2099-12-31T00:00:00Z"), NOW)).toEqual({ kind: "set", date: "2027-12-06", clamped: true });
    expect(chooseDate(new Date("2027-12-06T10:00:00Z"), NOW)).toEqual({ kind: "set", date: "2027-12-06", clamped: false });
  });
  it("today, the past or no end: skipped", () => {
    expect(chooseDate(new Date("2026-12-06T20:00:00Z"), NOW)).toEqual({ kind: "skip", why: "poc_end_today_or_past" });
    expect(chooseDate(new Date("2026-11-30T00:00:00Z"), NOW)).toEqual({ kind: "skip", why: "poc_end_today_or_past" });
    expect(chooseDate(null, NOW)).toEqual({ kind: "skip", why: "no_poc_end" });
  });
});

describe("the run", () => {
  beforeEach(() => {
    subs.length = 0;
    for (const k of Object.keys(links)) delete links[k];
    const add = (id: string, end: string | null, tenant: string) => { subs.push({ id, billableEntityId: `e_${id}`, status: "ACTIVE", currentPeriodEnd: end ? new Date(end) : null }); links[`e_${id}`] = [tenant]; };
    add("s1", "2026-12-09T10:00:00Z", "t_live");
    add("s2", "2099-12-31T00:00:00Z", "t_empty");
    add("s3", "2026-12-01T00:00:00Z", "t_past");
    add("s4", "2027-01-15T00:00:00Z", "t_refused");
  });
  it("dry run: what each edit would do, nothing provisioned", async () => {
    const provision = vi.fn();
    const rows = await run({ dryRun: true, actor: "supervisor (Omer 06.12)", tenants: [] }, NOW, { provision });
    expect(provision).not.toHaveBeenCalled();
    expect(rows.map((r) => [r.tenantId, r.date, r.clamped, r.outcome])).toEqual([
      ["t_live", "2026-12-09", false, "WOULD SET ai_workforce v7"],
      ["t_empty", "2027-12-06", true, "WOULD SET ai_workforce v7 CLAMPED"],
      ["t_past", null, false, "SKIPPED poc_end_today_or_past"],
      ["t_refused", "2027-01-15", false, "REFUSED subscription_in_dunning"],
    ]);
    expect(rows[0].credits).toMatch(/^keeps 4000 \(expires 2027-01-31\); 1250\/month/);
    expect(rows[1].credits).toBe("gets 1250 now");
  });
  it("real run: the console edit's call, with no plan and the actor; a refusal does not stop the rest", async () => {
    const provision = vi.fn(async (i: any) => ({ firstChargeAt: i.firstChargeAt, quote: { plan: { key: "ai_workforce", version: 7 } } }));
    const rows = await run({ dryRun: false, actor: "supervisor (Omer 06.12)", tenants: [] }, NOW, { provision: provision as any });
    expect(provision.mock.calls.map((c: any[]) => c[0])).toEqual([
      { tenantId: "t_live", actor: "supervisor (Omer 06.12)", action: "edit", planVersionId: null, firstChargeAt: "2026-12-09" },
      { tenantId: "t_empty", actor: "supervisor (Omer 06.12)", action: "edit", planVersionId: null, firstChargeAt: "2027-12-06" },
    ]);
    expect(rows.map((r) => r.outcome)).toEqual(["SET ai_workforce v7 first charge 2026-12-09", "SET ai_workforce v7 first charge 2027-12-06 CLAMPED", "SKIPPED poc_end_today_or_past", "REFUSED subscription_in_dunning"]);
  });
  it("the dry run refuses what the edit's currency check would (no rate to convert the price)", async () => {
    subs.push({ id: "s5", billableEntityId: "e_s5", status: "ACTIVE", currentPeriodEnd: new Date("2027-02-01T00:00:00Z") }); links.e_s5 = ["t_norate"];
    const rows = await run({ dryRun: true, actor: "x", tenants: ["t_norate"] }, NOW, { provision: vi.fn() });
    expect(rows.map((r) => r.outcome)).toEqual(["REFUSED currency_not_chargeable"]);
  });
  it("--tenant limits the run", async () => {
    const rows = await run({ dryRun: true, actor: "x", tenants: ["t_empty"] }, NOW, { provision: vi.fn() });
    expect(rows.map((r) => r.tenantId)).toEqual(["t_empty"]);
  });
});
