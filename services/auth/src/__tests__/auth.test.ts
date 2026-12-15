import { describe, it, expect, vi, beforeEach } from "vitest";
import request from "supertest";
import express from "express";

// Mock shared package
// The barrel's real exports first (2026-12-14: an exhaustive list missed metaGraphBaseUrl, which the channel routes the
// app mounts read at import, and the whole file failed to load); the doubles below override them.
vi.mock("@chatcenter/shared", async () => {
  const actual = await vi.importActual<any>("@chatcenter/shared");
  const mockPrisma = {
    tenant: {
      findUnique: vi.fn(),
    },
    user: {
      findFirst: vi.fn(),
      findUnique: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      count: vi.fn().mockResolvedValue(0),
      delete: vi.fn(),
    },
    identity: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      create: vi.fn(),
      // The invite sets the identity's last workspace (12c68d8d7) and chains .catch on it.
      update: vi.fn().mockResolvedValue({}),
      upsert: vi.fn(),
    },
    departmentMember: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
    },
    conversation: {
      updateMany: vi.fn(),
    },
    auditLog: {
      create: vi.fn(),
    },
    // An invite resolves its role in this tenant and assigns it (G5,
    // 2026-10-11): no role given means the tenant's agent role.
    tenantRole: {
      findFirst: vi.fn().mockResolvedValue({ id: "role_agent", name: "Agent", builtinKey: "agent" }),
    },
    userRoleAssignment: {
      upsert: vi.fn().mockResolvedValue({}),
    },
    // GOTCHA-owned password-setup links. An invite mints one instead of mailing
    // an Authentik recovery URL, so this table is on the invite path now.
    setupLink: {
      create: vi.fn().mockResolvedValue({ id: "sl-1", expiresAt: new Date(Date.now() + 172_800_000) }),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      findUnique: vi.fn().mockResolvedValue(null),
    },
    $transaction: (fn: any) => fn(mockPrisma),
  };

  return {
    ...actual,
    prisma: mockPrisma,
    // Pass-through: the guard escape hatch just runs its thunk in tests.
    withCrossTenantAccess: (fn: any) => fn(),
    authenticate: (req: any, _res: any, next: any) => {
      req.user = { userId: "user-1", tenantId: "tenant-1", role: "ADMIN", email: "admin@test.com" };
      req.tenantId = "tenant-1";
      next();
    },
    resolveTenant: (req: any, _res: any, next: any) => {
      req.tenantId = req.tenantId || "tenant-1";
      next();
    },
    requireRole: (..._roles: string[]) => (_req: any, _res: any, next: any) => next(),
    requirePermission: (..._keys: string[]) => (_req: any, _res: any, next: any) => next(),
    requirePermissionOrRole: (..._args: string[]) => (_req: any, _res: any, next: any) => next(),
    // Plan-entitlement gates. Pass-through here: what they DENY is covered by
    // the resolver's own suite and the billing boundary tests, not by mocking
    // them into always-allow in a route test.
    requireEntitlement: (_feature: string) => (_req: any, _res: any, next: any) => next(),
    requireCapacity: (..._args: any[]) => (_req: any, _res: any, next: any) => next(),
    enforceMfaEnrollment: () => (_req: any, _res: any, next: any) => next(),
    validate: (_schema: any) => (_req: any, _res: any, next: any) => next(),
    resolveEffectiveLocale: vi.fn().mockReturnValue("en"),
    isSupportedLocale: vi.fn().mockReturnValue(true),
    SUPPORTED_LOCALES: ["en", "he"],
    getRedis: vi.fn(),
    // The Authentik admin client is the only identity surface GOTCHA calls.
    ensureIdentity: vi.fn(),
    createRecoveryLink: vi.fn(),
    deactivateIdentity: vi.fn(),
    deleteIdentity: vi.fn(),
    updateIdentity: vi.fn().mockResolvedValue(undefined),
    findIdentityBySubject: vi.fn(),
    setIdentityActive: vi.fn().mockResolvedValue(undefined),
    getUserLastLogin: vi.fn().mockResolvedValue(null),
    // The app's public origin. Setup links are built on it, so an exhaustive
    // mock of this barrel has to supply it or the invite path throws while
    // building the URL it is supposed to return.
    resolveAppPublicUrl: () => "https://app.test",
    getLastLoginBySubject: vi.fn().mockResolvedValue(null),
    terminateAllUserSessions: vi.fn().mockResolvedValue(0),
    // Shared audit primitive (fire-safe): no-op in tests.
    writeAudit: vi.fn().mockResolvedValue(undefined),
    auditUser: vi.fn().mockResolvedValue(undefined),
    auditSystem: vi.fn().mockResolvedValue(undefined),
    AuditAction: new Proxy({}, { get: (_t, prop) => String(prop) }),
    createServiceApp: (config: any) => {
      const app = express();
      app.use(express.json());
      app.get("/health", (_req, res) => res.json({ status: "ok", service: config.name }));
      return app;
    },
    startService: vi.fn(),
  };
});

