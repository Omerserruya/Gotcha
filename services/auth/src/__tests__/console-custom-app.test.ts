/**
 * A Shopify custom app attached when the console creates a workspace (2026-12-06), and its install link sent once
 * when the owner accepts the invite. The creation itself, the records and the mail are doubles: no database, no mail.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const H = vi.hoisted(() => ({
  records: new Map<string, any>(),
  created: [] as any[],
  sent: [] as any[],
  failWrite: false,
  failMail: false,
  users: [] as any[],
  tenant: { name: "Acme", defaultLocale: "he" } as any,
}));

vi.mock("@chatcenter/shared", async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    prisma: {
      tenant: { findUnique: async () => H.tenant },
      user: {
        findMany: async (a: any) => H.users.filter((u) => u.tenantId === a.where.tenantId && u.role === a.where.role && u.isActive === a.where.isActive),
        findFirst: async (a: any) => H.users.find((u) => u.id === a.where.id && u.tenantId === a.where.tenantId && u.isActive) ?? null,
      },
    },
    authenticate: (req: any, _r: any, n: any) => { req.user = { userId: "sa1", role: "SYSTEM_ADMIN" }; n(); },
    requireSystemAdmin: () => (_q: any, _s: any, n: any) => n(),
    crossTenantMiddleware: (_q: any, _s: any, n: any) => n(),
    listCustomAppRecords: async () => [...H.records.entries()].map(([tenantId, record]) => ({ tenantId, record })),
    readCustomAppRecord: async (t: string) => H.records.get(t) ?? null,
    writeCustomAppRecord: async (t: string, r: any) => { if (H.failWrite) throw Object.assign(new Error("db down"), { code: "P1001" }); H.records.set(t, r); },
    sealClientSecret: (s: string) => `sealed:${s}`,
  };
});
vi.mock("../services/tenant-creation.service", () => ({
  LICENSE_DOMAINS: [],
  createTenantWithAdmin: async (input: any) => {
    H.created.push(input);
    return {
      status: 201,
      created: { tenantId: "NEW", adminUserId: "admin1" },
      body: { data: { tenant: { id: "NEW", name: input.name, slug: input.slug, status: "PENDING_ADMIN_SETUP" }, admin: { id: "admin1", email: input.adminEmail, name: input.adminName } } },
    };
  },
}));
vi.mock("../services/notification.service", () => ({
  sendOnboardingEmail: async () => {},
  sendPaidOnboardingEmail: async () => {},
  sendShopifyCustomAppEmail: async (a: any) => { if (H.failMail) throw new Error("smtp"); H.sent.push(a); },
}));
vi.mock("../services/billing-provisioning.service", () => ({ createProvisioningRequest: async () => ({}), runProvisioning: async () => ({}), provisioningStatusForTenant: async () => ({}) }));
vi.mock("../services/nudge-engine.service", () => ({ scheduleOnboardingNudge: async () => {}, triggerNudgeNow: async () => {} }));
vi.mock("../services/onboarding-state.service", () => ({ listOnboardingSnapshots: async () => [], getOnboardingSnapshot: async () => null }));
vi.mock("../services/setup-link.service", () => ({ issueSetupLink: async () => null }));
vi.mock("../services/role-guard", () => ({ ownerRemainsWithout: async () => true }));

import systemRouter from "../routes/system";
import { sendConsoleLinkOnAcceptance } from "../services/console-custom-app.service";

const app = express();
app.use(express.json());
app.use("/api/system", systemRouter);

const SHOP = "acme-store.myshopify.com";
const LINK = "https://admin.shopify.com/oauth/install_custom_app?client_id=custom_client_1&signature=abc";
const APP = { shopDomain: SHOP, clientId: "custom_client_1", clientSecret: "shpss_secret_value", installLink: LINK };
const BODY = { name: "Acme", slug: "acme", adminEmail: "owner@acme.test", adminName: "Owner", billing: { planVersionId: "pv1" } };
const create = (shopifyCustomApp?: any) => request(app).post("/api/system/tenants").send(shopifyCustomApp === undefined ? BODY : { ...BODY, shopifyCustomApp });

beforeEach(() => {
  H.records.clear(); H.created = []; H.sent = []; H.failWrite = false; H.failMail = false;
  H.users = [{ id: "admin1", tenantId: "NEW", email: "owner@acme.test", role: "ADMIN", isActive: true }];
  H.tenant = { name: "Acme", defaultLocale: "he" };
  process.env.SHOPIFY_API_KEY = "official_client";
});

describe("creating a workspace with its Shopify custom app", () => {
  it("★ the record is written link_sent, the secret sealed, requested by the new admin; the 201 carries it without the secret", async () => {
    const r = await create(APP);
    expect(r.status).toBe(201);
    const rec = H.records.get("NEW");
    expect(rec).toMatchObject({
      status: "link_sent", shopDomain: SHOP, requestedBy: "admin1", clientId: "custom_client_1",
      clientSecretEnc: "sealed:shpss_secret_value", installLink: LINK, linkSentAt: null, origin: "console", linkEmailedAt: null,
    });
    expect(Date.parse(rec.linkExpiresAt) - Date.now()).toBeGreaterThan(6.9 * 24 * 3600_000);
    expect(r.body.data.shopifyCustomApp).toEqual({ status: "link_sent", shopDomain: SHOP, clientId: "custom_client_1", linkExpiresAt: rec.linkExpiresAt, origin: "console", linkEmailedAt: null });
    expect(JSON.stringify(r.body)).not.toMatch(/shpss_secret_value|sealed|install_custom_app/);
    // Nothing is emailed at creation: the owner has no way in yet.
    expect(H.sent).toEqual([]);
    // The creation never sees the app.
    expect(H.created[0].shopifyCustomApp).toBeUndefined();
  });

  it("a given future expiry is kept; a past one is a week from now", async () => {
    const future = new Date(Date.now() + 3 * 24 * 3600_000).toISOString();
    await create({ ...APP, linkExpiresAt: future });
    expect(H.records.get("NEW").linkExpiresAt).toBe(future);
    H.records.clear();
    await create({ ...APP, linkExpiresAt: "2020-01-01T00:00:00Z" });
    expect(Date.parse(H.records.get("NEW").linkExpiresAt) - Date.now()).toBeGreaterThan(6.9 * 24 * 3600_000);
  });

  it("without the block: no record, the body unchanged", async () => {
    const r = await create();
    expect(r.status).toBe(201);
    expect(H.records.size).toBe(0);
    expect(r.body.data).not.toHaveProperty("shopifyCustomApp");
    expect(Object.keys(r.body.data)).toEqual(["tenant", "admin"]);
    expect((await create(null)).status).toBe(201);
    expect(H.records.size).toBe(0);
  });

  it("★ a shop that is not .myshopify.com: 400 invalid_shop_domain, nothing created", async () => {
    for (const shopDomain of ["acme.com", "not a shop", "", undefined]) {
      const r = await create({ ...APP, shopDomain });
      expect(r.status).toBe(400);
      expect(r.body).toEqual({ error: "Invalid custom app", code: "invalid_shop_domain" });
    }
    expect(H.created).toEqual([]);
    expect(H.records.size).toBe(0);
  });

  it("a bad client id, secret or install link: its own code, nothing created", async () => {
    expect((await create({ ...APP, clientId: "a b" })).body.code).toBe("invalid_client_id");
    expect((await create({ ...APP, clientSecret: "x" })).body.code).toBe("invalid_client_secret");
    const bad = await create({ ...APP, installLink: "https://evil.example/install" });
    expect(bad.status).toBe(400);
    expect(bad.body).toEqual({ error: "Invalid custom app", code: "invalid_install_link" });
    expect((await create({ ...APP, installLink: "http://admin.shopify.com/x" })).body.code).toBe("invalid_install_link");
    expect(H.created).toEqual([]);
  });

  it("★ a client id in use (another workspace's live app, or the official app): client_id_in_use, nothing created", async () => {
    H.records.set("T2", { status: "installed", shopDomain: "other.myshopify.com", requestedAt: "x", requestedBy: null, clientId: "custom_client_1" });
    let r = await create(APP);
    expect(r.status).toBe(400);
    expect(r.body).toEqual({ error: "Invalid custom app", code: "client_id_in_use" });
    H.records.clear();
    expect((await create({ ...APP, clientId: "official_client" })).body.code).toBe("client_id_in_use");
    // A revoked app's client id is free again.
    H.records.set("T2", { status: "revoked", shopDomain: "other.myshopify.com", requestedAt: "x", requestedBy: null, clientId: "custom_client_1" });
    r = await create(APP);
    expect(r.status).toBe(201);
    expect(H.created).toHaveLength(1);
  });

  it("a shop another workspace holds a live record for: shop_in_use, nothing created", async () => {
    H.records.set("T2", { status: "requested", shopDomain: SHOP, requestedAt: "x", requestedBy: null });
    expect((await create(APP)).body).toEqual({ error: "Invalid custom app", code: "shop_in_use" });
    expect(H.created).toEqual([]);
  });

  it("the record not saved after the workspace exists: still 201, shopifyCustomApp null and not_saved", async () => {
    H.failWrite = true;
    const r = await create(APP);
    expect(r.status).toBe(201);
    expect(r.body.data.shopifyCustomApp).toBeNull();
    expect(r.body.data.shopifyCustomAppError).toBe("not_saved");
    expect(r.body.data.tenant.id).toBe("NEW");
  });
});

describe("the invite accepted sends a console-made link once", () => {
  const seed = (over: any = {}) => H.records.set("NEW", {
    status: "link_sent", shopDomain: SHOP, requestedAt: "x", requestedBy: "admin1", clientId: "custom_client_1", clientSecretEnc: "sealed:s",
    installLink: LINK, linkExpiresAt: new Date(Date.now() + 3600_000).toISOString(), linkSentAt: null, origin: "console", linkEmailedAt: null, ...over,
  });

  it("★ sends the install_link email to the admins in the workspace's language and stamps linkEmailedAt; a second acceptance sends nothing", async () => {
    seed();
    expect(await sendConsoleLinkOnAcceptance("NEW")).toBe(true);
    expect(H.sent).toHaveLength(1);
    expect(H.sent[0]).toMatchObject({ kind: "install_link", tenantId: "NEW", tenantName: "Acme", shopDomain: SHOP, to: "owner@acme.test", locale: "he", installLink: LINK });
    expect(Date.parse(H.records.get("NEW").linkEmailedAt)).toBeGreaterThan(Date.now() - 60_000);
    expect(H.records.get("NEW").clientSecretEnc).toBe("sealed:s");
    expect(await sendConsoleLinkOnAcceptance("NEW")).toBe(false);
    expect(H.sent).toHaveLength(1);
  });

  it("an expired link, a merchant-made record, another status, or no record: nothing sent", async () => {
    seed({ linkExpiresAt: new Date(Date.now() - 1000).toISOString() });
    expect(await sendConsoleLinkOnAcceptance("NEW")).toBe(false);
    seed({ origin: undefined });
    expect(await sendConsoleLinkOnAcceptance("NEW")).toBe(false);
    seed({ status: "installed" });
    expect(await sendConsoleLinkOnAcceptance("NEW")).toBe(false);
    H.records.clear();
    expect(await sendConsoleLinkOnAcceptance("NEW")).toBe(false);
    expect(H.sent).toEqual([]);
  });

  it("a mail failure never throws and leaves it unstamped (the next acceptance tries again)", async () => {
    seed();
    H.failMail = true;
    await expect(sendConsoleLinkOnAcceptance("NEW")).resolves.toBe(false);
    expect(H.records.get("NEW").linkEmailedAt).toBeNull();
  });

  it("the setup route calls it on both ways in: the first password and an existing one", () => {
    const src = readFileSync(join(__dirname, "../routes/setup-link.ts"), "utf8");
    const accept = src.slice(src.indexOf('router.post("/:token/accept"'), src.indexOf('router.post("/resend"'));
    const already = accept.slice(accept.indexOf('ready.status === "already_has_password"'), accept.indexOf('ready.status === "no_identity"'));
    expect(already).toContain("sendConsoleLinkOnAcceptance(link.tenantId)");
    const after = accept.slice(accept.indexOf("await markSetupLinkUsed(link.id)"));
    expect(after).toContain("sendConsoleLinkOnAcceptance(link.tenantId)");
    // Never awaited into the flow: it cannot delay or fail the setup.
    expect(accept).not.toContain("await sendConsoleLinkOnAcceptance");
  });
});
