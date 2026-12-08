/**
 * WhatsApp numbers management API.
 *
 * Phase 8. Every route here is scoped to ONE number and enforces that scope in
 * the query itself (`where: { id, tenantId }`), rather than fetching by id and
 * checking ownership afterwards. That is what makes "removing one number never
 * affects another" a property of the code rather than a promise in a comment.
 *
 * Mounted at /api/channels/whatsapp.
 *
 *   GET    /numbers                   list, with per-number health
 *   POST   /inspect                   Phase 3 pre-flight: what does this
 *                                     customer actually have, and which flow
 *                                     would run
 *   GET    /inspect/current           the caller's own live inspection, to resume
 *                                     (404 SESSION_NOT_FOUND when none)
 *   POST   /connect                   inspect -> decide -> onboard, ONE number
 *   POST   /numbers/:id/resume        supply what the customer was asked for
 *   POST   /numbers/:id/refresh       re-read health from Meta
 *   POST   /numbers/:id/repair        run one repair action
 *   DELETE /numbers/:id               disconnect ONE number
 *   GET    /numbers/:id/events        the audit trail for one number
 *   PATCH  /primary                   choose (or clear) the primary number
 */

import { Router, Request, Response } from "express";
import { z } from "zod";
import {
  prisma,
  normalizeExclusionValue,
  exclusionDisplayValue,
  authenticate,
  resolveTenant,
  requirePermission,
  requireCapacity,
  validate,
  decryptCredentials,
  getRedis,
  whatsappNumberDetails,
  withWhatsAppNumberDetails,
  MetaWhatsAppClient,
  inspectMetaAssets,
  selectFlow,
  businessAppOptions,
  evaluatePathOutcome,
  primaryWhatsAppState,
  setPrimaryWhatsAppAccount,
  releasePrimaryIfRemoved,
  PrimaryNumberError,
} from "@chatcenter/shared";
import { inspectDecideOnboard } from "../services/whatsapp/onboarding.service";
import { wabaOfToken } from "../services/whatsapp/waba-of-token";
import {
  startSignupSession,
  readSignupSession,
  readCurrentSignupSession,
} from "../services/whatsapp/signup-session";
import {
  buildHealthReport,
  disconnectNumber,
  refreshNumberHealth,
  repairNumber,
  type RepairAction,
} from "../services/whatsapp/health.service";

const router = Router();

const META_APP_ID = process.env.META_APP_ID || "";
const META_APP_SECRET = process.env.META_APP_SECRET || "";

/** The phone number an unprofiled account has stored, or null. */
export function storedPhoneNumber(meta: unknown): string | null {
  return storedText(meta, "displayPhoneNumber");
}

