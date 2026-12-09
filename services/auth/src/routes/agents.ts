import { Router, Request, Response } from "express";
import { z } from "zod";
import {
  prisma,
  authenticate,
  resolveTenant,
  requireRole,
  requirePermissionOrRole,
  enforceMfaEnrollment,
  validate,
  requireCapacity,
  getRedis,
  resolveEffectiveLocale,
  isSupportedLocale,
  SUPPORTED_LOCALES,
  writeAudit,
  AuditAction,
  getLastLoginBySubject,
  normalizeE164,
  userMayApprove, readDurableSetting, writeDurableSetting, requirePermission,
  encryptCredentials,
  releasePrimaryIfRemoved,
  getInternalServiceKey,
} from "@chatcenter/shared";
import * as invitations from "../services/invitation.service";
import {
  BOT_IDLE_KEY, BOT_IDLE_GROUPS, BOT_IDLE_DELAY_MAX_MINUTES, BOT_IDLE_TEXT_MAX,
  botIdleDefaultOn, botIdleView, botIdleWithGroups, parseBotIdleRow,
} from "@chatcenter/shared/src/lib/bot-idle";
import { resolveInviteRoleStrict, ensureRoleAssignment } from "../services/invite-role.service";
import { actorOf, inviteRoleRefusal } from "../lib/grant-ceiling";
import { publicChannelAccount } from "../lib/channel-account-dto";
import { unsubscribeChannelAtProvider, sharesProviderSubscription } from "./channels";
import { deleteEmailTemplateFor } from "./email-template";

const router = Router();
// API-level MFA enforcement: a required-but-unenrolled caller is 403'd here, not
// just blocked by the client gate. Reference mount - the same one-liner should
// be added to the other services' protected routers to close the API path fully.
router.use(authenticate, resolveTenant, enforceMfaEnrollment());

router.get("/", async (req: Request, res: Response) => {
  try {
    const agents = await prisma.user.findMany({
      where: { tenantId: req.tenantId!, role: "AGENT" },
      select: {
        id: true, name: true, email: true, isActive: true, createdAt: true,
        phoneNumber: true,
        _count: { select: { conversations: { where: { status: { not: "CLOSED" } } } } },
        departmentMembers: {
          select: { departmentId: true, departmentRole: true, department: { select: { name: true } } },
          orderBy: { createdAt: "asc" as const },
        },
      },
    });
    // Multi-department membership: `departments` carries the full list; the
    // singular fields stay (first membership) for legacy consumers.
    const data = agents.map((a) => {
      const { departmentMembers, ...rest } = a;
      const first = departmentMembers[0];
      return {
        ...rest,
        departments: departmentMembers.map((m) => ({
          departmentId: m.departmentId,
          departmentRole: m.departmentRole,
          departmentName: m.department?.name || null,
        })),
        departmentId: first?.departmentId || null,
        departmentRole: first?.departmentRole || null,
        departmentName: first?.department?.name || null,
      };
    });
    res.json(data);
  } catch (err) {
    console.error("List agents error:", err);
    res.status(500).json({ error: "Failed to list agents" });
  }
});

// Login/invitation status for the tenant's members (admin only, lazy-loaded by
// the Users page so the main list stays fast). For each user we ask Authentik
// for last_login in one call and derive a status:
//   disabled       - GOTCHA isActive=false
//   invited        - active, never signed in (invite pending / link unused)
//   active         - active, has signed in (returns lastLogin)
router.get("/login-status", requirePermissionOrRole("settings:members:manage", "ADMIN"), async (req: Request, res: Response) => {
  try {
    const users = await prisma.user.findMany({
      where: { tenantId: req.tenantId!, role: "AGENT" },
      select: { id: true, isActive: true, identity: { select: { authentikSubject: true } } },
    });
    const entries = await Promise.all(users.map(async (u) => {
      let lastLogin: string | null = null;
      if (u.identity?.authentikSubject) {
        try { lastLogin = await getLastLoginBySubject(u.identity.authentikSubject); } catch { /* best-effort */ }
      }
      const status = !u.isActive ? "disabled" : lastLogin ? "active" : "invited";
      return [u.id, { status, lastLogin }] as const;
    }));
    res.json(Object.fromEntries(entries));
  } catch (err) {
    console.error("Login status error:", err);
    res.status(500).json({ error: "Failed to load login status" });
  }
});

// Invite a new agent (admin only).
//
// No password is accepted: an admin cannot choose someone else's credential.
// We create the identity in Authentik and hand back a one-time setup link that
// the invitee uses to set their own password there.
const inviteAgentSchema = z.object({
  email: z.string().email(),
  name: z.string().min(1),
  // Zero, one or many departments. Every id is validated against the ACTIVE
  // tenant below - ids arriving from frontend state are never trusted as-is.
  departmentIds: z.array(z.string().min(1)).max(20).optional(),
  // A TenantRole id, or a built-in keyword ("AGENT", "ADMIN"). Absent means
  // agent, as before. Resolved against THIS tenant (invite-role.service) and
  // never above the inviter's own role (lib/grant-ceiling), 2026-10-11.
  role: z.string().min(1).max(64).optional(),
});