// The invite path checks the inviter may grant the role (lib/grant-ceiling);
// that rule has its own tests. Here it never refuses.
vi.mock("../lib/grant-ceiling", () => ({
  actorOf: (req: any) => ({ userId: req.user?.userId, tenantId: req.tenantId, role: req.user?.role }),
  inviteRoleRefusal: async () => null,
}));

import authRoutes from "../routes/auth";
import agentRoutes from "../routes/agents";
import { prisma, ensureIdentity, createRecoveryLink, getUserLastLogin } from "@chatcenter/shared";

function createTestApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/auth", authRoutes);
  app.use("/api/agents", agentRoutes);
  return app;
}

describe("Auth Service", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // The point of the Authentik migration: GOTCHA exposes no endpoint that
  // accepts, sets, or resets a credential. These assert that absence, so the
  // endpoints cannot quietly come back.
  describe("legacy credential endpoints are gone", () => {
    it.each([
      ["/api/auth/login"],
      ["/api/auth/register"],
      ["/api/auth/refresh"],
      ["/api/auth/verify-magic-link"],
      ["/api/auth/change-password"],
      ["/api/auth/forgot-password"],
      ["/api/auth/reset-password"],
    ])("POST %s is not routed", async (path) => {
      const res = await request(createTestApp())
        .post(path)
        .send({ email: "a@b.com", password: "hunter2222" });
      expect(res.status).toBe(404);
    });
  });

  describe("GET /api/auth/me", () => {
    it("returns the GOTCHA profile for an authenticated identity", async () => {
      (prisma.user.findUnique as any).mockResolvedValue({
        id: "user-1",
        email: "admin@test.com",
        name: "Admin",
        role: "ADMIN",
        tenantId: "tenant-1",
        identityId: "idn-1",
        isActive: true,
        createdAt: new Date(),
      });
      (prisma.departmentMember.findFirst as any).mockResolvedValue(null);
      (prisma.tenant.findUnique as any).mockResolvedValue({ status: "ACTIVE", name: "Acme" });
      // Memberships list: this identity belongs to one tenant.
      (prisma.user.findMany as any).mockResolvedValue([
        {
          id: "user-1", role: "ADMIN", lastActiveAt: null, createdAt: new Date(),
          tenant: { id: "tenant-1", name: "Acme", slug: "acme", status: "ACTIVE", isActive: true },
        },
      ]);

      const res = await request(createTestApp()).get("/api/auth/me");

      expect(res.status).toBe(200);
      expect(res.body.user.email).toBe("admin@test.com");
      expect(res.body.tenantStatus).toBe("ACTIVE");
      expect(res.body.memberships).toHaveLength(1);
      expect(res.body.memberships[0].tenant.id).toBe("tenant-1");
      // Nothing credential- or identity-shaped may leave this endpoint.
      expect(res.body.user.password).toBeUndefined();
      expect(res.body.user.authentikSubject).toBeUndefined();
    });

    it("404s when the token resolves to no user", async () => {
      (prisma.user.findUnique as any).mockResolvedValue(null);
      const res = await request(createTestApp()).get("/api/auth/me");
      expect(res.status).toBe(404);
    });
  });

  describe("POST /api/agents (invitation)", () => {
    it("provisions an Authentik identity and returns a setup link", async () => {
      (prisma.user.findFirst as any).mockResolvedValue(null);
      (prisma.user.findUnique as any).mockResolvedValue(null);
      (ensureIdentity as any).mockResolvedValue({
        subject: "uuid-123", pk: 7, email: "new@test.com", username: "new@test.com",
      });
      // No local Identity exists yet - a fresh one is created.
      (prisma.identity.findUnique as any).mockResolvedValue(null);
      (prisma.identity.create as any).mockResolvedValue({ id: "idn-2", authentikSubject: "uuid-123" });
      (prisma.user.create as any).mockResolvedValue({
        id: "user-2", email: "new@test.com", name: "New", role: "AGENT", tenantId: "tenant-1",
      });
      (createRecoveryLink as any).mockResolvedValue("https://auth.example/flow/abc");

      const res = await request(createTestApp())
        .post("/api/agents")
        .send({ email: "new@test.com", name: "New" });

      expect(res.status).toBe(201);
      // A GOTCHA link, NOT the IdP's. Authentik's recovery token expires 30
      // minutes after it is minted, so an invitation carrying one directly was
      // dead half an hour after being sent (2026-08-06 incident). The IdP link
      // is now minted when the invitee clicks, which is why nothing here calls
      // createRecoveryLink.
      expect(res.body.setupLink).toMatch(/^https:\/\/app\.test\/api\/auth\/setup\/.+/);
      expect(createRecoveryLink).not.toHaveBeenCalled();

      // The membership row links the identity and carries no password and no
      // subject of its own (the subject lives on the Identity row).
      const created = (prisma.user.create as any).mock.calls[0][0].data;
      expect(created.identityId).toBe("idn-2");
      expect(created.authentikSubject).toBeUndefined();
      expect(created.password).toBeUndefined();
    });

    it("rejects a duplicate email in the same tenant", async () => {
      (prisma.user.findFirst as any).mockResolvedValue({ id: "existing" });

      const res = await request(createTestApp())
        .post("/api/agents")
        .send({ email: "dupe@test.com", name: "Dupe" });

      expect(res.status).toBe(409);
      // No identity should be minted for a rejected invite.
      expect(ensureIdentity).not.toHaveBeenCalled();
    });

    it("adds a MEMBERSHIP when the identity already exists in another tenant", async () => {
      (prisma.user.findFirst as any).mockResolvedValue(null);
      (ensureIdentity as any).mockResolvedValue({
        subject: "uuid-taken", pk: 9, email: "shared@test.com", username: "shared@test.com",
      });
      // The identity exists locally (belongs to tenant-9)...
      (prisma.identity.findUnique as any).mockResolvedValue({ id: "idn-9", authentikSubject: "uuid-taken" });
      // ...but has NO membership in tenant-1 yet.
      (prisma.user.findUnique as any).mockResolvedValue(null);
      (prisma.user.create as any).mockResolvedValue({
        id: "user-3", email: "shared@test.com", name: "Shared", role: "AGENT", tenantId: "tenant-1",
      });
      // The person has signed in before - no password-setup link is minted.
      (getUserLastLogin as any).mockResolvedValue("2026-07-01T00:00:00Z");

      const res = await request(createTestApp())
        .post("/api/agents")
        .send({ email: "shared@test.com", name: "Shared" });

      expect(res.status).toBe(201);
      expect(res.body.setupLink).toBeNull();
      expect(res.body.existingIdentity).toBe(true);
      const created = (prisma.user.create as any).mock.calls[0][0].data;
      expect(created.identityId).toBe("idn-9");
    });

    it("refuses a second membership for the same identity in the SAME tenant", async () => {
      (prisma.user.findFirst as any).mockResolvedValue(null);
      (ensureIdentity as any).mockResolvedValue({
        subject: "uuid-taken", pk: 9, email: "shared@test.com", username: "shared@test.com",
      });
      (prisma.identity.findUnique as any).mockResolvedValue({ id: "idn-9", authentikSubject: "uuid-taken" });
      // Already a member of tenant-1.
      (prisma.user.findUnique as any).mockResolvedValue({ id: "existing-member" });

      const res = await request(createTestApp())
        .post("/api/agents")
        .send({ email: "shared@test.com", name: "Shared" });

      expect(res.status).toBe(409); // duplicate membership is a CONFLICT, not a server error
      expect(prisma.user.create).not.toHaveBeenCalled();
    });
  });

  describe("GET /api/agents", () => {
    it("should list agents", async () => {
      (prisma.user.findMany as any).mockResolvedValue([
        { id: "a1", name: "Agent 1", email: "a1@test.com", isActive: true, createdAt: new Date(), _count: { conversations: 2 }, departmentMembers: [] },
      ]);

      const app = createTestApp();
      const res = await request(app).get("/api/agents");

      expect(res.status).toBe(200);
      expect(Array.isArray(res.body)).toBe(true);
      expect(res.body[0].name).toBe("Agent 1");
    });
  });
});