function storedText(meta: unknown, key: string): string | null {
  const v = meta && typeof meta === "object" ? (meta as Record<string, unknown>)[key] : null;
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

const UNPROFILED_SELECT = { id: true, externalId: true, displayName: true, connectionStatus: true, platformMeta: true, lastHealthCheck: true, credentials: true } as const;

/**
 * Which business account a number belongs to, as signup stored it on the
 * channel account. Names are what the inspection read at connect; no Meta
 * call is made to render them, so a number connected before they were stored
 * shows null. wabaId falls back to the stored credentials.
 */
export function wabaOf(platformMeta: unknown, credentials?: unknown, wabaId?: string | null) {
  let fromCreds: string | null = null;
  if (!wabaId && !storedText(platformMeta, "wabaId") && credentials) {
    try { fromCreds = (decryptCredentials(credentials as any) as any)?.wabaId || null; } catch { fromCreds = null; }
  }
  return {
    wabaId: wabaId || storedText(platformMeta, "wabaId") || fromCreds,
    wabaName: storedText(platformMeta, "wabaName"),
    businessPortfolioId: storedText(platformMeta, "businessPortfolioId"),
    businessName: storedText(platformMeta, "businessName"),
  };
}

/**
 * One unprofiled (legacy) WhatsApp account as the numbers page shows it: the
 * number, its verified name and quality as Meta last told us, and when we last
 * checked. Each is null until the 6-hourly check or a refresh has read it.
 */
function unprofiledRow(c: { id: string; externalId: string; displayName: string | null; connectionStatus: string; platformMeta: unknown; lastHealthCheck: Date | null; credentials?: unknown }, primaryId: string | null) {
  return {
    channelAccountId: c.id,
    phoneNumberId: c.externalId,
    name: c.displayName,
    // Stored at connect and refreshed by the 6-hourly channel check or
    // "refresh from Meta"; null until one of them has read it.
    phoneNumber: storedPhoneNumber(c.platformMeta),
    verifiedName: storedText(c.platformMeta, "verifiedName"),
    qualityRating: storedText(c.platformMeta, "qualityRating"),
    lastHealthCheck: c.lastHealthCheck ? c.lastHealthCheck.toISOString() : null,
    connectionStatus: c.connectionStatus,
    ...wabaOf(c.platformMeta, c.credentials),
    isPrimary: c.id === primaryId,
    note: "Connected before per-number health was available. Its number, name and quality are read from Meta; reconnect it for full health checks and repair.",
  };
}

/** "Refresh from Meta" on an unprofiled account: at most once a minute each. */
const UNPROFILED_REFRESH_EVERY_MS = 60_000;

/**
 * Express types `req.params.id` as `string | string[]` in this codebase.
 * Narrowed in one place so every route below reads a plain id, and a caller
 * who sends `?id=a&id=b` gets the first value rather than a type crash.
 */
function paramId(req: Request): string {
  const raw = req.params.id;
  return Array.isArray(raw) ? String(raw[0] ?? "") : String(raw ?? "");
}

/**
 * Plan channel limit, counted the same way the rest of /api/channels counts it
 * so a tenant cannot add numbers here to sidestep the cap enforced there.
 */
const requireChannelCapacity = requireCapacity("limit:channels", (tenantId) =>
  prisma.channelAccount.count({
    where: { tenantId, connectionStatus: { not: "DISCONNECTED" } },
  }),
);

// ─── List ────────────────────────────────────────────────────

/**
 * Every WhatsApp number on this workspace, each with its own health.
 *
 * Health is built from stored state rather than by calling Meta per number:
 * a tenant with a dozen numbers would otherwise fan out a dozen Graph requests
 * on every page render, which is slow and spends the customer's rate budget to
 * learn nothing new. `POST /numbers/:id/refresh` is the deliberate re-read.
 */
router.get(
  "/numbers",
  authenticate,
  resolveTenant,
  requirePermission("channels:manage:read"),
  async (req: Request, res: Response) => {
    const numbers = await prisma.whatsAppNumber.findMany({
      where: { tenantId: req.tenantId! },
      orderBy: [{ state: "asc" }, { createdAt: "asc" }],
    });
    // Every WhatsApp account of the tenant: the WABA names live on these, and
    // the ones without a lifecycle row are listed as unprofiled below.
    const accounts = await prisma.channelAccount.findMany({
      where: { tenantId: req.tenantId!, channel: "WHATSAPP" },
      select: UNPROFILED_SELECT,
    });
    const metaOf = new Map(accounts.map((a) => [a.id, a.platformMeta]));
    const primary = await primaryWhatsAppState(req.tenantId!, prisma);

    const data = numbers.map((n) => ({
      id: n.id,
      phoneNumber: n.displayPhoneNumber,
      name: n.verifiedName,
      state: n.state,
      pendingAction: n.pendingAction,
      onboardingFlow: n.onboardingFlow,
      /**
       * The messaging identity behind this number. Exposed so the card can pair
       * a number with its history import, which is keyed by channel account
       * rather than by number - a tenant with two Coexistence numbers has two
       * separate imports, and the wrong pairing would show one number the
       * other's progress.
       */
      channelAccountId: n.channelAccountId,
      /** Coexistence numbers behave differently, so the UI must know. */
      usesBusinessApp: n.isOnBizApp,
      qualityRating: n.qualityRating,
      throughputLevel: n.throughputLevel,
      connectedAt: n.connectedAt,
      health: buildHealthReport(n),
      ...wabaOf(metaOf.get(n.channelAccountId), undefined, n.wabaId),
      businessPortfolioId: n.businessPortfolioId ?? storedText(metaOf.get(n.channelAccountId), "businessPortfolioId"),
      isPrimary: n.channelAccountId === primary.channelAccountId,
    }));

    // Legacy WhatsApp channels connected before this feature existed have no
    // lifecycle row. They are surfaced rather than hidden, because a number the
    // customer can see in their inbox but not on this page reads as a bug.
    const profiledIds = new Set(numbers.map((n) => n.phoneNumberId));

    return res.json({
      data,
      unprofiled: accounts
        .filter((c) => !profiledIds.has(c.externalId))
        .map((c) => unprofiledRow(c, primary.channelAccountId)),
      primary,
    });
  },
);

// ─── Inspect (Phase 3 pre-flight) ────────────────────────────

const inspectSchema = z.object({
  /** Authorization code from Embedded Signup. Exchanged here, server-side. */
  code: z.string().min(1),
  /**
   * Which Embedded Signup flow produced this code.
   *
   * Optional and defaulted since the move to Embedded Signup v4: v4 is a
   * single unified flow that presents the supported onboarding choices inside
   * Meta's own UI, so GOTCHA no longer picks a door up front. Retained for the
   * Coexistence-specific flow, which is still selected by `featureType` when a
   * configuration enables it.
   */
  path: z.enum(["new", "business-app"]).optional().default("new"),
  businessPortfolioId: z.string().optional(),
  wabaIds: z.array(z.string()).optional(),
});

/**
 * Look at what the customer has, and say which flow each number would take.
 *
 * Read-only against Meta: no subscription, no registration, no database write.
 * ⚠ "READ-ONLY" IS NOT "WITHOUT SIDE EFFECTS", and the distinction matters here
 * because everything around it is careful enough to be believed.
 *
 * `inspectMetaAssets` genuinely only GETs against the customer's Meta assets -
 * nothing there is written. But THIS ROUTE is not repeatable: it SPENDS a
 * single-use authorization code, and it replaces the caller's in-flight signup
 * session. Both are true of the call and neither is a property of the Meta reads.
 *
 * So: safe to call again in the sense that it will not corrupt the customer's
 * Meta account, and NOT safe in the sense that the previous `code` is now dead
 * and the previous session is gone. A second call needs a fresh authorization.
 */
router.post(
  "/inspect",
  authenticate,
  resolveTenant,
  requirePermission("channels:manage:update"),
  validate(inspectSchema),
  async (req: Request, res: Response) => {
    const { code, path, businessPortfolioId, wabaIds } = req.body;

    let accessToken: string;
    try {
      accessToken = await MetaWhatsAppClient.exchangeCode({
        appId: META_APP_ID,
        appSecret: META_APP_SECRET,
        code,
      });
    } catch (err: any) {
      console.error("[wa-numbers] code exchange failed:", err?.message);
      return res
        .status(400)
        .json({ error: "Meta did not accept the authorization. Try connecting again.", code: "AUTHORIZATION_REJECTED" });
    }

    // Held server-side, keyed by tenant so one workspace's session can never be
    // replayed by another. Replacing the previous session is part of this call:
    // a relaunch is a new authorization, and the old token is from a grant the
    // customer walked away from.
    //
    // The replacement is scoped to THIS PERSON. With a tenant-wide pointer, a
    // second admin's inspect destroyed the first admin's in-flight session, and
    // the first learned about it only as an unexplained failure on Connect.
    const sessionId = await startSignupSession(
      req.tenantId!,
      { accessToken, path, businessPortfolioId, wabaIds, userId: req.user?.userId ?? undefined },
      req.user?.userId,
    );

    try {
      const view = await inspectView({ tenantId: req.tenantId!, accessToken, path, businessPortfolioId, wabaIds });
      return res.json({ data: { sessionId, ...view } });
    } catch (err: any) {
      // debug_token failing is the one unrecoverable case: we do not know what
      // the token can do, so every later call would be a guess.
      console.error("[wa-numbers] inspect failed:", err?.message);
      return res.status(502).json(META_UNREADABLE);
    }
  },
);

/**
 * The caller's own in-flight inspection, for resuming the connect screen after a reload (2026-12-07).
 *
 * Reads the PERSON's "current" pointer and the session it names, then inspects again with the
 * server-held token, so the answer is the same InspectResponse /inspect gave (sessionId plus candidates),
 * with each number's state as it is now (a number connected since shows alreadyConnectedHere).
 * Read-only: no code is spent, nothing is written, and the session's 15-minute expiry is not extended.
 *
 * 404 SESSION_NOT_FOUND when there is nothing to resume: no pointer, an expired or replaced session,
 * another person's or another workspace's. No user on the request is also 404: the tenant-wide pointer
 * fallback is never read here, because it is not this person's. The token is never in the response.
 */
router.get(
  "/inspect/current",
  authenticate,
  resolveTenant,
  requirePermission("channels:manage:update"),
  async (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "private, no-store");
    const current = await readCurrentSignupSession(req.tenantId!, req.user?.userId);
    if (!current) {
      return res.status(404).json({ error: "There is no WhatsApp connection in progress.", code: "SESSION_NOT_FOUND" });
    }
    const { sessionId, session } = current;
    try {
      const view = await inspectView({
        tenantId: req.tenantId!,
        accessToken: session.accessToken,
        path: session.path === "business-app" ? "business-app" : "new",
        businessPortfolioId: session.businessPortfolioId,
        wabaIds: session.wabaIds,
      });
      return res.json({ data: { sessionId, ...view } });
    } catch (err: any) {
      console.error("[wa-numbers] inspect current failed:", err?.message);
      return res.status(502).json(META_UNREADABLE);
    }
  },
);