// Seat limit. Counts ACTIVE members only, so deactivating someone frees their
// seat rather than permanently consuming it.
router.post(
  "/",
  requirePermissionOrRole("settings:members:manage", "ADMIN"),
  requireCapacity("limit:users", (tenantId) => prisma.user.count({ where: { tenantId, isActive: true } })),
  validate(inviteAgentSchema),
  async (req: Request, res: Response) => {
  try {
    const { email, name, departmentIds } = req.body as { email: string; name: string; departmentIds?: string[] };
    // Validate EVERY requested department against the active tenant first -
    // a foreign/unknown id fails the whole invite (no partial memberships).
    const wantedDepts = Array.from(new Set(departmentIds ?? []));
    if (wantedDepts.length > 0) {
      const found = await prisma.department.findMany({
        where: { id: { in: wantedDepts }, tenantId: req.tenantId! },
        select: { id: true },
      });
      if (found.length !== wantedDepts.length) {
        res.status(400).json({ error: "One or more departments do not belong to this workspace" });
        return;
      }
    }
    const resolved = await resolveInviteRoleStrict(req.tenantId!, (req.body as { role?: string }).role ?? "AGENT");
    if (!resolved) {
      res.status(400).json({ error: "unknown_role", code: "UNKNOWN_ROLE" });
      return;
    }
    const refusal = await inviteRoleRefusal(actorOf(req), req.tenantId!, resolved);
    if (refusal) {
      res.status(refusal.status).json({ error: refusal.error, code: refusal.code, ...(refusal.missing ? { missing: refusal.missing } : {}) });
      return;
    }
    const result = await invitations.inviteUser(req.tenantId!, email, name, resolved.coarse);
    // Both role systems, as every invite path does: the coarse enum above and
    // the real assignment here.
    await ensureRoleAssignment(result.user.id, resolved.tenantRoleId, (req as any).user?.userId ?? null);
    if (wantedDepts.length > 0) {
      await prisma.departmentMember.createMany({
        data: wantedDepts.map((departmentId) => ({
          tenantId: req.tenantId!,
          userId: result.user.id,
          departmentId,
        })),
        skipDuplicates: true,
      });
    }
    void writeAudit({
      tenantId: req.tenantId!, actorType: "user", actorId: (req as any).user?.userId,
      action: AuditAction.INVITE_CREATED, targetType: "user", targetId: result.user.id,
      metadata: { email, role: resolved.coarse, roleId: resolved.tenantRoleId, roleName: resolved.roleName, departmentIds: wantedDepts },
    });
    res.status(201).json(result);
  } catch (err: any) {
    if (err.message?.includes("already exists") || err.message?.includes("already linked") || err.message?.includes("already a member")) {
      res.status(409).json({ error: err.message });
      return;
    }
    console.error("Invite agent error:", err);
    res.status(500).json({ error: "Failed to invite agent" });
  }
});

const updateAgentSchema = z.object({
  name: z.string().min(1).optional(),
  isActive: z.boolean().optional(),
  // E.164 personal mobile. Allow null to clear. Loose validation here -
  // strict format enforcement happens in the frontend + voice-copilot's
  // normalizePhone().
  phoneNumber: z.string().nullable().optional(),
});

router.patch("/:id", requirePermissionOrRole("settings:members:manage", "ADMIN"), validate(updateAgentSchema), async (req: Request, res: Response) => {
  try {
    const agent = await prisma.user.findFirst({
      where: { id: req.params.id as string, tenantId: req.tenantId!, role: "AGENT" },
    });
    if (!agent) { res.status(404).json({ error: "Agent not found" }); return; }
    // Explicit allowlist. NEVER pass req.body straight into a user write: role,
    // tenantId, and authentikSubject (the auth join key) must never be settable
    // from a request body.
    const { name, isActive, phoneNumber } = req.body as {
      name?: string; isActive?: boolean; phoneNumber?: string | null;
    };
    const data: Record<string, unknown> = {};
    if (name !== undefined) data.name = name;
    if (isActive !== undefined) data.isActive = isActive;
    if (phoneNumber !== undefined) data.phoneNumber = phoneNumber;
    const updated = await prisma.user.update({
      where: { id: req.params.id as string },
      data,
      select: { id: true, name: true, email: true, isActive: true, phoneNumber: true },
    });
    // Keep Authentik's display name in sync on a rename so the IdP login card,
    // account portal, and emails don't show the stale name. Fire-and-forget.
    if (name !== undefined && name !== agent.name) {
      void invitations.syncIdentityNameByUser(agent.id, updated.name);
    }
    // Disabling in GOTCHA must also disable authentication at the IdP (when
    // this was the person's last active tenant) AND kill live sessions - else
    // a disabled user keeps a working Authentik session until token expiry.
    if (isActive !== undefined && isActive !== agent.isActive) {
      void invitations.syncMembershipAccess(agent.id, isActive);
    }
    void writeAudit({
      tenantId: req.tenantId!, actorType: "user", actorId: (req as any).user?.userId,
      action: isActive === false ? AuditAction.USER_DEACTIVATED
        : isActive === true ? AuditAction.USER_ACTIVATED : AuditAction.USER_UPDATED,
      targetType: "user", targetId: updated.id, metadata: { fields: Object.keys(data) },
    });
    res.json(updated);
  } catch (err) {
    console.error("Update agent error:", err);
    res.status(500).json({ error: "Failed to update agent" });
  }
});

