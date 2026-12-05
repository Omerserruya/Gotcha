/**
 * A first charge date set in the console (2026-12-05, Omer) that passes with no card stops the AI, also while the
 * organization is still onboarding. Only with that explicit date: every other subscription behaves as before.
 * Database-free: the gate reads an in-memory tenant and subscription.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const H = vi.hoisted(() => ({ tenant: null as any, sub: null as any }));

vi.mock("../../prisma", () => ({
  prisma: {
    tenant: { findUnique: async () => H.tenant },
    billableEntityTenant: { findUnique: async () => (H.sub ? { entity: { subscription: H.sub } } : null) },
    plan: { findUnique: async () => ({ kind: "PUBLIC" }) },
  },
}));
vi.mock("../wallet", () => ({ getBalance: async () => ({ total: 1000 }) }));
vi.mock("../entitlement-resolver", () => ({ isEntitled: async () => true }));
vi.mock("../spend-window", () => ({ readPaygAccess: async () => null }));

import { checkPaidAccess } from "../entitlement-gate";

const NOW = new Date("2026-12-20T10:00:00Z");
const PAST = new Date("2026-12-19T21:59:59.999Z");
const FUTURE = new Date("2027-01-15T21:59:59.999Z");
const sub = (over: Record<string, unknown> = {}) => ({
  status: "TRIALING", enforcementEnabled: true, trialEndsAt: PAST, currentPeriodEnd: PAST,
  planKey: "ai_workforce", planVersion: 4, chargeDateSetAt: new Date("2026-12-05T08:00:00Z"), ...over,
});
const ask = () => checkPaidAccess({ tenantId: "T", assumeMode: "enforce", skipCreditCheck: true, now: NOW });

beforeEach(() => {
  H.tenant = { status: "ACTIVE" };
  H.sub = sub();
});

describe("a console first charge date", () => {
  it("passed with no card: the AI stops (trial_expired), on an active tenant", async () => {
    const d = await ask();
    expect(d.allowed).toBe(false);
    expect(d.reason).toBe("trial_expired");
  });

  it("passed while the tenant is still onboarding: the AI stops too", async () => {
    H.tenant = { status: "PENDING_ADMIN_SETUP" };
    const d = await ask();
    expect(d.allowed).toBe(false);
    expect(d.reason).toBe("trial_expired");
  });

  it("before the date the AI runs, onboarding or not", async () => {
    H.sub = sub({ trialEndsAt: FUTURE, currentPeriodEnd: FUTURE });
    expect((await ask()).allowed).toBe(true);
    H.tenant = { status: "PENDING_ADMIN_SETUP" };
    expect((await ask()).allowed).toBe(true);
  });

  it("charged (ACTIVE) after the date: the AI runs", async () => {
    H.sub = sub({ status: "ACTIVE", currentPeriodEnd: new Date("2027-01-19T21:59:59.999Z") });
    expect((await ask()).allowed).toBe(true);
  });
});

describe("no console date: exactly as before", () => {
  it("an onboarding tenant with an expired legacy trial is still served", async () => {
    H.tenant = { status: "PENDING_ADMIN_SETUP" };
    H.sub = sub({ chargeDateSetAt: null });
    expect((await ask()).allowed).toBe(true);
  });

  it("an active tenant with an expired legacy trial is refused as before", async () => {
    H.sub = sub({ chargeDateSetAt: null });
    expect((await ask()).reason).toBe("trial_expired");
  });
});