const META_UNREADABLE = {
  error: "We could not read your WhatsApp setup from Meta. Try connecting again.",
  code: "META_UNREADABLE",
} as const;

/**
 * What a token can see, as the InspectResponse body without the sessionId. Shared by /inspect and
 * /inspect/current. Logs ids and counts only, never the token.
 */
async function inspectView(input: {
  tenantId: string;
  accessToken: string;
  path: "new" | "business-app";
  businessPortfolioId?: string;
  wabaIds?: string[];
}) {
  const { tenantId, accessToken, path, businessPortfolioId, wabaIds } = input;
  const known = await prisma.whatsAppNumber.findMany({
    select: { phoneNumberId: true, tenantId: true },
  });

  const inspection = await inspectMetaAssets({
    client: new MetaWhatsAppClient({ accessToken }),
    appId: META_APP_ID,
    appSecret: META_APP_SECRET,
    ourAppId: META_APP_ID,
    knownNumbers: new Map(known.map((n) => [n.phoneNumberId, n.tenantId])),
    tenantId,
    hints: { businessPortfolioId, wabaIds },
    includeHealth: true,
  });

  // One decision per number, so the UI can label each candidate with what
  // would actually happen to it before the customer commits.
  const candidates = inspection.numbers.map((n) => {
    const decision = selectFlow({ inspection, targetPhoneNumberId: n.phoneNumberId });
    return {
      phoneNumberId: n.phoneNumberId,
      phoneNumber: n.displayPhoneNumber,
      name: n.verifiedName,
      usesBusinessApp: n.isOnBizApp,
      alreadyConnectedHere: n.connectedToThisTenant,
      scenario: decision.scenario,
      message: decision.customerMessage,
      customerAction: decision.customerAction,
      blockers: decision.blockers,
      ...(decision.migrationOffer ? { migrationOffer: decision.migrationOffer } : {}),
      ...(n.isOnBizApp ? { businessAppOptions: businessAppOptions() } : {}),
    };
  });

  // Verification trail for dev runs. Logs only IDs and counts, never the
  // token and never customer message content, so it is safe to leave on.
  // `[wa-verify]` is greppable in `docker compose logs auth`.
  console.log(
    `[wa-verify] inspect tenant=${tenantId} path=${path} ` +
      `business_id=${businessPortfolioId || "-"} waba_ids=${(wabaIds || []).join(",") || "-"} ` +
      `candidates=${candidates.length} ` +
      `granted=${inspection.grantedScopes.join("|") || "-"} ` +
      `missing=${inspection.missingPermissions.join("|") || "-"} ` +
      `degraded=${inspection.degraded}`,
  );

  // What to tell the customer when this flow yielded nothing usable.
  // Computed server-side so the UI cannot drift from the rule, and so the
  // logic stays unit-tested rather than living in a component.
  const outcome = evaluatePathOutcome(path, candidates);

  return {
    path,
    outcome,
    candidates,
    // Surfaced so the UI can say what it could NOT check, rather than
    // silently reporting a narrower view as complete.
    degraded: inspection.degraded,
    degradedReasons: inspection.degradedReasons,
    missingPermissions: inspection.missingPermissions,
    portfolios: inspection.portfolios,
    inspectedAt: inspection.inspectedAt,
  };
}