// Re-issue an agent's password-setup link (admin only).
//
// This replaces the old admin-sets-a-password endpoint. An admin can help
// someone regain access, but never learns or chooses their credential: all
// this returns is a one-time link into Authentik's recovery flow.
router.post("/:id/reset-password", requirePermissionOrRole("settings:members:manage", "ADMIN"), async (req: Request, res: Response) => {
  try {
    const agent = await prisma.user.findFirst({
      where: { id: req.params.id as string, tenantId: req.tenantId!, role: "AGENT" },
    });
    if (!agent) { res.status(404).json({ error: "Agent not found" }); return; }

    const setupLink = await invitations.resendSetupLink(agent.id);
    void writeAudit({
      tenantId: req.tenantId!, actorType: "user", actorId: (req as any).user?.userId,
      action: AuditAction.PASSWORD_RESET_REQUESTED, targetType: "user", targetId: agent.id,
    });
    res.json({ success: true, setupLink });
  } catch (err) {
    console.error("Resend agent setup link error:", err);
    res.status(500).json({ error: "Failed to issue password setup link" });
  }
});

// Delete agent (admin only)
router.delete("/:id", requirePermissionOrRole("settings:members:manage", "ADMIN"), async (req: Request, res: Response) => {
  try {
    const agent = await prisma.user.findFirst({
      where: { id: req.params.id as string, tenantId: req.tenantId!, role: "AGENT" },
    });
    if (!agent) { res.status(404).json({ error: "Agent not found" }); return; }

    // Unassign from conversations first (tenant-scoped: the membership being
    // removed only ever held conversations in ITS tenant).
    await prisma.conversation.updateMany({
      where: { tenantId: req.tenantId!, assignedAgentId: agent.id },
      data: { assignedAgentId: null },
    });

    // Disable the identity BEFORE dropping the row. Deleting locally alone
    // would leave a live Authentik session that still authenticates - the
    // token would simply resolve to no user. Belt-and-braces: authenticate()
    // 403s an unlinked subject, but the identity should not stay usable.
    await invitations.revokeUserAccess(agent.id);

    await prisma.user.delete({ where: { id: agent.id } });
    void writeAudit({
      tenantId: req.tenantId!, actorType: "user", actorId: (req as any).user?.userId,
      action: AuditAction.USER_DELETED, targetType: "user", targetId: agent.id,
      metadata: { email: agent.email, role: agent.role },
    });
    res.json({ success: true });
  } catch (err) {
    console.error("Delete agent error:", err);
    res.status(500).json({ error: "Failed to delete agent" });
  }
});

// Auto-greeting settings
router.get("/settings/auto-greeting", requireRole("ADMIN"), async (req: Request, res: Response) => {
  try {
    const redis = getRedis();
    const template = (await readDurableSetting(req.tenantId!, "autoGreeting")) || "";
    res.json({ template });
  } catch (err) {
    console.error("Get auto-greeting error:", err);
    res.status(500).json({ error: "Failed to get auto-greeting settings" });
  }
});

router.put("/settings/auto-greeting", requireRole("ADMIN"), async (req: Request, res: Response) => {
  try {
    const { template } = req.body;
    const redis = getRedis();
    if (template) {
      await writeDurableSetting(req.tenantId!, "autoGreeting", template, req.user?.userId);
    } else {
      await writeDurableSetting(req.tenantId!, "autoGreeting", null, req.user?.userId);
    }
    res.json({ template: template || "" });
  } catch (err) {
    console.error("Update auto-greeting error:", err);
    res.status(500).json({ error: "Failed to update auto-greeting settings" });
  }
});

// ─── Channel Account Management ─────────────────────────────

router.get("/settings/channels", requireRole("ADMIN"), async (req: Request, res: Response) => {
  try {
    const accounts = await prisma.channelAccount.findMany({
      where: { tenantId: req.tenantId! },
      select: {
        id: true, channel: true, externalId: true, displayName: true,
        isActive: true, createdAt: true, updatedAt: true,
        _count: { select: { conversations: { where: { status: { not: "CLOSED" } } } } },
      },
      orderBy: { createdAt: "asc" },
    });
    res.json({ data: accounts });
  } catch (err) {
    console.error("List channel accounts error:", err);
    res.status(500).json({ error: "Failed to list channel accounts" });
  }
});

const createChannelSchema = z.object({
  channel: z.enum(["WHATSAPP", "MESSENGER"]),
  externalId: z.string().min(1),
  displayName: z.string().min(1),
  credentials: z.object({
    accessToken: z.string().min(1),
    appSecret: z.string().optional(),
    webhookSecret: z.string().optional(),
  }),
});

router.post("/settings/channels", requireRole("ADMIN"), validate(createChannelSchema), async (req: Request, res: Response) => {
  try {
    const { channel, externalId, displayName, credentials } = req.body;

    // Check uniqueness
    const existing = await prisma.channelAccount.findFirst({
      where: { channel, externalId },
    });
    if (existing) {
      res.status(409).json({ error: "This channel account is already registered" });
      return;
    }

    const account = await prisma.channelAccount.create({
      data: {
        tenantId: req.tenantId!,
        channel,
        externalId,
        displayName,
        // Encrypted like every other channel writer (2026-10-10): this
        // legacy route stored the access token as plain JSON.
        credentials: encryptCredentials(credentials),
      },
    });
    // Never the stored credentials or any other secret on the wire.
    res.status(201).json({ data: publicChannelAccount(account) });
  } catch (err) {
    console.error("Create channel account error:", err);
    res.status(500).json({ error: "Failed to create channel account" });
  }
});

