/**
 * complete_business_details (2026-12-15): a setup step for admins while the latest site scan ended PARTIAL and
 * returns, shipping or contact is still missing from what was learned; done once all three exist.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

const DB = vi.hoisted(() => ({ disc: null as any, role: "ADMIN" }));

vi.mock("@chatcenter/shared", async () => {
  const actual = await vi.importActual<any>("@chatcenter/shared");
  const none = { findFirst: async () => null, findMany: async () => [], findUnique: async () => null, count: async () => 0 };
  return {
    ...actual,
    authenticate: (req: any, _r: any, n: any) => { req.user = { userId: "u1", role: DB.role }; n(); },
    resolveTenant: (req: any, _r: any, n: any) => { req.tenantId = "T"; n(); },
    requireOnboardingOrActiveTenant: () => (_q: any, _s: any, n: any) => n(),
    // The real gate's fast path, without its resolver (no database here).
    requireRole: (...roles: string[]) => (req: any, res: any, n: any) => (roles.includes(req.user.role) || req.user.role === "SYSTEM_ADMIN" ? n() : res.status(403).json({})),
    prisma: {
      channelAccount: none, tenantIntegration: none, knowledgeDocument: none, aIAgent: none, conversation: none,
      user: none, billableEntityTenant: none, subscription: none, tenantToolPermission: none, tenantTool: none, businessPolicy: none,
      tenant: { findUnique: async () => ({ status: "PENDING_ONBOARDING", createdAt: new Date("2026-12-01") }) },
      businessDiscovery: { findUnique: async (a: any) => { if (a.where.tenantId !== "T") throw new Error("tenant guard"); if (DB.disc === "throw") throw new Error("db down"); return DB.disc; } },
    },
  };
});

import router from "../routes/setup-state";

const app = express();
app.use("/api", router);
const get = async () => (await request(app).get("/api/setup/state")).body.data;
const step = async () => (await get()).steps.find((s: any) => s.id === "complete_business_details");

const UPDATED = new Date("2026-12-15T12:00:00Z");
const disc = (status: string, policies: string[], contact: Record<string, unknown> = {}) => ({
  job: { status }, updatedAt: UPDATED,
  knowledge: { structured: { policies: policies.map((kind) => ({ kind })) } },
  communication: { contact },
});

beforeEach(() => { DB.disc = null; DB.role = "ADMIN"; });

describe("★ complete_business_details", () => {
  it("PARTIAL with shipping and contact missing: shown, not done, and never gating Go live", async () => {
    DB.disc = disc("PARTIAL", ["returns"]);
    expect(await step()).toMatchObject({ state: expect.stringMatching(/next|waiting/), completedAt: null });
    expect((await get()).goLive.blockedBy).not.toContain("complete_business_details");
  });
  it("done once returns, shipping and contact all exist, however they got there (a refund policy counts as returns)", async () => {
    DB.disc = disc("PARTIAL", ["refund", "shipping"], { phones: ["03-0000000"] });
    expect(await step()).toMatchObject({ state: "done", completedAt: UPDATED.toISOString() });
  });
  it("contact means an email, phone or WhatsApp; hours or an address alone are not", async () => {
    DB.disc = disc("PARTIAL", ["returns", "shipping"], { hours: "9-17", address: "x", emails: [] });
    expect((await step()).completedAt).toBeNull();
  });
  it("not part of setup when the latest scan did not end PARTIAL, or there was none", async () => {
    DB.disc = disc("COMPLETE", []);
    expect(await step()).toBeUndefined();
    DB.disc = null;
    expect(await step()).toBeUndefined();
  });
  it("a failed read leaves the step out and the rest of the setup state answers", async () => {
    DB.disc = "throw";
    const r = await request(app).get("/api/setup/state");
    expect(r.status).toBe(200);
    expect(r.body.data.steps.some((s: any) => s.id === "complete_business_details")).toBe(false);
  });
  it("admins only: an agent never sees it", async () => {
    DB.role = "AGENT";
    DB.disc = disc("PARTIAL", []);
    expect(await step()).toBeUndefined();
  });
});
