/**
 * create-console-org (2026-12-06): the console's create from a shell. The secret comes only from a mode-600 file; the
 * dry run checks everything and creates nothing; the real run calls createTenantWithAdmin with the console's terms.
 */
import { describe, it, expect, vi } from "vitest";

vi.mock("@chatcenter/shared", () => ({ prisma: { tenant: { findUnique: vi.fn() } } }));
vi.mock("../routes/system", () => ({
  createTenantSchema: { safeParse: (b: any) => (b.adminEmail.includes("@") ? { success: true, data: { locale: "he", ...b } } : { success: false, error: { issues: [{ path: ["adminEmail"], message: "Invalid email" }] } }) },
  consoleBillingRefusal: (b: any) => (b.planVersionId ? null : "plan_not_found"),
}));
vi.mock("../services/tenant-creation.service", () => ({ createTenantWithAdmin: vi.fn() }));
vi.mock("../services/console-custom-app.service", () => ({ checkConsoleCustomApp: vi.fn(), attachConsoleCustomApp: vi.fn() }));
vi.mock("../lib/billing-internal", () => ({ callBilling: vi.fn() }));

import { parseArgs, readSecretFile, run, slugFrom, type Deps } from "../scripts/create-console-org";

const base = ["--name", "Theamitta Store", "--owner-email", "owner@example.com", "--owner-name", "Owner", "--first-charge", "2026-12-20"];
const app = ["--shop-domain", "9176hu-x7.myshopify.com", "--client-id", "cid123", "--install-link", "https://admin.shopify.com/x", "--secret-file", "/s.env"];

function deps(over: Partial<Deps> = {}): Deps & { [k: string]: any } {
  return {
    quote: vi.fn(async () => ({ ok: true, body: { data: { plan: { id: "plan_v7", key: "ai_workforce", version: 7 }, currency: "USD", fullAmount: "97.00", includedCredits: 1250, firstChargeAt: "2026-12-20" } } })),
    slugTaken: vi.fn(async () => false),
    checkApp: vi.fn(async (r: any) => ({ ok: true, value: r })) as any,
    create: vi.fn(async () => ({ status: 201, body: { data: {} }, created: { tenantId: "t_new", adminUserId: "u_owner" } })) as any,
    attach: vi.fn(async () => ({ shopifyCustomApp: { status: "link_sent" } })) as any,
    emailOutcome: vi.fn(async () => "sent"),
    ...over,
  };
}

describe("arguments and the secret file", () => {
  it("a slug from a latin name; --slug wins", () => {
    expect(slugFrom("Theamitta Store!")).toBe("theamitta-store");
    expect(parseArgs([...base, "--slug", "amitta"]).slug).toBe("amitta");
  });
  it("the secret file must be mode 600 and is never echoed", () => {
    expect(() => readSecretFile("/f", () => ({ mode: 0o100644 }), () => "CLIENT_SECRET=topsecretvalue")).toThrow(/mode 600 \(it is 644\)/);
    expect(readSecretFile("/f", () => ({ mode: 0o100600 }), () => "SHOP=x\nCLIENT_SECRET='topsecretvalue'\n")).toBe("topsecretvalue");
    try { readSecretFile("/f", () => ({ mode: 0o600 }), () => "SHOP=x"); } catch (e: any) { expect(e.message).not.toMatch(/topsecret/); }
  });
  it("--trial-days instead of a date, and the link from a mode-600 file", async () => {
    const d = deps();
    const args = parseArgs(["--name", "The Amitta", "--owner-email", "owner@example.com", "--owner-name", "Owner", "--trial-days", "14", "--shop-domain", "9176hu-x7.myshopify.com", "--client-id", "cid123", "--link-file", "/l", "--secret-file", "/s.env", "--dry-run"]);
    const lines = await run(args, d, () => "topsecretvalue", () => "https://admin.shopify.com/linkvalue");
    expect(d.quote).toHaveBeenCalledWith({ defaultPlan: true, billingInterval: "MONTHLY", monthlyCreditsOverride: null, trialDays: 14 });
    expect((d.checkApp as any).mock.calls[0][0].installLink).toBe("https://admin.shopify.com/linkvalue");
    expect(lines.join("\n")).not.toMatch(/linkvalue|topsecret/);
    await expect(run(parseArgs([...base, "--trial-days", "14", "--dry-run"]), deps())).rejects.toThrow(/one of --first-charge/);
  });
  it("a custom app needs all four parts", async () => {
    await expect(run(parseArgs([...base, "--shop-domain", "x.myshopify.com", "--dry-run"]), deps())).rejects.toThrow(/needs all of/);
  });
});

describe("the run", () => {
  it("dry run: quotes with the default plan, checks the app, creates nothing, prints no secret", async () => {
    const d = deps();
    const lines = await run(parseArgs([...base, ...app, "--dry-run"]), d, () => "topsecretvalue");
    expect(d.quote).toHaveBeenCalledWith({ defaultPlan: true, billingInterval: "MONTHLY", monthlyCreditsOverride: null, firstChargeAt: "2026-12-20" });
    expect(d.checkApp).toHaveBeenCalledWith({ shopDomain: "9176hu-x7.myshopify.com", clientId: "cid123", installLink: "https://admin.shopify.com/x", clientSecret: "topsecretvalue" });
    expect(d.create).not.toHaveBeenCalled();
    expect(lines.join("\n")).not.toMatch(/topsecret|owner@example/);
    expect(lines.at(-1)).toMatch(/DRY RUN/);
  });
  it("a billing refusal or a taken slug stops before anything is created", async () => {
    const d1 = deps({ quote: vi.fn(async () => ({ ok: false, body: { code: "first_charge_too_far" } })) });
    await expect(run(parseArgs(base), d1)).rejects.toThrow(/first_charge_too_far/);
    const d2 = deps({ slugTaken: vi.fn(async () => true) });
    await expect(run(parseArgs(base), d2)).rejects.toThrow(/slug_taken/);
    expect(d1.create).not.toHaveBeenCalled();
    expect(d2.create).not.toHaveBeenCalled();
  });
  it("real run: the console's create (CONSOLE_PLAN with the plan and date), then the app attached", async () => {
    const d = deps();
    const lines = await run(parseArgs([...base, ...app, "--credits", "2000"]), d, () => "topsecretvalue");
    const input = (d.create as any).mock.calls[0][0];
    expect(input).toMatchObject({ name: "Theamitta Store", slug: "theamitta-store", adminEmail: "owner@example.com", adminName: "Owner", locale: "he" });
    expect(input.billing).toMatchObject({ mode: "CONSOLE_PLAN", planVersionId: "plan_v7", billingInterval: "MONTHLY", firstChargeAt: "2026-12-20", monthlyCreditsOverride: 2000 });
    expect((d.attach as any).mock.calls[0].slice(0, 2)).toEqual(["t_new", "u_owner"]);
    expect(lines.join("\n")).toMatch(/CREATED tenant t_new, owner user u_owner\nonboarding email: sent[\s\S]*custom app attached: link_sent/);
    expect(d.emailOutcome).toHaveBeenCalledWith("t_new");
  });
});