const updateChannelSchema = z.object({
  displayName: z.string().min(1).optional(),
  credentials: z.object({
    accessToken: z.string().min(1),
    appSecret: z.string().optional(),
    webhookSecret: z.string().optional(),
  }).optional(),
  isActive: z.boolean().optional(),
});

router.patch("/settings/channels/:id", requireRole("ADMIN"), validate(updateChannelSchema), async (req: Request, res: Response) => {
  try {
    const account = await prisma.channelAccount.findFirst({
      where: { id: req.params.id as string, tenantId: req.tenantId! },
    });
    if (!account) { res.status(404).json({ error: "Channel account not found" }); return; }

    // Explicit allowlist (updateChannelSchema fields only).
    const { displayName, credentials, isActive } = req.body as {
      displayName?: string; credentials?: unknown; isActive?: boolean;
    };
    const data: Record<string, unknown> = {};
    if (displayName !== undefined) data.displayName = displayName;
    if (credentials !== undefined) data.credentials = encryptCredentials(credentials as Record<string, unknown>);
    if (isActive !== undefined) data.isActive = isActive;
    const updated = await prisma.channelAccount.update({
      where: { id: req.params.id as string },
      data,
    });
    res.json({ data: publicChannelAccount(updated) });
  } catch (err) {
    console.error("Update channel account error:", err);
    res.status(500).json({ error: "Failed to update channel account" });
  }
});

router.delete("/settings/channels/:id", requireRole("ADMIN"), async (req: Request, res: Response) => {
  try {
    const account = await prisma.channelAccount.findFirst({
      where: { id: req.params.id as string, tenantId: req.tenantId! },
    });
    if (!account) { res.status(404).json({ error: "Channel account not found" }); return; }

    // The channel's conversations go with it (Omer, 2026-12-09), in a background job queued BEFORE the row is deleted:
    // the delete SetNulls their link, and a purge that could not be queued would leave them unreachable. Not queued,
    // nothing is deleted.
    let purge: { jobId: string; conversations: number } | null = null;
    try {
      const r = await fetch(`${process.env.CONVERSATION_SERVICE_URL || "http://conversation:4002"}/internal/channel-purge`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-internal-key": getInternalServiceKey() },
        body: JSON.stringify({ tenantId: req.tenantId!, channelAccountId: account.id }),
        signal: AbortSignal.timeout(30_000),
      });
      if (r.status === 202) purge = await r.json() as any;
    } catch (e: any) { console.error("[channels] purge enqueue failed:", e?.message); }
    if (!purge) { res.status(503).json({ error: "The channel's conversations could not be scheduled for deletion; nothing was deleted. Try again.", code: "CHANNEL_PURGE_UNAVAILABLE" }); return; }

    // The provider side first, while the token is still here (2026-12-09, Meta deletion review item 2: a deleted page
    // stayed subscribed at Meta). Left alone when another live channel shares the subscription.
    const shared = await sharesProviderSubscription(req.tenantId!, account as any).catch(() => true);
    if (!shared) await unsubscribeChannelAtProvider(account as any);
    await prisma.channelAccount.delete({ where: { id: account.id } });
    // What the removed DELETE /api/channels/:id also did: the cache, a WhatsApp primary choice, the email template.
    await getRedis().del(`channel_account:${account.channel}:${account.externalId}`).catch(() => {});
    if (account.channel === "WHATSAPP") await releasePrimaryIfRemoved(req.tenantId!, account.id, prisma).catch(() => {});
    await deleteEmailTemplateFor(req.tenantId!, account.id).catch((e: any) => console.warn("[channels] email template cleanup failed:", e?.message));
    res.json({ success: true, providerUnsubscribed: !shared, purge });
  } catch (err) {
    console.error("Delete channel account error:", err);
    res.status(500).json({ error: "Failed to delete channel account" });
  }
});

// ─── Tenant Channel Config (Bot Flow Mode) ─────────────────

router.get("/settings/channel-config", requireRole("ADMIN"), async (req: Request, res: Response) => {
  try {
    let config = await prisma.tenantChannelConfig.findUnique({
      where: { tenantId: req.tenantId! },
    });
    if (!config) {
      res.json({ data: { botFlowMode: "UNIFIED" } });
      return;
    }
    res.json({ data: config });
  } catch (err) {
    console.error("Get channel config error:", err);
    res.status(500).json({ error: "Failed to get channel config" });
  }
});

const channelConfigSchema = z.object({
  botFlowMode: z.enum(["UNIFIED", "PER_CHANNEL"]),
});

router.put("/settings/channel-config", requireRole("ADMIN"), validate(channelConfigSchema), async (req: Request, res: Response) => {
  try {
    const config = await prisma.tenantChannelConfig.upsert({
      where: { tenantId: req.tenantId! },
      update: { botFlowMode: req.body.botFlowMode },
      create: { tenantId: req.tenantId!, botFlowMode: req.body.botFlowMode },
    });
    res.json({ data: config });
  } catch (err) {
    console.error("Update channel config error:", err);
    res.status(500).json({ error: "Failed to update channel config" });
  }
});

// ─── Approval Recipient (WhatsApp one-tap approvals) ─────────
//
// EXPLICIT opt-in. Nothing is ever sent unless a row exists AND is enabled -
// there is deliberately no "notify the owner" fallback, because routing a
// refund approval at whoever happens to be an admin is how the wrong person
// authorises money movement.

