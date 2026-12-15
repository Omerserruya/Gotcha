/**
 * GET /api/setup/state - day one, as a state machine.
 *
 * The reasoning lives in @chatcenter/shared (setup-state.ts); this route's only
 * job is to find out what is true. That split is deliberate: the ordering and
 * the "what should I do now" decision are product rules that must be identical
 * everywhere, and a copy of them in a route handler is a copy that drifts.
 *
 * Open to any tenant member. Day one is a screen the whole team lands on, and a
 * new member who cannot see why the workspace is not live yet cannot help.
 */
import { Router, type Request, type Response } from "express";
import {
  prisma,
  authenticate,
  resolveTenant,
  requireOnboardingOrActiveTenant,
  computeSetupState,
  requireRole,
  riskGroupFor,
  type SetupFacts,
} from "@chatcenter/shared";

const router = Router();
// requireOnboardingOrActiveTenant, NOT requireActiveTenant. This is the screen
// a workspace sees on day one, and a day-one workspace is PENDING_ONBOARDING
// with no plan yet - so the full-application gate refuses the endpoint that
// exists to tell it what to do next. Same chicken-and-egg the middleware's own
// comment describes for connecting the core system.
router.use("/setup/state", authenticate, resolveTenant, requireOnboardingOrActiveTenant());

router.get("/setup/state", async (req: Request, res: Response) => {
  try {
    const tenantId = req.tenantId!;

    const [channel, store, knowledge, employee, policy, testConv, teammate, tenant] =
      await Promise.all([
        prisma.channelAccount.findFirst({
          where: { tenantId, connectionStatus: "CONNECTED" },
          select: { createdAt: true },
          orderBy: { createdAt: "asc" },
        }),
        prisma.tenantIntegration.findFirst({
          where: { tenantId, status: "CONNECTED", integration: { category: "ECOMMERCE" } },
          select: { connectedAt: true, createdAt: true },
          orderBy: { createdAt: "asc" },
        }),
        prisma.knowledgeDocument.findFirst({
          where: { tenantId },
          select: { createdAt: true },
          orderBy: { createdAt: "asc" },
        }),
        prisma.aIAgent.findFirst({
          where: { tenantId },
          select: { createdAt: true },
          orderBy: { createdAt: "asc" },
        }),
        prisma.businessPolicy.findUnique({
          where: { tenantId },
          select: { data: true, updatedAt: true },
        }),
        // The rehearsal: a conversation the team marked as a test.
        prisma.conversation.findFirst({
          where: { tenantId, isTest: true },
          select: { createdAt: true },
          orderBy: { createdAt: "asc" },
        }),
        // A SECOND active member - the owner alone is not an invited team.
        prisma.user.findMany({
          where: { tenantId, isActive: true },
          select: { createdAt: true },
          orderBy: { createdAt: "asc" },
          take: 2,
        }),
        prisma.tenant.findUnique({
          where: { id: tenantId },
          select: { status: true, createdAt: true },
        }),
      ]);

    const policyData = (policy?.data ?? {}) as Record<string, unknown>;

    const facts: SetupFacts = {
      completed: {
        connect_channel: channel?.createdAt ?? null,
        connect_store: store?.connectedAt ?? store?.createdAt ?? null,
        add_knowledge: knowledge?.createdAt ?? null,
        hire_employee: employee?.createdAt ?? null,
        // "Set or unset" is all the screen needs - it does not render the rules
        // themselves, so their content stays out of this response.
        handover_rules: hasHandoverRules(policyData) ? (policy?.updatedAt ?? null) : null,
        // Either the legacy policy fields, or - the redesign's way - the
        // merchant putting at least one action behind "Ask me" on the tool
        // permissions screen. The earlier of the two is when it was done.
        approval_limits: earliest(
          hasApprovalLimits(policyData) ? (policy?.updatedAt ?? null) : null,
          await explicitApprovalChoiceAt(tenantId),
        ),
        test_conversation: testConv?.createdAt ?? null,
        invite_team: teammate.length > 1 ? (teammate[1]?.createdAt ?? null) : null,
        // An optional step: a failed read leaves it out, never the whole setup state.
        complete_business_details: (await isAdmin(req)) ? await businessDetailsDone(tenantId).catch(() => undefined) : undefined,
      },
      isLive: tenant?.status === "ACTIVE",
      trial: await readTrial(tenantId),
    };

    res.json({ data: computeSetupState(facts) });
  } catch (err) {
    console.error("Setup state error:", err);
    res.status(500).json({ error: "Failed to get setup state" });
  }
});

/** The same gate requireRole("ADMIN") applies (SYSTEM_ADMIN, the ADMIN enum, or an assigned built-in admin role). */
function isAdmin(req: Request): Promise<boolean> {
  return new Promise((resolve) => {
    const res = { status: () => ({ json: () => resolve(false) }) } as any;
    Promise.resolve(requireRole("ADMIN")(req, res, () => resolve(true))).catch(() => resolve(false));
  });
}