// ─── Connect ONE number ──────────────────────────────────────

const connectSchema = z.object({
  /**
   * Handle returned by /inspect, which holds the exchanged business token
   * server-side. The browser never sees the token, and the single-use
   * authorization code is never exchanged twice.
   */
  sessionId: z.string().min(1),
  /** The ONE number to connect. Always required, even when only one exists. */
  phoneNumberId: z.string().min(1),
  /** Customer's existing two-step verification PIN, when Meta needs it. */
  twoStepPin: z.string().regex(/^\d{6}$/).optional(),
  dataLocalizationRegion: z.string().length(2).optional(),
});

/**
 * Connect exactly one number.
 *
 * `phoneNumberId` is required, and that is the single most important
 * difference from what this replaces: the previous route looped over every
 * number on the customer's WABA and rebound all of them, so a customer adding
 * their support line silently had their sales line rewritten too.
 *
 * The signup session is deliberately NOT consumed here. A customer who
 * authorised once and has three numbers should be able to add all three
 * without re-authorising for each, which is what makes multi-number setup
 * feel like one task rather than three. The session expires on its own.
 */
router.post(
  "/connect",
  authenticate,
  resolveTenant,
  requirePermission("channels:manage:update"),
  requireChannelCapacity,
  validate(connectSchema),
  async (req: Request, res: Response) => {
    const { sessionId, phoneNumberId, twoStepPin, dataLocalizationRegion } = req.body;

    // Tenant-keyed, so a session id leaked from one workspace cannot be used
    // to act on another. Null covers expired, replaced and foreign alike:
    // from the customer's side they are the same, start again.
    const session = await readSignupSession(req.tenantId!, sessionId);
    if (!session) {
      return res.status(410).json({
        error: "That WhatsApp connection has expired. Start connecting again.",
        code: "SESSION_EXPIRED",
      });
    }

    try {
      const { decision, result } = await inspectDecideOnboard({
        tenantId: req.tenantId!,
        userId: req.user?.userId,
        accessToken: session.accessToken,
        phoneNumberId,
        businessPortfolioId: session.businessPortfolioId,
        wabaIds: session.wabaIds,
        twoStepPin,
        dataLocalizationRegion,
      });

      if (decision.scenario === "BLOCKED") {
        return res.status(409).json({
          error: decision.customerMessage,
          code: "NUMBER_BLOCKED",
          blockers: decision.blockers,
        });
      }

      const number = result
        ? await prisma.whatsAppNumber.findUnique({ where: { id: result.numberId } })
        : null;

      console.log(
        `[wa-verify] connect tenant=${req.tenantId} phone_number_id=${phoneNumberId} ` +
          `scenario=${decision.scenario} waba_id=${decision.wabaId || "-"} ` +
          `state=${result?.state || "-"} pending=${result?.pendingAction || "-"} ` +
          `steps=${(result?.completedSteps || []).join(",") || "-"} ` +
          `webhook_subscribed=${number?.webhookSubscribed ?? "-"} ` +
          `platform_type=${number?.platformType || "-"} is_on_biz_app=${number?.isOnBizApp ?? "-"}`,
      );

      return res.status(201).json({
        data: {
          scenario: decision.scenario,
          message: result?.message || decision.customerMessage,
          state: result?.state,
          pendingAction: result?.pendingAction,
          completedSteps: result?.completedSteps,
          health: number ? buildHealthReport(number) : undefined,
          ...(decision.migrationOffer ? { migrationOffer: decision.migrationOffer } : {}),
        },
      });
    } catch (err: any) {
      console.error("[wa-numbers] connect failed:", err?.message);
      return res.status(500).json({ error: "We could not finish connecting this number.", code: "CONNECT_FAILED" });
    }
  },
);