const approvalRecipientSchema = z.object({
  /** Membership authorised to decide. Validated against THIS tenant below. */
  userId: z.string().min(1),
  /** Free-form on input; normalised to E.164 before storage. */
  phone: z.string().min(6).max(24),
  enabled: z.boolean().optional().default(false),
  /** Ceiling for one-tap decisions; higher-risk actions go to the web UI. */
  maxRiskLevel: z.enum(["low", "medium", "high"]).optional().default("medium"),
});

router.get("/settings/approval-recipient", requireRole("ADMIN"), async (req: Request, res: Response) => {
  try {
    const row = await (prisma as any).approvalRecipient.findFirst({
      where: { tenantId: req.tenantId!, channel: "whatsapp" },
      include: { user: { select: { id: true, name: true, email: true, isActive: true } } },
    });
    res.json({ data: row ?? null });
  } catch (err) {
    console.error("Get approval recipient error:", err);
    res.status(500).json({ error: "Failed to load approval recipient" });
  }
});

router.put("/settings/approval-recipient", requireRole("ADMIN"), validate(approvalRecipientSchema), async (req: Request, res: Response) => {
  try {
    const { userId, phone, enabled, maxRiskLevel } = req.body as z.infer<typeof approvalRecipientSchema>;

    // The approver must be an ACTIVE member of the CALLER's tenant. Never
    // trust a userId from the browser without this check.
    const member = await prisma.user.findFirst({
      where: { id: userId, tenantId: req.tenantId!, isActive: true },
      select: { id: true },
    });
    if (!member) {
      res.status(400).json({ error: "That user is not an active member of this workspace" });
      return;
    }
    // …and must actually be allowed to approve, so we cannot configure a
    // recipient who would be refused at decision time.
    if (!(await userMayApprove(req.tenantId!, userId))) {
      res.status(400).json({ error: "That user does not have permission to approve actions" });
      return;
    }

    // INTERNATIONAL FORMAT ONLY. `Tenant.defaultCountryCode` holds an ISO-2
    // code ("IL"), not a dialling code, and inventing an ISO->dial mapping to
    // expand a bare "0501234567" is how an approval request for one business
    // gets delivered to a stranger in another country. The number an approver
    // is reached on is worth one extra "+" of friction.
    const e164 = normalizeE164(phone);
    if (!e164) {
      res.status(400).json({ error: "Enter a valid phone number in international format (e.g. +972501234567)" });
      return;
    }

    const saved = await (prisma as any).approvalRecipient.upsert({
      where: { tenantId_userId_channel: { tenantId: req.tenantId!, userId, channel: "whatsapp" } },
      update: { phoneE164: e164, enabled, maxRiskLevel },
      create: { tenantId: req.tenantId!, userId, channel: "whatsapp", phoneE164: e164, enabled, maxRiskLevel },
    });
    res.json({ data: saved });
  } catch (err) {
    console.error("Update approval recipient error:", err);
    res.status(500).json({ error: "Failed to save approval recipient" });
  }
});

router.delete("/settings/approval-recipient/:userId", requireRole("ADMIN"), async (req: Request, res: Response) => {
  try {
    await (prisma as any).approvalRecipient.deleteMany({
      where: { tenantId: req.tenantId!, userId: req.params.userId, channel: "whatsapp" },
    });
    res.json({ data: { removed: true } });
  } catch (err) {
    console.error("Delete approval recipient error:", err);
    res.status(500).json({ error: "Failed to remove approval recipient" });
  }
});

// ─── Business Hours Settings ─────────────────────────────────

const dayScheduleSchema = z.object({
  enabled: z.boolean(),
  open: z.string().regex(/^\d{2}:\d{2}$/).optional(),
  close: z.string().regex(/^\d{2}:\d{2}$/).optional(),
});

const businessHoursSchema = z.object({
  enabled: z.boolean(),
  timezone: z.string().min(1),
  // ★ NO .default() ON ANY OF THE THREE OPTIONAL FIELDS, and that is the fix.
  // Zod's .default() MATERIALISES a field when the request omits it, and this
  // route then persisted `req.body` wholesale - so omission was not "leave
  // unchanged", it was "overwrite with the default".
  //
  // The one that matters is `aiOutsideHours` reverting to "active": a merchant
  // who deliberately set "silent" got the AI answering customers while the shop
  // was closed, from a request that never mentioned the field. Read at
  // incoming-worker/ai-bot.service.ts:137. `autoResponse` and
  // `outsideHoursHandoffMessage` had the same shape - an omitted away-message
  // was silently blanked.
  //
  // Nothing was broken in practice because the only caller sends every field.
  // That is the defect: the safety lived entirely in the caller, so the next
  // client to touch this endpoint would unsilence the AI without mentioning it.
  autoResponse: z.string().optional(),
  // Outside-hours AI policy (shared/lib/business-hours.ts owns the semantics):
  // "active" = the AI employee keeps answering while closed (handoffs must say
  // the team is away and when it returns); "silent" = no AI replies while
  // closed - the autoResponse (or a generated default) is sent instead.
  aiOutsideHours: z.enum(["active", "silent"]).optional(),
  // Optional owner-written line appended to human-handoff messages while
  // closed (a generated line with the real next opening time is the default).
  outsideHoursHandoffMessage: z.string().max(500).optional(),
  schedule: z.object({
    sunday: dayScheduleSchema,
    monday: dayScheduleSchema,
    tuesday: dayScheduleSchema,
    wednesday: dayScheduleSchema,
    thursday: dayScheduleSchema,
    friday: dayScheduleSchema,
    saturday: dayScheduleSchema,
  }),
});