/**
 * complete_business_details (2026-12-15): the returns, shipping and contact details a blocked or thin site scan
 * did not find. Shown (null, not done) only while the latest scan job ended PARTIAL and one of the three is still
 * missing from what was learned; done once all three exist, however they got there (the gap panel, a rescan, an
 * edit). Not part of setup (undefined) when the latest job did not end PARTIAL.
 */
export async function businessDetailsDone(tenantId: string): Promise<Date | null | undefined> {
  const d = await prisma.businessDiscovery.findUnique({
    where: { tenantId },
    select: { job: true, knowledge: true, communication: true, updatedAt: true },
  });
  if (!d) return undefined;
  const obj = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, any>) : {});
  const kinds = new Set((Array.isArray(obj(obj(d.knowledge).structured).policies) ? obj(obj(d.knowledge).structured).policies : []).map((p: any) => String(p?.kind ?? "")));
  const returns = kinds.has("returns") || kinds.has("refund") || kinds.has("exchange");
  const shipping = kinds.has("shipping");
  const c = obj(obj(d.communication).contact);
  const contact = ["emails", "phones", "whatsapp"].some((k) => Array.isArray(c[k]) && c[k].length > 0);
  if (obj(d.job).status !== "PARTIAL") return undefined;
  return returns && shipping && contact ? (d.updatedAt ?? new Date()) : null;
}

/** Has the owner decided when GOTCHA hands a conversation to a person? */
function hasHandoverRules(data: Record<string, unknown>): boolean {
  const keywords = data.escalationKeywords;
  const topics = data.blockedTopics;
  return (
    (Array.isArray(keywords) && keywords.length > 0) ||
    (Array.isArray(topics) && topics.length > 0)
  );
}

/** Has the owner decided what GOTCHA may do without asking? */
function hasApprovalLimits(data: Record<string, unknown>): boolean {
  return (
    typeof data.maxDiscountPercent === "number" ||
    typeof data.refundRequiresApproval === "boolean" ||
    typeof data.maxRefundAmount === "number"
  );
}

function earliest(...dates: Array<Date | null | undefined>): Date | null {
  const ds = dates.filter((d): d is Date => d instanceof Date);
  return ds.length ? new Date(Math.min(...ds.map((d) => d.getTime()))) : null;
}

/**
 * When the merchant FIRST explicitly put an action behind approval ("Ask me"),
 * or null if they never have.
 *
 * Explicit is the whole point - a step that closes by itself has told the
 * merchant nothing. What makes a row explicit here, from how they are written:
 *   - TenantToolPermission rows are only written by PUT /api/tool-permissions
 *     (and the operator-run bulk migration). Nothing seeds them. A row that is
 *     enabled, requiresApproval, on a tool that is not read-only, counts.
 *   - TenantTool rows ARE seeded - on every connect, with configOverrides {}.
 *     The catalogue's own "always" lives on CatalogTool.hitlPolicy, NOT on the
 *     tenant row, so a seed never carries configOverrides.hitlPolicy. Only the
 *     same PUT (or that migration) writes it. So a tenant tool counts when its
 *     OVERRIDE says mode "always", it is enabled, and the catalogue calls it an
 *     action (WRITE / DELETE / ACTION).
 * Reads only; tenant-scoped like every other fact on this route.
 */
async function explicitApprovalChoiceAt(tenantId: string): Promise<Date | null> {
  const [perms, tools] = await Promise.all([
    prisma.tenantToolPermission.findMany({
      where: { tenantId, enabled: true, requiresApproval: true },
      select: { toolName: true, updatedAt: true },
    }),
    prisma.tenantTool.findMany({
      where: {
        tenantId,
        isEnabled: true,
        catalogTool: { category: { in: ["WRITE", "DELETE", "ACTION"] } },
        configOverrides: { path: ["hitlPolicy", "mode"], equals: "always" },
      },
      select: { updatedAt: true },
    }),
  ]);
  return earliest(
    ...perms.filter((p) => riskGroupFor(p.toolName) !== "read_only").map((p) => p.updatedAt),
    ...tools.map((t) => t.updatedAt),
  );
}

/**
 * Trial headroom, or null when the tenant is not on one.
 *
 * Null is not "no days left" - it is "this is not a trial", and rendering a
 * countdown for a paying customer would be a small lie on their first screen.
 */
async function readTrial(
  tenantId: string,
): Promise<{ daysRemaining: number | null; conversationsUsed: number } | null> {
  const link = await prisma.billableEntityTenant.findUnique({
    where: { tenantId },
    include: { entity: { include: { subscription: true } } },
  });
  const sub = link?.entity.subscription;
  if (!sub?.trialEndsAt) return null;

  const msLeft = sub.trialEndsAt.getTime() - Date.now();
  const conversationsUsed = await prisma.conversation.count({
    where: {
      tenantId,
      isTest: false,
      createdAt: { gte: sub.currentPeriodStart ?? new Date(0) },
    },
  });

  return {
    // Clamped at zero: an expired trial has none left, not a negative number.
    daysRemaining: Math.max(0, Math.ceil(msLeft / 86_400_000)),
    conversationsUsed,
  };
}

export default router;