// ─── Resume a number that was waiting on the customer ────────

const resumeSchema = z.object({
  twoStepPin: z.string().regex(/^\d{6}$/).optional(),
  verificationCode: z.string().min(4).max(8).optional(),
});

/**
 * Supply what the customer was asked for and continue that number's pipeline.
 *
 * Scoped to one number; the other numbers on the workspace are not read, not
 * written and not affected.
 */
router.post(
  "/numbers/:id/resume",
  authenticate,
  resolveTenant,
  requirePermission("channels:manage:update"),
  validate(resumeSchema),
  async (req: Request, res: Response) => {
    const number = await prisma.whatsAppNumber.findFirst({
      where: { id: paramId(req), tenantId: req.tenantId! },
    });
    if (!number) return res.status(404).json({ error: "Number not found.", code: "NUMBER_NOT_FOUND" });

    const channel = await prisma.channelAccount.findUnique({
      where: { id: number.channelAccountId },
      select: { credentials: true },
    });
    if (!channel) return res.status(409).json({ error: "This number needs reconnecting.", code: "RECONNECT_REQUIRED" });

    let accessToken: string;
    try {
      accessToken = decryptCredentials(channel.credentials as any)?.accessToken;
      if (!accessToken) throw new Error("no token");
    } catch {
      return res.status(409).json({
        error: "GOTCHA's access to this number has expired. Reconnect it.",
        code: "TOKEN_EXPIRED",
      });
    }

    try {
      const { decision, result } = await inspectDecideOnboard({
        tenantId: req.tenantId!,
        userId: req.user?.userId,
        accessToken,
        phoneNumberId: number.phoneNumberId,
        businessPortfolioId: number.businessPortfolioId || undefined,
        wabaIds: [number.wabaId],
        twoStepPin: req.body.twoStepPin,
      });

      const refreshed = result
        ? await prisma.whatsAppNumber.findUnique({ where: { id: result.numberId } })
        : null;

      return res.json({
        data: {
          scenario: decision.scenario,
          state: result?.state,
          pendingAction: result?.pendingAction,
          message: result?.message,
          health: refreshed ? buildHealthReport(refreshed) : undefined,
        },
      });
    } catch (err: any) {
      console.error("[wa-numbers] resume failed:", err?.message);
      return res.status(500).json({ error: "We could not finish setting up this number.", code: "SETUP_FAILED" });
    }
  },
);