/**
 * What a workspace that has never configured hours gets.
 *
 * One definition, used by the GET and by the PUT when a field has no stored
 * value to preserve. Two copies would drift, and the pair that decides whether
 * the AI answers a closed shop is not a good place for drift.
 */
const BUSINESS_HOURS_DEFAULTS = {
  enabled: false,
  timezone: "Asia/Jerusalem",
  autoResponse: "",
  aiOutsideHours: "active" as const,
  outsideHoursHandoffMessage: "",
  schedule: {
    sunday:    { enabled: true,  open: "09:00", close: "18:00" },
    monday:    { enabled: true,  open: "09:00", close: "18:00" },
    tuesday:   { enabled: true,  open: "09:00", close: "18:00" },
    wednesday: { enabled: true,  open: "09:00", close: "18:00" },
    thursday:  { enabled: true,  open: "09:00", close: "18:00" },
    friday:    { enabled: false },
    saturday:  { enabled: false },
  },
};

router.get("/settings/business-hours", requirePermission("settings:workspace:read"), async (req: Request, res: Response) => {
  try {
    const raw = await readDurableSetting(req.tenantId!, "businessHours");
    if (!raw) {
      res.json(BUSINESS_HOURS_DEFAULTS);
      return;
    }
    res.json(JSON.parse(raw));
  } catch (err) {
    console.error("Get business hours error:", err);
    res.status(500).json({ error: "Failed to get business hours" });
  }
});

router.put("/settings/business-hours", requirePermission("settings:workspace:update"), validate(businessHoursSchema), async (req: Request, res: Response) => {
  try {
    // A field the request did not mention keeps whatever is stored, and falls
    // back to the documented default only when nothing is stored. This makes the
    // two writers of `businessHours` agree: PATCH /api/workspace already merges
    // into the existing object, and this one used to replace it.
    const existingRaw = await readDurableSetting(req.tenantId!, "businessHours");
    let existing: Record<string, unknown> = {};
    if (existingRaw) {
      try {
        existing = JSON.parse(existingRaw) as Record<string, unknown>;
      } catch {
        // Unparseable stored settings cannot be preserved. Falling back to the
        // documented defaults is better than persisting `undefined` into the
        // field that decides whether the AI answers a closed shop.
        console.warn("[business-hours] stored settings did not parse; preserving nothing");
      }
    }
    const body = req.body as Record<string, unknown>;
    const keep = <K extends "autoResponse" | "aiOutsideHours" | "outsideHoursHandoffMessage">(k: K) =>
      body[k] !== undefined ? body[k] : existing[k] !== undefined ? existing[k] : BUSINESS_HOURS_DEFAULTS[k];

    const merged = {
      ...body,
      autoResponse: keep("autoResponse"),
      aiOutsideHours: keep("aiOutsideHours"),
      outsideHoursHandoffMessage: keep("outsideHoursHandoffMessage"),
    };

    await writeDurableSetting(req.tenantId!, "businessHours", JSON.stringify(merged), req.user?.userId);
    // The MERGED object, not the request. Returning `req.body` would report a
    // state the store does not hold for any field the caller omitted.
    res.json(merged);
  } catch (err) {
    console.error("Update business hours error:", err);
    res.status(500).json({ error: "Failed to update business hours" });
  }
});

// ─── SLA Settings ───────────────────────────────────────────

const slaSettingsSchema = z.object({
  enabled: z.boolean(),
  slaMinutes: z.number().min(1).max(1440).optional(),
  warningThreshold: z.number().min(0).max(100).optional(), // percentage of SLA time before warning
});

// The two GETs are read by everyone who answers conversations: the inbox's SLA
// warning is for the agent, who got 403 here when they were ADMIN-only
// (2026-10-12). Tenant-scoped by key. The PUTs stay ADMIN (Owner).
router.get("/settings/sla", requirePermissionOrRole("conversation:messages:read", "ADMIN"), async (req: Request, res: Response) => {
  try {
    const redis = getRedis();
    const raw = await readDurableSetting(req.tenantId!, "sla");
    if (!raw) {
      res.json({ enabled: false, slaMinutes: 30, warningThreshold: 70 });
      return;
    }
    res.json(JSON.parse(raw));
  } catch (err) {
    console.error("Get SLA settings error:", err);
    res.status(500).json({ error: "Failed to get SLA settings" });
  }
});

router.put("/settings/sla", requireRole("ADMIN"), validate(slaSettingsSchema), async (req: Request, res: Response) => {
  try {
    const redis = getRedis();
    await writeDurableSetting(req.tenantId!, "sla", JSON.stringify(req.body), req.user?.userId);
    res.json(req.body);
  } catch (err) {
    console.error("Update SLA settings error:", err);
    res.status(500).json({ error: "Failed to update SLA settings" });
  }
});

// Department-level SLA override
router.get("/settings/sla/department/:departmentId", requirePermissionOrRole("conversation:messages:read", "ADMIN"), async (req: Request, res: Response) => {
  try {
    const redis = getRedis();
    const raw = await readDurableSetting(req.tenantId!, `department:${req.params.departmentId}:sla`);
    if (!raw) {
      res.json({ enabled: false, slaMinutes: null, warningThreshold: null });
      return;
    }
    res.json(JSON.parse(raw));
  } catch (err) {
    console.error("Get department SLA error:", err);
    res.status(500).json({ error: "Failed to get department SLA settings" });
  }
});

