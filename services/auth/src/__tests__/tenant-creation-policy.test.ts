/**
 * Every organization has a plan, decided at creation (2026-12-05, Omer: a plan with a first charge date; POC is
 * retired from creation).
 *
 * The request cannot omit the decision, cannot carry a price, and cannot ask for a POC any more. The first charge date
 * is resolved by billing before anything is created, stored as a date, and re-sent unchanged by a repair.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createTenantSchema, consoleBillingRefusal } from "../routes/system";

const SRC = join(__dirname, "..");
const system = readFileSync(join(SRC, "routes/system.ts"), "utf8");
// The steps of a creation live in one function that the console route and the
// public sign-up both call (2026-11-22).
const creation = readFileSync(join(SRC, "services/tenant-creation.service.ts"), "utf8");

const WHO = { name: "Acme", slug: "acme", adminEmail: "a@acme.com", adminName: "A" };
const plan = (over: Record<string, unknown> = {}) => ({ ...WHO, billing: { planVersionId: "plan_123", ...over } });
const refusal = (body: any) => consoleBillingRefusal(createTenantSchema.parse(body).billing);

describe("the commercial decision is mandatory", () => {
  it("refuses a tenant with no billing block at all", () => {
    expect(createTenantSchema.safeParse(WHO).success).toBe(false);
  });

  it("refuses any mode other than the plan", () => {
    for (const mode of ["NONE", "TRIAL", "CUSTOM_PLAN", "MANUAL_CONTRACT", "FREE", ""]) {
      expect(createTenantSchema.safeParse(plan({ mode })).success, mode).toBe(false);
    }
  });

  it("a plan version is required", () => {
    expect(refusal({ ...WHO, billing: {} })).toBe("plan_not_found");
    expect(refusal(plan())).toBeNull();
    expect(refusal(plan({ mode: "PAID_PLAN" }))).toBeNull();
    // The previous console form's body still goes through (its extra flag is ignored).
    expect(refusal(plan({ mode: "PAID_PLAN", paymentRequiredBeforeAccess: true, commercialNote: "n" }))).toBeNull();
  });
});

describe("POC is retired from creation", () => {
  it("mode POC, or any POC field, is poc_retired", () => {
    expect(refusal(plan({ mode: "POC" }))).toBe("poc_retired");
    expect(refusal(plan({ pocCredits: 5000 }))).toBe("poc_retired");
    expect(refusal(plan({ pocExpiresAt: "2027-01-01T00:00:00Z" }))).toBe("poc_retired");
    expect(refusal(plan({ pocFeatureAreas: ["conversation"] }))).toBe("poc_retired");
  });
});

describe("the workspace's language (2026-10-24)", () => {
  it("absent: Hebrew, so a console without the field keeps working", () => {
    const r = createTenantSchema.safeParse(plan());
    expect(r.success && r.data.locale).toBe("he");
  });
  it("he or en, nothing else", () => {
    expect(createTenantSchema.safeParse({ ...plan(), locale: "en" }).success).toBe(true);
    expect(createTenantSchema.safeParse({ ...plan(), locale: "fr" }).success).toBe(false);
  });
  it("the shared creation stores it on the tenant and hands it to both emails", () => {
    const src = creation;
    expect(src).toContain('status: paid ? "PENDING_PAYMENT" : "PENDING_ADMIN_SETUP", defaultLocale: locale');
    expect(src).toContain("sendOnboardingEmail(result.tenant.id, adminEmail, adminName, name, slug, result.admin.id, locale)");
    expect(src).toMatch(/setupUrl: entry\?\.needsPassword \? entry\.actionUrl : null,\n\s+locale,/);
  });
});

describe("the console terms", () => {
  it("accepts interval, credits override, trial days or a date, and a discount", () => {
    const ok = plan({
      billingInterval: "ANNUAL", monthlyCreditsOverride: 3000, trialDays: 30, firstChargeAt: "2027-01-04",
      discount: { type: "PERCENT", value: 20, durationMonths: 12 },
    });
    expect(createTenantSchema.safeParse(ok).success).toBe(true);
    expect(createTenantSchema.safeParse(plan({ discount: { type: "FIXED", value: 100, durationMonths: null } })).success).toBe(true);
  });

  it("the date is a date, and the discount's months are 1/2/3/6/12 or forever", () => {
    expect(createTenantSchema.safeParse(plan({ firstChargeAt: "2027-01-04T10:00:00Z" })).success).toBe(false);
    expect(createTenantSchema.safeParse(plan({ discount: { type: "PERCENT", value: 20, durationMonths: 4 } })).success).toBe(false);
    expect(createTenantSchema.safeParse(plan({ discount: { type: "OTHER", value: 20, durationMonths: 1 } })).success).toBe(false);
    expect(createTenantSchema.safeParse(plan({ billingInterval: "WEEKLY" })).success).toBe(false);
  });

  it("rejects a smuggled price, credit or currency value", () => {
    // Not ignored - rejected. The override is the only credit figure, and billing bounds it.
    for (const field of ["price", "amount", "credits", "currency", "snapshotPrice"]) {
      expect(createTenantSchema.safeParse(plan({ [field]: 1 })).success, field).toBe(false);
    }
  });
});

describe("the route's own guarantees", () => {
  const create = creation.slice(creation.indexOf("export async function createTenantWithAdmin"));
  const route = system.slice(system.indexOf('router.post("/tenants"'), system.indexOf("// ─── Edit billing (first charge date)"));
  const edit = system.slice(system.indexOf('router.patch("/tenants/:id/billing"'), system.indexOf("// ─── Manual External Contract"));

  it("the console route creates through the one shared function and nothing else", () => {
    expect(route).toContain("await createTenantWithAdmin({");
    expect(route).toContain("res.status(outcome.status).json(outcome.body)");
    // A second copy of the steps in the route is how the two doors would drift.
    for (const step of ["tenant.create", "ensureIdentity", "createProvisioningRequest", "sendOnboardingEmail", "seedTenantRbac"]) {
      expect(route, step).not.toContain(step);
    }
  });

  it("the console route refuses a POC before anything, and always asks for a console plan", () => {
    expect(route.indexOf("consoleBillingRefusal(billing)")).toBeLessThan(route.indexOf("createTenantWithAdmin({"));
    expect(route).toContain('mode: "CONSOLE_PLAN"');
    expect(route).not.toContain('"PAID_PLAN"');
  });

  it("the public sign-up's POC is still checked BEFORE creating anything", () => {
    const beforeTenant = create.slice(0, create.indexOf("tx.tenant.create"));
    expect(beforeTenant).toContain("expiry_must_be_in_the_future");
    expect(beforeTenant).toContain("unknown_feature_domain");
  });

  it("never grants paid access on the paid path", () => {
    expect(create).not.toContain("setupPoc(");
    expect(create).not.toContain("grantUnits");
  });

  it("checks the console terms with billing BEFORE creating anything", () => {
    const beforeTenant = create.slice(0, create.indexOf("tx.tenant.create"));
    expect(beforeTenant).toContain('callBilling("console-quote"');
  });

  it("stores the resolved date (not days) in the durable request before calling billing", () => {
    expect(create.indexOf("createProvisioningRequest")).toBeLessThan(create.indexOf("runProvisioning"));
    expect(create).toContain('mode: "CONSOLE_PLAN"');
    expect(create).toContain("firstChargeAt: consoleTerms.firstChargeAt");
  });

  it("no payment page in front of a console tenant (only PAID_PLAN, which the console no longer sends, is PENDING_PAYMENT); a failure is repairable", () => {
    expect(create).toContain('const paid = billing.mode === "PAID_PLAN"');
    expect(create).toContain('status: paid ? "PENDING_PAYMENT" : "PENDING_ADMIN_SETUP"');
    expect(create).toContain("Tenant created but plan setup did not complete");
    expect(create).toContain("canRepair");
  });

  it("the edit goes through billing and refuses a POC", () => {
    expect(edit).toContain("requireSystemAdmin()");
    expect(edit).toContain('"poc_retired"');
    expect(edit).toContain('callBilling("console-billing"');
    expect(edit).toContain('action: "edit"');
  });

  it("a plan-less tenant can be given a paid plan, but a paying one cannot be re-pointed", () => {
    const assign = system.slice(system.indexOf('router.post("/tenants/:id/assign-paid-plan"'));
    expect(assign).toContain("TENANT_ALREADY_HAS_A_PLAN");
    expect(assign).toContain("resolveTenantPlanAccess");
    expect(assign.indexOf('status: "PENDING_PAYMENT"')).toBeLessThan(assign.indexOf("runProvisioning"));
  });

  it("repair is reachable for a POC or console tenant, which is never PENDING_PAYMENT", () => {
    const repair = system.slice(system.indexOf('router.post("/tenants/:id/repair-billing-provisioning"'));
    expect(repair).toContain('status.mode === "PAID_PLAN" && tenant.status !== "PENDING_PAYMENT"');
    expect(repair).toContain('status.mode === "CONSOLE_PLAN"');
  });
});