// ─── Health ──────────────────────────────────────────────────

router.post(
  "/numbers/:id/refresh",
  authenticate,
  resolveTenant,
  requirePermission("channels:manage:read"),
  async (req: Request, res: Response) => {
    const owned = await prisma.whatsAppNumber.findFirst({
      where: { id: paramId(req), tenantId: req.tenantId! },
      select: { id: true },
    });
    if (owned) {
      const report = await refreshNumberHealth(owned.id);
      return res.json({ data: report });
    }
    // An unprofiled (legacy) account, by its channel account id (2026-10-09):
    // the same read as the 6-hourly check, one Graph GET plus the platformMeta
    // merge. Never reconnects and never writes to Meta.
    return refreshUnprofiled(req, res);
  },
);

async function refreshUnprofiled(req: Request, res: Response) {
  const account = await prisma.channelAccount.findFirst({
    where: { id: paramId(req), tenantId: req.tenantId!, channel: "WHATSAPP" },
    select: { ...UNPROFILED_SELECT, credentials: true },
  });
  if (!account) return res.status(404).json({ error: "Number not found.", code: "NUMBER_NOT_FOUND" });
  // A profiled number refreshes through its own row, above.
  const profiled = await prisma.whatsAppNumber.findFirst({
    where: { tenantId: req.tenantId!, phoneNumberId: account.externalId },
    select: { id: true },
  });
  if (profiled) return res.status(404).json({ error: "Number not found.", code: "NUMBER_NOT_FOUND" });

  // Once a minute per account, across replicas: a key that expires on its own.
  const slot = await getRedis().set(`wa-number-refresh:${account.id}`, "1", "PX", UNPROFILED_REFRESH_EVERY_MS, "NX");
  if (slot !== "OK") {
    res.setHeader("Retry-After", String(Math.ceil(UNPROFILED_REFRESH_EVERY_MS / 1000)));
    return res.status(429).json({ error: "This number was refreshed a moment ago. Try again in a minute.", code: "RATE_LIMITED" });
  }

  let accessToken: string | undefined;
  try {
    accessToken = decryptCredentials(account.credentials as any)?.accessToken;
  } catch {
    accessToken = undefined;
  }
  if (!accessToken) {
    return res.status(409).json({ error: "GOTCHA's access to this number has expired. Reconnect it.", code: "TOKEN_EXPIRED" });
  }

  const details = await whatsappNumberDetails(account.externalId, accessToken);
  if (!details) {
    return res.status(502).json({ error: "Meta did not answer for this number. Nothing was changed.", code: "META_UNREADABLE" });
  }
  // A number added by hand never recorded its business account. Asked of Meta
  // here, on the click, and only while unknown: a stored wabaId or name is
  // never overwritten, and an ambiguous or failed answer leaves both as they were.
  let meta: Record<string, unknown> = withWhatsAppNumberDetails(account.platformMeta, details);
  if (storedText(account.platformMeta, "wabaId")) {
    console.log("[wa-numbers] waba lookup: skipped reason=already_known");
  } else {
    const waba = await wabaOfToken(accessToken, { id: META_APP_ID, secret: META_APP_SECRET });
    if (waba) meta = { ...meta, wabaId: waba.wabaId, ...(storedText(account.platformMeta, "wabaName") ? {} : { wabaName: waba.wabaName }) };
  }
  const updated = await prisma.channelAccount.update({
    where: { id: account.id },
    data: { platformMeta: meta as any, lastHealthCheck: new Date() },
    select: UNPROFILED_SELECT,
  });
  const primary = await primaryWhatsAppState(req.tenantId!, prisma);
  return res.json({ data: unprofiledRow(updated, primary.channelAccountId) });
}