router.put("/settings/sla/department/:departmentId", requireRole("ADMIN"), validate(slaSettingsSchema), async (req: Request, res: Response) => {
  try {
    // Verify department belongs to tenant
    const dept = await prisma.department.findFirst({
      where: { id: String(req.params.departmentId), tenantId: req.tenantId! },
    });
    if (!dept) { res.status(404).json({ error: "Department not found" }); return; }

    const redis = getRedis();
    await writeDurableSetting(req.tenantId!, `department:${req.params.departmentId}:sla`, JSON.stringify(req.body), req.user?.userId);
    res.json(req.body);
  } catch (err) {
    console.error("Update department SLA error:", err);
    res.status(500).json({ error: "Failed to update department SLA settings" });
  }
});

// ─── Idle Automation Settings (Auto-Reminder & Auto-Close) ──

const idleAutomationSchema = z.object({
  reminderEnabled: z.boolean(),
  reminderDelayMinutes: z.number().min(1).max(10080).optional(), // up to 7 days
  reminderMessage: z.string().max(1000).optional(),
  autoCloseEnabled: z.boolean(),
  autoCloseDelayMinutes: z.number().min(1).max(10080).optional(),
  autoCloseMessage: z.string().max(1000).optional(),
});

router.get("/settings/idle-automation", requireRole("ADMIN"), async (req: Request, res: Response) => {
  try {
    // Durable (TenantSetting, read cache-first under the same Redis key the
    // value used to live in alone), 2026-10-12: a Redis flush lost it.
    const raw = await readDurableSetting(req.tenantId!, "idleAutomation");
    if (!raw) {
      // Nothing stored: the suggested texts in the workspace's language
      // (2026-10-13), so a Hebrew workspace that only switches the reminder on
      // does not send its customers English.
      const tenant = await prisma.tenant.findUnique({ where: { id: req.tenantId! }, select: { defaultLocale: true } }).catch(() => null);
      const he = String(tenant?.defaultLocale ?? "").toLowerCase().startsWith("he");
      res.json({
        reminderEnabled: false,
        reminderDelayMinutes: 60,
        reminderMessage: he
          ? "היי, אנחנו עדיין כאן. אפשר לעזור במשהו נוסף?"
          : "Hi! We're still here and waiting for your response. Is there anything else we can help you with?",
        autoCloseEnabled: false,
        autoCloseDelayMinutes: 1440,
        autoCloseMessage: he
          ? "השיחה נסגרה כי לא שמענו ממך. אפשר לכתוב לנו שוב בכל זמן."
          : "Due to the lack of response, this conversation has been closed. Feel free to reach out again anytime!",
        defaultsLanguage: he ? "he" : "en",
      });
      return;
    }
    res.json(JSON.parse(raw));
  } catch (err) {
    console.error("Get idle automation error:", err);
    res.status(500).json({ error: "Failed to get idle automation settings" });
  }
});

router.put("/settings/idle-automation", requireRole("ADMIN"), validate(idleAutomationSchema), async (req: Request, res: Response) => {
  try {
    await writeDurableSetting(req.tenantId!, "idleAutomation", JSON.stringify(req.body), req.user?.userId);
    res.json(req.body);
  } catch (err) {
    console.error("Update idle automation error:", err);
    res.status(500).json({ error: "Failed to update idle automation settings" });
  }
});

// ─── Bot idle (the AI employee's own conversations, B3 2026-11-09; per group 2026-11-19) ──
// "idleAutomation" acts only on conversations a person holds. This one acts
// only on conversations the AI employee alone answers: the silence counts
// from the bot's last message, the close from the reminder, and a conversation
// handed to a person is never touched (incoming-worker idle-conversation.worker).
//
// Two groups, liveChat and messaging (shared lib/bot-idle: the channels, the
// default numbers and texts, the stored shape). GET returns each group's
// effective values and whether they are the platform's default or the
// business's own. PUT takes one group or both, each whole; a group not sent is
// not written. Nothing is written on a read.

const botIdleMinutes = z.number().int().min(1).max(BOT_IDLE_DELAY_MAX_MINUTES);
const botIdleGroupSchema = z.object({
  enabled: z.boolean(),
  reminderAfterMinutes: botIdleMinutes,
  closeAfterReminderMinutes: botIdleMinutes,
  reminderText: z.string().max(BOT_IDLE_TEXT_MAX).transform((v) => v.trim()),
  // Empty: the conversation closes with no message.
  closeText: z.string().max(BOT_IDLE_TEXT_MAX).transform((v) => v.trim()),
}).strict();
const botIdleSchema = z.object({ liveChat: botIdleGroupSchema.optional(), messaging: botIdleGroupSchema.optional() }).strict();

async function botIdleSettingsView(tenantId: string, raw: string | null) {
  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { defaultLocale: true } }).catch(() => null);
  const he = String(tenant?.defaultLocale ?? "").toLowerCase().startsWith("he");
  return botIdleView(parseBotIdleRow(raw), botIdleDefaultOn(), he ? "he" : "en");
}

