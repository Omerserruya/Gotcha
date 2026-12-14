import { describe, it, expect, vi, beforeEach } from "vitest";

const db = vi.hoisted(() => ({
  user: { findFirst: vi.fn(), findUnique: vi.fn(), create: vi.fn() },
  identity: { findUnique: vi.fn(), update: vi.fn(), create: vi.fn() },
  tenant: { findUnique: vi.fn() },
}));
const lastLogin = vi.hoisted(() => vi.fn());
const setupLink = vi.hoisted(() => vi.fn());

vi.mock("@chatcenter/shared", () => ({
  prisma: db,
  withCrossTenantAccess: (fn: () => unknown) => fn(),
  ensureIdentity: vi.fn(async () => ({ pk: 7, subject: "sub-1", email: "person@example.com" })),
  setIdentityActive: vi.fn(),
  deleteIdentity: vi.fn(),
  updateIdentity: vi.fn(),
  findIdentityBySubject: vi.fn(),
  getUserLastLogin: lastLogin,
  terminateAllUserSessions: vi.fn(),
  resolveAppPublicUrl: () => "https://app.example",
}));
vi.mock("../services/notification.service", () => ({ sendTeamInviteEmail: vi.fn(async () => undefined) }));
vi.mock("../services/setup-link.service", () => ({ issueSetupLink: setupLink }));

import { inviteUser } from "../services/invitation.service";

describe("an invite opens the workspace it was sent for", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.user.findFirst.mockResolvedValue(null);
    db.user.findUnique.mockResolvedValue(null);
    db.identity.findUnique.mockResolvedValue({ id: "ident-1", authentikSubject: "sub-1", email: "person@example.com", name: "P" });
    db.identity.update.mockResolvedValue({ id: "ident-1" });
    db.user.create.mockResolvedValue({ id: "user-b", email: "person@example.com", name: "P", role: "ADMIN", tenantId: "tenant-b" });
    db.tenant.findUnique.mockResolvedValue({ name: "B" });
    setupLink.mockResolvedValue({ url: "https://app.example/setup/x" });
  });

  it("an identity that already works elsewhere signs in to the invited workspace next", async () => {
    lastLogin.mockResolvedValue(new Date());
    const r = await inviteUser("tenant-b", "person@example.com", "P", "ADMIN");
    expect(r.existingIdentity).toBe(true);
    expect(r.setupLink).toBeNull();
    expect(db.identity.update).toHaveBeenCalledWith({ where: { id: "ident-1" }, data: { lastTenantId: "tenant-b" } });
  });

  it("a new identity gets it too, and its setup link", async () => {
    lastLogin.mockResolvedValue(null);
    const r = await inviteUser("tenant-b", "person@example.com", "P");
    expect(r.setupLink).toBe("https://app.example/setup/x");
    expect(db.identity.update).toHaveBeenCalledWith({ where: { id: "ident-1" }, data: { lastTenantId: "tenant-b" } });
  });

  it("a failed write never fails the invite", async () => {
    lastLogin.mockResolvedValue(new Date());
    db.identity.update.mockImplementation(async (args: any) => {
      if (args?.data?.lastTenantId) throw new Error("db blip");
      return { id: "ident-1" };
    });
    const r = await inviteUser("tenant-b", "person@example.com", "P", "ADMIN");
    expect(r.user.id).toBe("user-b");
  });
});