const repairSchema = z.object({
  action: z.enum(["RESUBSCRIBE_WEBHOOKS", "REFRESH_STATUS", "REQUEST_HISTORY_SYNC"]),
});

router.post(
  "/numbers/:id/repair",
  authenticate,
  resolveTenant,
  requirePermission("channels:manage:update"),
  validate(repairSchema),
  async (req: Request, res: Response) => {
    const owned = await prisma.whatsAppNumber.findFirst({
      where: { id: paramId(req), tenantId: req.tenantId! },
      select: { id: true },
    });
    if (!owned) return res.status(404).json({ error: "Number not found.", code: "NUMBER_NOT_FOUND" });

    const result = await repairNumber(owned.id, req.body.action as RepairAction);
    return res.status(result.succeeded ? 200 : 502).json({ data: result });
  },
);

// ─── Disconnect ──────────────────────────────────────────────

/**
 * Remove ONE number.
 *
 * The cross-number safety is in `disconnectNumber`: Meta subscribes webhooks
 * per WABA, so unsubscribing here would silence sibling numbers sharing that
 * account. The service checks for siblings first and leaves the subscription
 * alone when any remain.
 */
router.delete(
  "/numbers/:id",
  authenticate,
  resolveTenant,
  requirePermission("channels:manage:update"),
  async (req: Request, res: Response) => {
    const removing = await prisma.whatsAppNumber.findFirst({
      where: { id: paramId(req), tenantId: req.tenantId! },
      select: { channelAccountId: true },
    });
    const result = await disconnectNumber(paramId(req), req.tenantId!);
    if (!result.succeeded) return res.status(404).json({ error: result.message, code: "NUMBER_NOT_FOUND" });
    // The primary moves on by itself (the next by connectedAt); the stored
    // choice is dropped if it was this number, and the caller is told who
    // sends now.
    const primary = removing
      ? await releasePrimaryIfRemoved(req.tenantId!, removing.channelAccountId, prisma)
      : await primaryWhatsAppState(req.tenantId!, prisma);
    return res.json({ data: result, primary });
  },
);

// ─── Primary number ──────────────────────────────────────────

/**
 * The number that sends when nothing more specific chose one: an unbound
 * template's Meta calls, approval requests to managers and the reply to their
 * tap, a new abandoned-cart conversation, an unbound voice-flow or missed-call
 * template. A conversation's own replies always use the conversation's number.
 * null clears the choice, back to the first active number by connectedAt.
 */
const primarySchema = z.object({ channelAccountId: z.string().min(1).nullable() });

router.patch(
  "/primary",
  authenticate,
  resolveTenant,
  requirePermission("channels:manage:update"),
  validate(primarySchema),
  async (req: Request, res: Response) => {
    try {
      const data = await setPrimaryWhatsAppAccount(req.tenantId!, req.body.channelAccountId, req.user?.userId, prisma);
      return res.json({ data });
    } catch (err: any) {
      if (err instanceof PrimaryNumberError) {
        const error = err.code === "WHATSAPP_NUMBER_NOT_FOUND"
          ? "That WhatsApp number is not connected here."
          : "That WhatsApp number is disconnected, so it cannot be the primary.";
        return res.status(err.status).json({ error, code: err.code });
      }
      console.error("[wa-numbers] set primary failed:", err?.message);
      return res.status(500).json({ error: "We could not save the primary number.", code: "PRIMARY_SAVE_FAILED" });
    }
  },
);

// ─── Exclusions - numbers the owner keeps on their own phone ─

/**
 * Coexistence delivers EVERY conversation on the number to us, including the
 * ones that were never meant for a shared inbox. These rules are the only way
 * to say "that one is mine" short of not connecting Coexistence at all.
 *
 * Scoped to a `channelAccountId` when the caller names a number, so a tenant
 * running two WhatsApp numbers can exclude a contact on the one that lives in
 * the app without silently dropping the same person on the other.
 */
router.get(
  "/exclusions",
  authenticate,
  resolveTenant,
  requirePermission("channels:manage:read"),
  async (req: Request, res: Response) => {
    // ?channelAccountId=: one number's rules plus the legacy "every number"
    // rules (they apply to it too). Without it, every rule of the workspace.
    const forNumber = typeof req.query.channelAccountId === "string" && req.query.channelAccountId ? req.query.channelAccountId : null;
    const rules = await prisma.inboundExclusion.findMany({
      where: {
        tenantId: req.tenantId!,
        channel: "WHATSAPP",
        ...(forNumber ? { OR: [{ channelAccountId: forNumber }, { channelAccountId: null }] } : {}),
      },
      orderBy: { createdAt: "desc" },
    });
    return res.json({
      data: rules.map((r) => ({
        id: r.id,
        value: r.displayValue || r.customerExternalId,
        normalized: r.customerExternalId,
        channelAccountId: r.channelAccountId,
        note: r.note,
        createdAt: r.createdAt,
      })),
    });
  },
);