router.get("/settings/bot-idle-automation", requireRole("ADMIN"), async (req: Request, res: Response) => {
  try {
    res.json(await botIdleSettingsView(req.tenantId!, await readDurableSetting(req.tenantId!, BOT_IDLE_KEY)));
  } catch (err) {
    console.error("Get bot idle automation error:", err);
    res.status(500).json({ error: "Failed to get bot idle automation settings" });
  }
});

router.put("/settings/bot-idle-automation", requireRole("ADMIN"), validate(botIdleSchema), async (req: Request, res: Response) => {
  try {
    const value = botIdleSchema.parse(req.body);
    const groups = BOT_IDLE_GROUPS.filter((g) => value[g]);
    if (!groups.length) {
      res.status(400).json({ error: "Send at least one group: liveChat or messaging" });
      return;
    }
    if (groups.some((g) => value[g]!.enabled && !value[g]!.reminderText)) {
      res.status(422).json({ error: "A group that is on needs its reminder text" });
      return;
    }
    const next = botIdleWithGroups(await readDurableSetting(req.tenantId!, BOT_IDLE_KEY), value);
    await writeDurableSetting(req.tenantId!, BOT_IDLE_KEY, next, req.user?.userId);
    res.json(await botIdleSettingsView(req.tenantId!, next));
  } catch (err) {
    console.error("Update bot idle automation error:", err);
    res.status(500).json({ error: "Failed to update bot idle automation settings" });
  }
});

// ─── Bot Config (for tenant admins) ─────────────────────────

router.get("/settings/bot-config", requireRole("ADMIN"), async (req: Request, res: Response) => {
  try {
    const tenant = await prisma.tenant.findUnique({
      where: { id: req.tenantId! },
      select: { botEnabled: true, botType: true },
    });
    res.json({ data: { botEnabled: tenant?.botEnabled ?? false, botType: tenant?.botType ?? null } });
  } catch (err) {
    console.error("Get bot config error:", err);
    res.status(500).json({ error: "Failed to get bot configuration" });
  }
});

// Legacy copilot/first-take-care settings - now managed via AI Employees in AI Studio
router.get("/settings/copilot", requireRole("ADMIN"), async (_req: Request, res: Response) => {
  res.status(410).json({ error: "Deprecated. AI configuration is now managed via AI Employees in AI Studio." });
});

router.put("/settings/copilot", requireRole("ADMIN"), async (_req: Request, res: Response) => {
  res.status(410).json({ error: "Deprecated. AI configuration is now managed via AI Employees in AI Studio." });
});

router.get("/settings/first-take-care", requireRole("ADMIN"), async (_req: Request, res: Response) => {
  res.status(410).json({ error: "Deprecated. Bot configuration is now managed via AI Employees in AI Studio." });
});

router.put("/settings/first-take-care", requireRole("ADMIN"), async (_req: Request, res: Response) => {
  res.status(410).json({ error: "Deprecated. Bot configuration is now managed via AI Employees in AI Studio." });
});

// ─── System language ──────────────────────────────────────────
// Three endpoints in one file: read the effective locale (anyone),
// set the per-agent override (anyone), set the tenant default (admin).
// The "effective" value follows the resolver precedence - agent
// override > tenant default > "en" fallback.

const localeSchema = z.object({
  locale: z.union([z.string(), z.null()]).optional(),
});

router.get("/me/locale", async (req: Request, res: Response) => {
  try {
    const resolved = await resolveEffectiveLocale({
      tenantId: req.tenantId!,
      userId: req.user!.userId,
    });
    res.json({
      data: {
        effective: resolved.effective,
        tenantDefault: resolved.tenantDefault,
        userOverride: resolved.userOverride,
        supported: SUPPORTED_LOCALES,
      },
    });
  } catch (err) {
    console.error("Get me/locale error:", err);
    res.status(500).json({ error: "failed_to_load_locale" });
  }
});

router.put("/me/locale", validate(localeSchema), async (req: Request, res: Response) => {
  try {
    const raw = (req.body as { locale?: string | null }).locale;
    // NULL / empty / "system" all collapse to "clear the override" so
    // the agent falls back to the tenant default.
    let nextLocale: string | null = null;
    if (raw && raw !== "system") {
      if (!isSupportedLocale(raw)) {
        res.status(400).json({ error: "unsupported_locale", supported: SUPPORTED_LOCALES });
        return;
      }
      nextLocale = raw;
    }
    await prisma.user.update({
      where: { id: req.user!.userId },
      data: { locale: nextLocale },
    });
    const resolved = await resolveEffectiveLocale({
      tenantId: req.tenantId!,
      userId: req.user!.userId,
    });
    res.json({ data: { effective: resolved.effective, userOverride: resolved.userOverride } });
  } catch (err) {
    console.error("Put me/locale error:", err);
    res.status(500).json({ error: "failed_to_set_locale" });
  }
});

router.put("/settings/locale", requirePermission("settings:workspace:update"), validate(localeSchema), async (req: Request, res: Response) => {
  try {
    const raw = (req.body as { locale?: string }).locale;
    if (!raw || !isSupportedLocale(raw)) {
      res.status(400).json({ error: "unsupported_locale", supported: SUPPORTED_LOCALES });
      return;
    }
    await prisma.tenant.update({
      where: { id: req.tenantId! },
      data: { defaultLocale: raw },
    });
    res.json({ data: { tenantDefault: raw } });
  } catch (err) {
    console.error("Put settings/locale error:", err);
    res.status(500).json({ error: "failed_to_set_tenant_locale" });
  }
});

export default router;