router.post(
  "/exclusions",
  authenticate,
  resolveTenant,
  requirePermission("channels:manage:update"),
  async (req: Request, res: Response) => {
    const raw = String(req.body?.value ?? "");
    const normalized = normalizeExclusionValue(raw);
    // A rule that matches nothing is worse than no rule: it sits in the list
    // looking like protection the owner does not actually have.
    if (normalized.length < 6) {
      return res.status(400).json({ error: "invalid_number", message: "Enter a phone number with at least 6 digits." });
    }

    // Every new rule belongs to one number: a contact private on one number
    // is not silently dropped on another. (Rules with no number are legacy.)
    // An account id from another tenant must not scope our rule.
    const channelAccountId = req.body?.channelAccountId ? String(req.body.channelAccountId) : null;
    if (!channelAccountId) {
      return res.status(400).json({ error: "channel_account_required", message: "Choose the WhatsApp number this contact is private on." });
    }
    const owned = await prisma.channelAccount.findFirst({
      where: { id: channelAccountId, tenantId: req.tenantId!, channel: "WHATSAPP" },
      select: { id: true },
    });
    if (!owned) return res.status(404).json({ error: "channel_account_not_found" });

    const note = req.body?.note ? String(req.body.note).slice(0, 280) : null;

    // Re-adding a contact already private on THIS number updates the note
    // (not a duplicate the owner cannot see or fix). The same contact on
    // another number is a separate rule; a rule is never moved between numbers.
    const key = { tenantId: req.tenantId!, channel: "WHATSAPP" as const, channelAccountId, customerExternalId: normalized };
    const data = { displayValue: exclusionDisplayValue(raw), note };
    let existing = await prisma.inboundExclusion.findFirst({ where: key, select: { id: true } });
    let rule;
    if (!existing) {
      try {
        rule = await prisma.inboundExclusion.create({ data: { ...key, ...data, createdBy: req.user?.userId ?? null } });
      } catch (err: any) {
        // Two adds of the same contact at once: the unique index let one in;
        // the other becomes an update of it.
        if (err?.code !== "P2002") throw err;
        existing = await prisma.inboundExclusion.findFirst({ where: key, select: { id: true } });
        if (!existing) throw err;
      }
    }
    if (existing) rule = await prisma.inboundExclusion.update({ where: { id: existing.id }, data });

    return res.status(existing ? 200 : 201).json({
      data: { id: rule!.id, value: rule!.displayValue, normalized: rule!.customerExternalId, channelAccountId: rule!.channelAccountId, note: rule!.note },
    });
  },
);

router.delete(
  "/exclusions/:id",
  authenticate,
  resolveTenant,
  requirePermission("channels:manage:update"),
  async (req: Request, res: Response) => {
    // deleteMany with the tenant in the filter: `delete` by id alone would
    // remove another workspace's rule on a guessed id.
    const removed = await prisma.inboundExclusion.deleteMany({
      where: { id: paramId(req), tenantId: req.tenantId! },
    });
    if (removed.count === 0) return res.status(404).json({ error: "not_found" });
    return res.json({ data: { removed: removed.count } });
  },
);

// ─── Audit trail ─────────────────────────────────────────────

/**
 * Every step taken against one number, with Meta's own responses.
 *
 * Phase 10 requires showing the exact reason and the API response when
 * something fails. Bodies were redacted of anything token-shaped before being
 * stored, so this is safe to return.
 */
router.get(
  "/numbers/:id/events",
  authenticate,
  resolveTenant,
  requirePermission("channels:manage:read"),
  async (req: Request, res: Response) => {
    const owned = await prisma.whatsAppNumber.findFirst({
      where: { id: paramId(req), tenantId: req.tenantId! },
      select: { id: true },
    });
    if (!owned) return res.status(404).json({ error: "Number not found.", code: "NUMBER_NOT_FOUND" });

    const events = await prisma.whatsAppNumberEvent.findMany({
      where: { numberId: owned.id },
      orderBy: { createdAt: "desc" },
      take: 100,
    });
    return res.json({ data: events });
  },
);

export default router;
