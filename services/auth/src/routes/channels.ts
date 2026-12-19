import { relevanceChannel } from "@chatcenter/shared/src/lib/conversation-relevance";
import crypto from "crypto";
import { Router, Request, Response } from "express";
import { z } from "zod";
import axios from "axios";
import jwt from "jsonwebtoken";
import { splitErrorCode, withErrorCode } from "../lib/error-code";
// Every row a route answers with goes through this one serializer (2026-10-10).
import { publicChannelAccount } from "../lib/channel-account-dto";
import { parseHandlerInput, handlerView } from "../lib/channel-handler";
import { heldElsewhere, takeOverFromOtherTenant } from "../lib/channel-claim";
import emailTemplateRouter, { deleteEmailTemplateFor } from "./email-template";
import {
  prisma,
  // The website widget shares its experience config with the Shopify
  // storefront widget - see packages/shared/src/lib/webchat-widget.ts.
  normalizeWebchatConfig,
  isLegacyWebchatSettings,
  readChannelHandovers,
  writeChannelHandover,
  parseHandoverInput,
  handoverView,
  liveHandoverModes,
  primaryWhatsAppState,
  authenticate,
  resolveTenant,
  requirePermission,
  requirePermissionOrRole,
  requireCapacity,
  validate,
  getRedis,
  encryptCredentials,
  decryptCredentials,
  mintOAuthState,
  consumeOAuthState,
  getOAuthStateSecret,
  resolvePrincipal, metaGraphBaseUrl, metaGraphVersion,
  buildEmbeddedSignupLaunch,
  embeddedSignupDialogUrl,
  EMBEDDED_SIGNUP_DIALOG_VERSION,
  exchangeSignupCode,
  signupTokenWabaIds,
  subscribeSignupWaba,
  listSignupPhoneIds,
  getSignupPhoneDetails,
  registerSignupPhone,
  isPlatformPhoneNumberId,
  isPlatformWaba,
  resolveAppPublicUrl,
  hasPermission,
  assertWithinLimit,
  handleEntitlementError,
  EntitlementDeniedError,
  webchatSeedConfig,
  WEBCHAT_COPY,
  releasePrimaryIfRemoved,
  writeAudit,
  readSiteChatFacts,
  siteChatRefusalOf,
} from "@chatcenter/shared";
import { startPageSession, readPageSession, endPageSession, type PageCandidate } from "../services/messenger/page-session";

const router = Router();

// A channel's HTML email template: /api/channels/:channelAccountId/email-template.
router.use(emailTemplateRouter);

/**
 * What a WhatsApp number's account remembers about it: its WABA, and the
 * number itself as Meta shows it. The number was fetched at connect and then
 * dropped, so the channels screen could name the account but never show its
 * phone number (2026-10-09). Merged into what is already there, so a
 * reconnect never erases state another writer keeps on the same blob.
 */
export function whatsappMeta(
  prev: unknown,
  wabaId: string | undefined,
  details: { display_phone_number?: string; verified_name?: string; quality_rating?: string },
): Record<string, unknown> {
  const base = prev && typeof prev === "object" && !Array.isArray(prev) ? (prev as Record<string, unknown>) : {};
  return {
    ...base,
    ...(wabaId ? { wabaId } : {}),
    ...(details.quality_rating ? { qualityRating: details.quality_rating } : {}),
    ...(details.display_phone_number ? { displayPhoneNumber: details.display_phone_number } : {}),
    ...(details.verified_name ? { verifiedName: details.verified_name } : {}),
  };
}

/**
 * Plan channel limit.
 *
 * Counts the organization's CONNECTED channel accounts, so a disconnected
 * account frees its seat rather than permanently consuming one. Applied to
 * every direct-connect route; OAuth callbacks re-check through the same helper
 * at the point they create the account.
 */
const countChannels = (tenantId: string) =>
  prisma.channelAccount.count({ where: { tenantId, connectionStatus: { not: "DISCONNECTED" } } });
const requireChannelCapacity = requireCapacity("limit:channels", countChannels);

/**
 * Starting a channel OAuth is a connect, so it takes the connect permission
 * like every other connect route; a hard role==ADMIN refused a member who
 * holds it. ADMIN still passes where licensing predates the catalog
 * (2026-10-09).
 */
const requireChannelConnect = requirePermissionOrRole("channels:manage:update", "ADMIN");

/** The provider's own reason, one short line, for the log sentence beside a code. */
function providerReason(err: any): string {
  const raw = err?.response?.data?.error?.message ?? err?.response?.data?.error_description ?? err?.message ?? "unknown error";
  return String(raw).replace(/\s+/g, " ").slice(0, 300);
}

/**
 * Codes that say "the token is fine, the subscription is not". A token check
 * proves nothing about them, so it must not clear them (2026-10-09).
 */
const SUBSCRIPTION_GAP_CODES = new Set(["SUBSCRIBE_FAILED", "WATCH_FAILED", "OUTLOOK_SUBSCRIPTION_FAILED"]);



const META_APP_ID = process.env.META_APP_ID || "";
const META_APP_SECRET = process.env.META_APP_SECRET || "";
const EMBEDDED_SIGNUP_CONFIG_ID = process.env.WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID || "";
const OAUTH_REDIRECT_URI = process.env.OAUTH_REDIRECT_URI || "";
const FRONTEND_URL = resolveAppPublicUrl(process.env);
const FB_API_URL = metaGraphBaseUrl(process.env.FACEBOOK_API_URL);
// OAuth `state` signing only - not user auth. See getOAuthStateSecret().

// Instagram API with Instagram Login (direct IG Business connect - no Facebook Page).
// These are the *Instagram* app credentials from the Meta App Dashboard
// ("Instagram API setup with Instagram login"), which differ from META_APP_ID/SECRET.
// INSTAGRAM_OAUTH_REDIRECT_URI must be registered under that product; falls back to
// the shared OAuth callback when unset.
// Falls back to the Meta app credentials - when Instagram Login is added to the
// SAME Meta app, the dashboard shows the same app id/secret, so no duplication needed.
const INSTAGRAM_APP_ID = process.env.INSTAGRAM_APP_ID || META_APP_ID;
const INSTAGRAM_APP_SECRET = process.env.INSTAGRAM_APP_SECRET || META_APP_SECRET;
const INSTAGRAM_OAUTH_REDIRECT_URI = process.env.INSTAGRAM_OAUTH_REDIRECT_URI || OAUTH_REDIRECT_URI;
// graph.instagram.com (Instagram Login) does NOT accept a version-prefixed path
// for these edges (/me, /access_token, /me/subscribed_apps) - a versioned path is
// treated as an unknown node and returns "Unsupported request". Must be unversioned.
// Intentionally OUTSIDE central Meta versioning: graph.instagram.com
// (Instagram Login) rejects version-prefixed paths. See meta-graph-version.ts.
const IG_API_URL = process.env.INSTAGRAM_API_URL || "https://graph.instagram.com";

// Google (Gmail) OAuth
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || "";
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || "";
const GOOGLE_OAUTH_REDIRECT_URI = process.env.GOOGLE_OAUTH_REDIRECT_URI || "";

// Microsoft (Outlook) OAuth
const MICROSOFT_CLIENT_ID = process.env.MICROSOFT_CLIENT_ID || "";
const MICROSOFT_CLIENT_SECRET = process.env.MICROSOFT_CLIENT_SECRET || "";
const MICROSOFT_OAUTH_REDIRECT_URI = process.env.MICROSOFT_OAUTH_REDIRECT_URI || "";
const MICROSOFT_TENANT_ID = process.env.MICROSOFT_TENANT_ID || "common";

// Slack OAuth
const SLACK_CLIENT_ID = process.env.SLACK_CLIENT_ID || "";
const SLACK_CLIENT_SECRET = process.env.SLACK_CLIENT_SECRET || "";
const SLACK_OAUTH_REDIRECT_URI = process.env.SLACK_OAUTH_REDIRECT_URI || "";
const SLACK_SIGNING_SECRET = process.env.SLACK_SIGNING_SECRET || "";

// ─── Auto-create router rule for email channels ─────────────
async function ensureEmailRouterRule(tenantId: string, channel: "GMAIL" | "OUTLOOK", displayName: string) {
  try {
    // Check if a router rule with a channel condition for this email type already exists
    const existingRules = await prisma.routerRule.findMany({
      where: { tenantId },
      orderBy: { position: "asc" },
    });
    const hasChannelRule = existingRules.some((r) => {
      const conditions = (r.conditions as any[]) || [];
      return conditions.some((c: any) => c.type === "channel" && c.value?.toUpperCase() === channel);
    });
    if (hasChannelRule) return;

    // Email rules go first - shift all existing rules down by 1
    await prisma.$transaction(
      existingRules.map((r) =>
        prisma.routerRule.update({
          where: { id: r.id },
          data: { position: r.position + 1 },
        })
      )
    );

    await prisma.routerRule.create({
      data: {
        tenantId,
        name: `${channel === "GMAIL" ? "Gmail" : "Outlook"} - ${displayName}`,
        position: 1,
        conditions: [{ type: "channel", operator: "equals", value: channel.toLowerCase() }],
        logic: "AND",
        routeType: "HUMAN",
        enabled: true,
        isDefault: false,
      },
    });

    // Auto-create default fallback rule if none exists
    const hasDefault = existingRules.some((r) => r.isDefault);
    if (!hasDefault) {
      await prisma.routerRule.create({
        data: {
          tenantId,
          name: "Default Fallback",
          position: existingRules.length + 2,
          conditions: [],
          logic: "AND",
          routeType: "HUMAN",
          enabled: true,
          isDefault: true,
        },
      });
    }
    console.log(`[CHANNELS] Auto-created router rule for ${channel} channel (${displayName})`);
  } catch (err) {
    console.warn(`[CHANNELS] Failed to auto-create router rule for ${channel}:`, err);
  }
}

// ─── List Connected Channels ─────────────────────────────────

router.get("/", authenticate, resolveTenant, requirePermission("channels:manage:read"), async (req: Request, res: Response) => {
  try {
    // Optional volume window. `conversationsInWindow` is OMITTED when neither
    // bound is given, never zero: "you did not ask" must not render as "there
    // were none". One bound is legal and leaves the other end open.
    const rawFrom = typeof req.query.from === "string" ? req.query.from : undefined;
    const rawTo = typeof req.query.to === "string" ? req.query.to : undefined;
    const badDates: Array<{ field: string; message: string }> = [];
    const parse = (v: string | undefined, field: string): Date | undefined => {
      if (v === undefined) return undefined;
      const d = new Date(v);
      if (Number.isNaN(d.getTime())) {
        badDates.push({ field, message: `${field} must be an ISO-8601 date` });
        return undefined;
      }
      return d;
    };
    const from = parse(rawFrom, "from");
    const to = parse(rawTo, "to");
    if (badDates.length > 0) {
      res.status(422).json({ error: "Invalid channel window", details: badDates });
      return;
    }
    const windowed = from !== undefined || to !== undefined;

    const accounts = await prisma.channelAccount.findMany({
      where: { tenantId: req.tenantId! },
      select: {
        id: true,
        channel: true,
        externalId: true,
        displayName: true,
        isActive: true,
        connectionStatus: true,
        connectedAt: true,
        tokenExpiresAt: true,
        lastError: true,
        lastHealthCheck: true,
        platformMeta: true,
        relevanceFilterEnabled: true,
        handlerUserId: true,
        createdAt: true,
        updatedAt: true,
        _count: { select: { conversations: { where: { status: { not: "CLOSED" } } } } },
      },
      orderBy: { createdAt: "asc" },
    });

    // Each account's handler (2026-11-29): the team, or one member with their display name (one lookup, only
    // when an account has one).
    const handlerIds = [...new Set(accounts.map((a) => a.handlerUserId).filter((x): x is string => !!x))];
    const handlerNames = new Map<string, string>(
      handlerIds.length
        ? (await prisma.user.findMany({ where: { tenantId: req.tenantId!, id: { in: handlerIds } }, select: { id: true, name: true } })).map((u) => [u.id, u.name] as [string, string])
        : [],
    );

    // Each account's hand-over (2026-11-30): the saved mode, else the webchat widget's allowHumanHandoff, else inbox.
    // Credentials are read only for that one flag and never returned.
    const handovers = await readChannelHandovers(req.tenantId!);
    const waAvailable = await whatsappContinuationAvailable(req.tenantId!);
    // Every webchat account's widget config is read once: the hand-over fallback (only where nothing is saved) and
    // the widget's "Continue on WhatsApp" switch (2026-12-09, Channels' Website row; read-only, set on the widget screen).
    const webchatAll = accounts.filter((a) => String(a.channel) === "WEBCHAT").map((a) => a.id);
    const widgetConfigs = new Map<string, ReturnType<typeof normalizeWebchatConfig>>(
      webchatAll.length
        ? (await prisma.channelAccount.findMany({ where: { tenantId: req.tenantId!, id: { in: webchatAll } }, select: { id: true, credentials: true } }))
          .map((w) => [w.id, normalizeWebchatConfig(w.credentials)] as [string, ReturnType<typeof normalizeWebchatConfig>])
        : [],
    );
    const widgetAllows = new Map<string, boolean>(
      [...widgetConfigs].filter(([id]) => !handovers[id]).map(([id, c]) => [id, c.behaviour.allowHumanHandoff] as [string, boolean]),
    );
    const webchatWhatsappOf = (id: string) => {
      const wa = (widgetConfigs.get(id)?.ux as any)?.whatsapp;
      return { enabled: wa?.enabled === true, channelAccountId: typeof wa?.channelAccountId === "string" && wa.channelAccountId ? wa.channelAccountId : null };
    };
    const handoverOf = (a: { id: string; channel: unknown }) => handoverView(handovers[a.id], { widgetAllowsHandoff: widgetAllows.get(a.id) ?? null }, String(a.channel) !== "WHATSAPP" && waAvailable);

    // The code a writer stored beside the sentence (lib/error-code), served apart.
    // The relevance filter only means something on a message channel (null elsewhere: no switch to show).
    const withCode = <T extends { lastError: string | null; platformMeta: unknown; channel: unknown; relevanceFilterEnabled?: boolean; handlerUserId: string | null }>({ handlerUserId, ...a }: T) => ({
      ...publicChannelAccount(a),
      ...splitErrorCode(a.lastError),
      relevanceFilterEnabled: relevanceChannel(a.channel) ? a.relevanceFilterEnabled !== false : null,
      handler: handlerView(handlerUserId, handlerNames),
      handover: handoverOf(a as any),
      // WEBCHAT only: the widget's "Continue on WhatsApp" switch and its number (read-only here).
      ...(String(a.channel) === "WEBCHAT" ? { webchatWhatsapp: webchatWhatsappOf((a as any).id) } : {}),
      // The number's reopen template (Omer I4); null: GOTCHA's own (gotcha_reopen). WhatsApp only.
      ...(String(a.channel) === "WHATSAPP" ? { reopenTemplateId: typeof (a.platformMeta as any)?.reopenTemplateId === "string" ? (a.platformMeta as any).reopenTemplateId : null } : {}),
    });
    if (!windowed) {
      res.json({ data: accounts.map(withCode) });
      return;
    }

    // One groupBy for every account rather than a count per row. Keyed by
    // `createdAt`: the window counts conversations that STARTED in it, which is
    // what "volume over a period" means - a long-running conversation belongs
    // to the period it began, not to every period it stayed open through.
    //
    // Conversations whose `channelAccountId` is null are invisible here by
    // construction, and that is the point: the relation is onDelete SetNull, so
    // a null means either the account was deleted or one never existed, and
    // those two are indistinguishable in the data. This surface is driven by
    // accounts that EXIST, so it never has to label a bucket it cannot explain.
    // Reconciling that volume is analytics' job, not this screen's.
    const grouped = await prisma.conversation.groupBy({
      by: ["channelAccountId"],
      where: {
        tenantId: req.tenantId!,
        channelAccountId: { not: null },
        createdAt: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) },
      },
      _count: { _all: true },
    });
    const inWindow = new Map<string, number>();
    for (const row of grouped) {
      if (row.channelAccountId) inWindow.set(row.channelAccountId, row._count._all);
    }

    res.json({
      data: accounts.map((a) => ({
        ...withCode(a),
        // Absent from the group-by means zero, not unknown: the query covers
        // every non-null assignment in the tenant for this window.
        conversationsInWindow: inWindow.get(a.id) ?? 0,
      })),
    });
  } catch (err) {
    console.error("List channels error:", err);
    res.status(500).json({ error: "Failed to list channels" });
  }
});

// ─── Channel-connectivity summary (all roles) ─────────────────────────────
// The Inbox/History empty states need to know WHY a list is empty ("no
// channel connected" vs "channel broken" vs "no conversations yet"), and
// agents see those pages too - the full listing above is ADMIN-only. This
// returns health COUNTS only: no tokens, external ids, or error details.
/**
 * GET /channels/state - one row per channel, not four counts.
 *
 * `/summary` answers "how many are connected". Day one has to say WHICH:
 * "WhatsApp connected, Instagram awaiting verification". A count cannot name a
 * channel and cannot distinguish connected-but-unverified from connected, and
 * those are the two states the setup screen exists to tell apart.
 *
 * Any tenant member sees each channel and its state. The channel's identifier
 * (a phone number id, a page id) and its last error are for people who manage
 * channels (channels:manage:read): an agent's empty inbox needs to know a
 * channel is broken, not the provider's message about why (2026-10-09 review).
 */
router.get("/state", authenticate, resolveTenant, async (req: Request, res: Response) => {
  try {
    const u = (req as any).user ?? {};
    const manages = await hasPermission(
      { userId: u.userId, tenantId: req.tenantId!, role: u.role, departmentRole: u.departmentRole },
      "channels:manage:read",
    ).catch(() => false);
    const rows = await prisma.channelAccount.findMany({
      where: { tenantId: req.tenantId! },
      select: {
        id: true,
        channel: true,
        displayName: true,
        externalId: true,
        connectionStatus: true,
        isActive: true,
        platformMeta: true,
        lastError: true,
      },
      orderBy: [{ channel: "asc" }, { createdAt: "asc" }],
    });

    res.json({
      data: rows.map((r) => {
        const meta = (r.platformMeta ?? {}) as Record<string, unknown>;
        return {
          id: r.id,
          // The platform's ChannelType, uppercase, as everywhere else.
          channel: r.channel,
          // What the owner calls it - a page name or a number - so the screen
          // can say WHICH WhatsApp when there are three.
          displayName: r.displayName ?? null,
          identifier: manages ? r.externalId ?? null : null,
          connectionStatus: r.connectionStatus,
          isActive: r.isActive,
          // Verification is a SEPARATE axis from connection: Meta hands back a
          // connected number whose display name is still under review, and a
          // screen that collapses the two tells the owner they are live when
          // they cannot send.
          verification: readVerification(meta),
          ...splitErrorCode(manages ? r.lastError : null),
        };
      }),
    });
  } catch (err) {
    console.error("Channel state error:", err);
    res.status(500).json({ error: "Failed to get channel state" });
  }
});

/**
 * The provider's verification state, normalised to codes the client
 * translates. Unknown rather than a guess when the provider has not said:
 * a channel we have not heard about is not a channel that failed.
 */
function readVerification(meta: Record<string, unknown>): string {
  const raw = [
    meta.verificationStatus,
    meta.verified_name_status,
    meta.name_status,
    meta.quality_rating ? "APPROVED" : undefined,
  ].find((v) => typeof v === "string") as string | undefined;

  if (!raw) return "UNKNOWN";
  const v = raw.toUpperCase();
  if (["APPROVED", "VERIFIED"].includes(v)) return "VERIFIED";
  if (["PENDING", "PENDING_REVIEW", "IN_REVIEW", "SUBMITTED"].includes(v)) return "PENDING";
  if (["DECLINED", "REJECTED", "FAILED"].includes(v)) return "REJECTED";
  return "UNKNOWN";
}

// Any tenant member, on purpose: counts only, no names, ids or errors, so an
// agent's empty Inbox can say "no channel connected" (2026-10-09 review).
router.get("/summary", authenticate, resolveTenant, async (req: Request, res: Response) => {
  try {
    const rows = await prisma.channelAccount.findMany({
      where: { tenantId: req.tenantId! },
      select: { connectionStatus: true, isActive: true },
    });
    const connected = rows.filter((r) => r.connectionStatus === "CONNECTED" && r.isActive).length;
    const unhealthy = rows.filter((r) => r.connectionStatus === "ERROR" || r.connectionStatus === "DISCONNECTED").length;
    const pending = rows.filter((r) => r.connectionStatus === "PENDING").length;
    res.json({ data: { total: rows.length, connected, unhealthy, pending } });
  } catch (err) {
    console.error("Channel summary error:", err);
    res.status(500).json({ error: "Failed to get channel summary" });
  }
});

/**
 * One post as the trigger picker reads it. The old keys stay (caption "", createdAt, source) beside the new ones:
 * platform, mediaType (IMAGE, VIDEO, CAROUSEL_ALBUM, REEL; a page post PHOTO or TEXT) and timestamp. The id is the
 * one the comment webhook carries (an IG media id; a page post's "<page>_<post>"), so a stored postIds matches it.
 */
export function postItem(channel: "MESSENGER" | "INSTAGRAM", x: any) {
  if (channel === "MESSENGER") {
    return { id: String(x?.id ?? ""), platform: "MESSENGER" as const, caption: x?.message || "", mediaType: x?.full_picture ? "PHOTO" : "TEXT", thumbnailUrl: x?.full_picture || null, permalink: x?.permalink_url || null, createdAt: x?.created_time || null, timestamp: x?.created_time || null, source: "page" as const };
  }
  const mediaType = x?.media_product_type === "REELS" ? "REEL" : String(x?.media_type || "IMAGE");
  // A video or reel shows its thumbnail; an image its own media.
  const thumbnailUrl = x?.media_type === "VIDEO" ? (x?.thumbnail_url || x?.media_url || null) : (x?.media_url || null);
  return { id: String(x?.id ?? ""), platform: "INSTAGRAM" as const, caption: x?.caption || "", mediaType, thumbnailUrl, permalink: x?.permalink || null, createdAt: x?.timestamp || null, timestamp: x?.timestamp || null, source: "instagram" as const };
}

// ─── List recent posts for a connected page (Comment Trigger picker) ─────
//
// Returns a normalized list of the page's own posts so flow authors can
// select which post a Comment Trigger should listen on, instead of pasting
// raw IDs. Group posts intentionally NOT supported - the Meta Groups API
// was deprecated April 2024; for those, the trigger UI exposes a manual
// post-URL paste field that the runtime later matches via the page webhook.
//
// Supports MESSENGER (Facebook page) and INSTAGRAM (IG Business account).
router.get("/:id/posts", authenticate, resolveTenant, requirePermission("channels:manage:read"), async (req: Request, res: Response) => {
  try {
    const channelId = String(req.params.id);
    const account = await prisma.channelAccount.findFirst({
      where: { id: channelId, tenantId: req.tenantId! },
      select: { channel: true, externalId: true, credentials: true, platformMeta: true },
    });
    if (!account) return res.status(404).json({ error: "Channel not found" });
    if (account.channel !== "MESSENGER" && account.channel !== "INSTAGRAM") {
      return res.status(400).json({ error: "Posts are only available for Facebook and Instagram channels" });
    }
    const creds = (typeof account.credentials === "string"
      ? decryptCredentials(account.credentials as string)
      : (account.credentials as any)) || {};
    const accessToken = creds.accessToken;
    if (!accessToken) return res.status(400).json({ error: "Channel is missing an access token" });

    const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 20));
    // The next page (Meta's own cursor, opaque to us) and a lookup of chosen posts by id, for a saved trigger's
    // picker to show its posts with fresh thumbnails (Meta's CDN links expire). 2026-12-01, A1.
    const cursor = typeof req.query.cursor === "string" && /^[\w=-]{1,512}$/.test(req.query.cursor) ? req.query.cursor : null;
    const ids = typeof req.query.ids === "string" ? req.query.ids.split(",").map((x) => x.trim()).filter((x) => /^[\w-]{1,64}$/.test(x)).slice(0, 20) : [];
    const isIg = account.channel === "INSTAGRAM";
    const host = isIg && creds.igLogin ? IG_API_URL : FB_API_URL;
    const fields = isIg ? "id,caption,media_url,thumbnail_url,permalink,timestamp,media_type,media_product_type" : "id,message,full_picture,permalink_url,created_time";
    const shape = (x: any) => postItem(account.channel as "MESSENGER" | "INSTAGRAM", x);
    if (ids.length) {
      const got = await Promise.all(ids.map((id) => axios.get(`${host}/${id}`, { params: { fields, access_token: accessToken }, timeout: 10_000 }).then((r) => r.data).catch(() => null)));
      return res.json({ data: got.filter(Boolean).map(shape), nextCursor: null });
    }
    // Instagram-Login accounts hold an IG-user token that only graph.instagram.com can parse; legacy Facebook-Login
    // accounts hold a Page token for graph.facebook.com. The `igLogin` credential flag selects the host, as the
    // inbound adapter and the health worker do ("Cannot parse access token" otherwise).
    const url = isIg ? (creds.igLogin ? `${IG_API_URL}/me/media` : `${FB_API_URL}/${creds.igBusinessId || account.externalId}/media`) : `${FB_API_URL}/${creds.pageId || account.externalId}/posts`;
    const resp = await axios.get(url, { params: { fields, limit, ...(cursor ? { after: cursor } : {}), access_token: accessToken }, timeout: 10_000 });
    const nextCursor = resp.data?.paging?.next ? (resp.data?.paging?.cursors?.after ?? null) : null;
    return res.json({ data: (resp.data?.data || []).map(shape), nextCursor });
  } catch (err: any) {
    const detail = err?.response?.data?.error?.message || err?.message;
    console.error(`[channels] GET /${String(req.params.id)}/posts failed:`, detail);
    // Meta answers a dead token and a missing permission with the same HTTP
    // shape, but the fix differs and only the user can apply it. Say which one
    // it is instead of bubbling an opaque 502 into the trigger picker.
    const text = String(detail || "");
    if (/parse access token|access token.*expired|session (has been )?invalidated|OAuthException/i.test(text)) {
      return res.status(409).json({ error: "This channel's connection has expired. Reconnect it in Settings > Channels, then load posts again.", detail });
    }
    if (/pages_read_engagement|pages_manage_metadata|permission/i.test(text)) {
      return res.status(403).json({ error: "This channel is missing the permission to read its posts. Reconnect it in Settings > Channels and approve all requested permissions.", detail });
    }
    return res.status(502).json({ error: "Failed to load posts", detail });
  }
});

// ─── WhatsApp Embedded Signup Connect ────────────────────────

/**
 * GOTCHA's own alerts number (platform_whatsapp_senders, or the env one) and
 * its WABA belong to no workspace: a tenant connect of either is refused
 * before anything changes at Meta (2026-11-15).
 */
const NUMBER_IS_PLATFORM = {
  error: "number_is_platform",
  message: "This number is GOTCHA's own alerts number and cannot be connected to a workspace.",
};
async function touchesPlatformNumber(wabaId: string | null | undefined, phoneNumberIds: string[]): Promise<boolean> {
  if (await isPlatformWaba(wabaId)) return true;
  for (const id of phoneNumberIds) if (await isPlatformPhoneNumberId(id)) return true;
  return false;
}

const whatsappConnectSchema = z.object({
  code: z.string().min(1),
  wabaId: z.string().optional(),       // From Embedded Signup session info
  phoneNumberId: z.string().optional(), // From Embedded Signup session info
});

router.post("/connect/whatsapp", authenticate, resolveTenant, requirePermission("channels:manage:update"), requireChannelCapacity, validate(whatsappConnectSchema), async (req: Request, res: Response) => {
  try {
    const { code, wabaId: sessionWabaId, phoneNumberId: sessionPhoneNumberId } = req.body;
    console.log("[WA-CONNECT] Starting. Session WABA:", sessionWabaId, "Session Phone:", sessionPhoneNumberId);

    // Step 1: Exchange code for business token (four attempts; see
    // exchangeSignupCode). The SDK-version URL tracks the dialog that minted
    // the code, from the one constant the SDK version is asserted against.
    const signup = {
      http: axios,
      graphUrl: FB_API_URL,
      sdkGraphUrl: `https://graph.facebook.com/${EMBEDDED_SIGNUP_DIALOG_VERSION}`,
      appId: META_APP_ID,
      appSecret: META_APP_SECRET,
      tag: "[WA-CONNECT]",
    };
    const accessToken = await exchangeSignupCode(signup, code);

    if (!accessToken) {
      res.status(400).json({ error: "Failed to exchange code for business token. Check Facebook App redirect_uri settings." });
      return;
    }

    // Determine WABA ID: prefer session info from Embedded Signup, fall back to debug_token
    let wabaId = sessionWabaId;
    let phoneNumberIds: string[] = sessionPhoneNumberId ? [sessionPhoneNumberId] : [];

    if (!wabaId) {
      // Fallback: debug_token to discover WABA IDs from granular_scopes
      console.log("[WA-CONNECT] No session WABA ID, trying debug_token...");
      const wabaIds = await signupTokenWabaIds(signup, accessToken);
      if (wabaIds.length > 0) wabaId = wabaIds[0];
    }

    if (!wabaId) {
      res.status(400).json({ error: "No WhatsApp Business Account found. Please complete the Embedded Signup flow." });
      return;
    }

    if (await touchesPlatformNumber(wabaId, phoneNumberIds)) {
      res.status(409).json(NUMBER_IS_PLATFORM);
      return;
    }

    // Step 2: Subscribe app to webhooks on customer's WABA. This is what
    // makes inbound messages actually arrive - if it fails, the channel is
    // NOT usable and must not be presented as CONNECTED.
    console.log("[WA-CONNECT] Subscribing app to WABA webhooks:", wabaId);
    const { subscribed: webhookSubscribed, error: webhookError } = await subscribeSignupWaba(signup, wabaId, accessToken);

    // If we don't have phone number IDs from session info, fetch them from the WABA
    if (phoneNumberIds.length === 0) {
      console.log("[WA-CONNECT] Fetching phone numbers for WABA:", wabaId);
      phoneNumberIds = await listSignupPhoneIds(signup, wabaId, accessToken);
    }

    if (phoneNumberIds.length === 0) {
      res.status(400).json({ error: "No phone numbers found in the WhatsApp Business Account." });
      return;
    }
    if (await touchesPlatformNumber(null, phoneNumberIds)) {
      res.status(409).json(NUMBER_IS_PLATFORM);
      return;
    }

    const connectedAccounts: any[] = [];
    const redis = getRedis();

    for (const phoneNumberId of phoneNumberIds) {
      // Get phone number details
      const phoneDetails: any = await getSignupPhoneDetails(signup, phoneNumberId, accessToken);

      const displayPhone = phoneDetails.display_phone_number || phoneDetails.verified_name || phoneNumberId;

      // Step 3: Register customer's phone number. A failure (often "already
      // registered") is a note, not an error.
      await registerSignupPhone(signup, phoneNumberId, accessToken, "000000");

      // Check if already connected. findUnique on the (channel, externalId)
      // compound unique index - TenantGuard exempts single-row lookups by
      // unique key, so this works whether the row belongs to us or another
      // tenant; we still gate on existing.tenantId before mutating.
      let existing = await prisma.channelAccount.findUnique({
        where: { channel_externalId: { channel: "WHATSAPP", externalId: phoneNumberId } },
      });

      if (existing && heldElsewhere(existing, req.tenantId!)) {
        // Another tenant's row gives the number up, in any state (lib/channel-claim).
        const fromTenant = existing.tenantId;
        if (!(await takeOverFromOtherTenant(existing, req.tenantId!, req.user?.userId ?? null))) {
          console.warn(`[WA-CONNECT] Phone ${phoneNumberId} already connected to another tenant`);
          continue;
        }
        await redis.del(`channel_account:WHATSAPP:${phoneNumberId}`);
        // The old tenant's primary moves on to its next number, as on a disconnect.
        await releasePrimaryIfRemoved(fromTenant, existing.id, prisma).catch(() => {});
        existing = null;
      }

      const credentials = encryptCredentials({ accessToken, wabaId, phoneNumber: displayPhone });
      const tokenExpiresAt = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000); // Business tokens don't expire
      const honestStatus = webhookSubscribed ? ("CONNECTED" as const) : ("PENDING" as const);
      // Coded (2026-10-10) so /:id/status cannot erase it and v2 can name it.
      const honestError = webhookSubscribed ? null : withErrorCode("SUBSCRIBE_FAILED", `Webhook subscription failed - messages cannot arrive yet: ${webhookError}`);

      if (existing) {
        const updated = await prisma.channelAccount.update({
          where: { id: existing.id },
          data: {
            credentials,
            connectionStatus: honestStatus,
            connectedAt: new Date(),
            connectedBy: req.user?.userId,
            tokenExpiresAt,
            isActive: true,
            lastError: honestError,
            displayName: phoneDetails.verified_name || displayPhone,
            platformMeta: withMetaUser(whatsappMeta((existing as any).platformMeta, wabaId, phoneDetails), await metaUserIdOf(accessToken)),
          },
        });
        connectedAccounts.push(updated);
      } else {
        const account = await prisma.channelAccount.create({
          data: {
            tenantId: req.tenantId!,
            channel: "WHATSAPP",
            externalId: phoneNumberId,
            displayName: phoneDetails.verified_name || displayPhone,
            credentials,
            connectionStatus: honestStatus,
            lastError: honestError,
            connectedAt: new Date(),
            connectedBy: req.user?.userId,
            tokenExpiresAt,
            isActive: true,
            platformMeta: withMetaUser(whatsappMeta(null, wabaId, phoneDetails), await metaUserIdOf(accessToken)),
          },
        });
        connectedAccounts.push(account);
      }

      await redis.del(`channel_account:WHATSAPP:${phoneNumberId}`);
    }

    if (connectedAccounts.length === 0) {
      res.status(400).json({ error: "Could not connect any phone numbers." });
      return;
    }

    console.log(`[WA-CONNECT] Persisted ${connectedAccounts.length} account(s), webhookSubscribed=${webhookSubscribed}`);
    res.status(201).json({ data: connectedAccounts.map(publicChannelAccount), webhookSubscribed });
  } catch (err: any) {
    console.error("[WA-CONNECT] Error:", err.response?.data || err.message);
    const metaError = err.response?.data?.error;
    if (metaError) {
      res.status(400).json({ error: metaError.message || "Meta API error", code: metaError.code });
    } else {
      res.status(500).json({ error: "Failed to connect WhatsApp" });
    }
  }
});

// ─── WhatsApp Session Completion (from popup session info) ────

const whatsappSessionSchema = z.object({
  wabaId: z.string().min(1),
  phoneNumberId: z.string().optional(),
});

router.post("/connect/whatsapp-session", authenticate, resolveTenant, requirePermission("channels:manage:update"), requireChannelCapacity, validate(whatsappSessionSchema), async (req: Request, res: Response) => {
  try {
    const { wabaId, phoneNumberId } = req.body;
    const redis = getRedis();

    // Retrieve pending token from Redis
    const accessToken = await redis.get(`wa_pending_token:${req.tenantId!}`);
    if (!accessToken) {
      res.status(400).json({ error: "No pending WhatsApp token. Please reconnect." });
      return;
    }
    await redis.del(`wa_pending_token:${req.tenantId!}`);

    console.log("[WA-SESSION] Completing setup with WABA:", wabaId, "Phone:", phoneNumberId);
    if (await touchesPlatformNumber(wabaId, phoneNumberId ? [phoneNumberId] : [])) {
      res.status(409).json(NUMBER_IS_PLATFORM);
      return;
    }

    // Subscribe app to WABA webhooks
    try {
      await axios.post(`${FB_API_URL}/${wabaId}/subscribed_apps`, {}, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
    } catch (subErr: any) {
      console.warn("[WA-SESSION] Webhook subscription warning:", subErr.response?.data?.error?.message);
    }

    // Get phone numbers
    let phoneNumberIds: string[] = phoneNumberId ? [phoneNumberId] : [];
    if (phoneNumberIds.length === 0) {
      const phonesResponse = await axios.get(`${FB_API_URL}/${wabaId}/phone_numbers`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      phoneNumberIds = (phonesResponse.data?.data || []).map((p: any) => p.id);
    }
    if (await touchesPlatformNumber(null, phoneNumberIds)) {
      res.status(409).json(NUMBER_IS_PLATFORM);
      return;
    }

    const connectedAccounts: any[] = [];
    const tokenExpiresAt = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);

    for (const pnId of phoneNumberIds) {
      let phoneDetails: any = { id: pnId };
      try {
        const resp = await axios.get(`${FB_API_URL}/${pnId}`, {
          params: { fields: "id,display_phone_number,verified_name,quality_rating" },
          headers: { Authorization: `Bearer ${accessToken}` },
        });
        phoneDetails = resp.data;
      } catch {}

      const displayPhone = phoneDetails.display_phone_number || phoneDetails.verified_name || pnId;

      try {
        await axios.post(`${FB_API_URL}/${pnId}/register`,
          { messaging_product: "whatsapp", pin: "000000" },
          { headers: { Authorization: `Bearer ${accessToken}` } }
        );
      } catch {}

      // Unique-key lookup (see /connect/whatsapp).
      const existing = await prisma.channelAccount.findUnique({
        where: { channel_externalId: { channel: "WHATSAPP", externalId: pnId } },
      });
      if (existing && existing.tenantId !== req.tenantId!) continue;

      const credentials = encryptCredentials({ accessToken, wabaId, phoneNumber: displayPhone });

      if (existing) {
        const updated = await prisma.channelAccount.update({
          where: { id: existing.id },
          data: { credentials, connectionStatus: "CONNECTED", connectedAt: new Date(), connectedBy: req.user?.userId, tokenExpiresAt, isActive: true, lastError: null, displayName: phoneDetails.verified_name || displayPhone, platformMeta: withMetaUser(whatsappMeta((existing as any).platformMeta, wabaId, phoneDetails), await metaUserIdOf(accessToken)) },
        });
        connectedAccounts.push(updated);
      } else {
        const account = await prisma.channelAccount.create({
          data: { tenantId: req.tenantId!, channel: "WHATSAPP", externalId: pnId, displayName: phoneDetails.verified_name || displayPhone, credentials, connectionStatus: "CONNECTED", connectedAt: new Date(), connectedBy: req.user?.userId, tokenExpiresAt, isActive: true, platformMeta: withMetaUser(whatsappMeta(null, wabaId, phoneDetails), await metaUserIdOf(accessToken)) },
        });
        connectedAccounts.push(account);
      }

      await redis.del(`channel_account:WHATSAPP:${pnId}`);
    }

    console.log(`[WA-SESSION] Connected ${connectedAccounts.length} account(s)`);
    res.status(201).json({ data: connectedAccounts.map(publicChannelAccount) });
  } catch (err: any) {
    console.error("[WA-SESSION] Error:", err.response?.data || err.message);
    res.status(500).json({ error: "Failed to complete WhatsApp setup" });
  }
});

/**
 * The two WhatsApp onboarding choices a screen can offer: connect a number
 * that already lives in the WhatsApp Business app (Coexistence), or a new
 * number.
 *
 * What a choice can and cannot do is Meta's rule, encoded in
 * buildEmbeddedSignupLaunch: on Embedded Signup v4 (the default) `extras` must
 * be EMPTY - the unified dialog presents both choices itself, and adding
 * `featureType` there "does nothing or silently downgrades the experience".
 * So on v4 the choice steers our copy and the inspect `path`, not Meta's
 * dialog. On v2/v3 the Coexistence flow IS selected by
 * extras.featureType = "whatsapp_business_app_onboarding", and that is what a
 * coexistence launch carries there. A dedicated Coexistence configuration, if
 * one exists, comes from WHATSAPP_ES_COEXISTENCE_CONFIG_ID.
 */
const WHATSAPP_MODES = ["coexistence", "new_number"] as const;
type WhatsappMode = (typeof WHATSAPP_MODES)[number];
const COEXISTENCE_FEATURE_TYPE = "whatsapp_business_app_onboarding";

function parseWhatsappMode(raw: unknown): WhatsappMode | undefined {
  return typeof raw === "string" && (WHATSAPP_MODES as readonly string[]).includes(raw) ? (raw as WhatsappMode) : undefined;
}

export function embeddedSignupFor(mode: WhatsappMode | undefined, env: NodeJS.ProcessEnv = process.env) {
  const base = buildEmbeddedSignupLaunch(env);
  if (!mode) return base; // the configured default, unchanged
  const extras: Record<string, unknown> = { ...base.extras };
  let configId = base.configId;
  if (mode === "coexistence") {
    const coexConfig = (env.WHATSAPP_ES_COEXISTENCE_CONFIG_ID || "").trim();
    if (coexConfig) configId = coexConfig;
    if (base.esVersion !== "v4") extras.featureType = COEXISTENCE_FEATURE_TYPE;
  } else {
    delete extras.featureType;
  }
  return {
    ...base,
    configId,
    extras,
    configured: Boolean(base.appId && configId),
    mode,
    // Where the choice is actually made, so a screen does not promise what the
    // dialog will not do: "meta_dialog" on v4, "feature_type" before it.
    choiceMadeIn: base.esVersion === "v4" ? ("meta_dialog" as const) : ("feature_type" as const),
    // The `path` POST /whatsapp-numbers/inspect expects for this choice.
    inspectPath: mode === "coexistence" ? ("business-app" as const) : ("new" as const),
  };
}

// ─── OAuth Init ──────────────────────────────────────────────

const CHANNEL_PLATFORMS = ["messenger", "instagram", "whatsapp", "gmail", "outlook", "slack"] as const;

/**
 * Allow-listed `flow` values, signed into the state - never a return URL from
 * the browser. Each names a fixed landing page in the redesigned app (/v2):
 * `redesign_studio` the channels settings, `onboarding_channels` onboarding's
 * channels step. No flow keeps the legacy landing.
 */
const CHANNEL_FLOW_PATHS: Record<string, string> = {
  redesign_studio: "/settings/channels",
  onboarding_channels: "/onboarding/channels",
};
function parseChannelFlow(raw: unknown): string | undefined {
  return typeof raw === "string" && Object.hasOwn(CHANNEL_FLOW_PATHS, raw) ? raw : undefined;
}
/** Whether a flow lands in the redesigned app (and so speaks its query). */
function isRedesignFlow(flow: unknown): flow is string {
  return typeof flow === "string" && Object.hasOwn(CHANNEL_FLOW_PATHS, flow);
}

type ChannelInitOutcome =
  | { kind: "url"; url: string }
  | { kind: "not_configured"; platform: string }
  | { kind: "bad_platform" };

/**
 * Everything both init entry points share: platform check, per-platform
 * config check, the signed single-use state, and the provider URL. The two
 * routes differ ONLY in how the caller is authenticated and how the answer is
 * delivered (a redirect, or JSON for a BFF client).
 */
function buildChannelOAuth(opts: {
  tenantId: string;
  userId: string;
  platform: unknown;
  wabaId?: string;
  phoneNumberId?: string;
  flow?: string;
  waMode?: unknown;
}): ChannelInitOutcome {
  const platform = String(opts.platform ?? "");
  if (!(CHANNEL_PLATFORMS as readonly string[]).includes(platform)) return { kind: "bad_platform" };

  // Validate platform-specific config. The platform named is the one asked
  // for: WhatsApp used to be reported as "messenger".
  if (["messenger", "whatsapp"].includes(platform) && (!META_APP_ID || !OAUTH_REDIRECT_URI)) return { kind: "not_configured", platform };
  if (platform === "instagram" && (!INSTAGRAM_APP_ID || !INSTAGRAM_OAUTH_REDIRECT_URI)) return { kind: "not_configured", platform };
  if (platform === "gmail" && (!GOOGLE_CLIENT_ID || !GOOGLE_OAUTH_REDIRECT_URI)) return { kind: "not_configured", platform };
  if (platform === "outlook" && (!MICROSOFT_CLIENT_ID || !MICROSOFT_OAUTH_REDIRECT_URI)) return { kind: "not_configured", platform };
  if (platform === "slack" && (!SLACK_CLIENT_ID || !SLACK_OAUTH_REDIRECT_URI)) return { kind: "not_configured", platform };

  // Session info from the Embedded Signup popup (WhatsApp)
  const wabaId = opts.wabaId || "";
  const phoneNumberId = opts.phoneNumberId || "";

  // Single-use state (shared store). `provider` is the constant
  // "meta_channels" because this ONE callback serves every channel platform;
  // the specific `platform` (and the return `flow`) are their own claims, read
  // from the verified payload, never from the query string.
  const { state } = mintOAuthState({
    tenantId: opts.tenantId,
    provider: "meta_channels",
    userId: opts.userId,
    platform,
    wabaId,        // From Embedded Signup popup session info
    phoneNumberId, // From Embedded Signup popup session info
    flow: opts.flow,
  });

  let oauthUrl: string;

  if (platform === "whatsapp") {
    // Built from the SAME object the browser's FB.login uses, so the two
    // entry points cannot describe different Embedded Signup experiences.
    // The old hand-rolled URL sent `setup: { channel: "WHATSAPP" }`, which is
    // not a documented field, and no version at all.
    oauthUrl = embeddedSignupDialogUrl({
      launch: embeddedSignupFor(parseWhatsappMode(opts.waMode)),
      redirectUri: OAUTH_REDIRECT_URI,
      state,
      // The DIALOG version, which is not the Graph API version. This used to
      // pass metaGraphVersion() (v24.0 by default), so the redirect path and
      // the popup path opened two different dialogs - and the older one does
      // not offer the WhatsApp Business app choice at all.
      dialogVersion: EMBEDDED_SIGNUP_DIALOG_VERSION,
    });
  } else if (platform === "gmail") {
    // Google OAuth2 for Gmail API
    // ONE scope. gmail.modify is listed as an accepted authorization scope by
    // every Gmail endpoint this channel touches: users.getProfile,
    // users.watch, users.stop, users.history.list, users.messages.get and
    // users.messages.send. gmail.readonly and gmail.send were strict subsets
    // of it, and userinfo.email was only ever used to learn the mailbox
    // address, which getProfile returns itself. A scope we do not need is
    // still a scope Google has to review and a user has to grant.
    const googleScopes = "https://www.googleapis.com/auth/gmail.modify";
    oauthUrl = `https://accounts.google.com/o/oauth2/v2/auth?client_id=${GOOGLE_CLIENT_ID}&redirect_uri=${encodeURIComponent(GOOGLE_OAUTH_REDIRECT_URI)}&response_type=code&scope=${encodeURIComponent(googleScopes)}&access_type=offline&prompt=consent&state=${encodeURIComponent(state)}`;
  } else if (platform === "outlook") {
    // Microsoft OAuth2 for Outlook Mail (Microsoft Graph)
    const msScopes = [
      "https://graph.microsoft.com/Mail.ReadWrite",
      "https://graph.microsoft.com/Mail.Send",
      "https://graph.microsoft.com/User.Read",
      "offline_access",
    ].join(" ");
    oauthUrl = `https://login.microsoftonline.com/${MICROSOFT_TENANT_ID}/oauth2/v2.0/authorize?client_id=${MICROSOFT_CLIENT_ID}&redirect_uri=${encodeURIComponent(MICROSOFT_OAUTH_REDIRECT_URI)}&response_type=code&scope=${encodeURIComponent(msScopes)}&state=${encodeURIComponent(state)}`;
  } else if (platform === "slack") {
    // Slack OAuth2 with bot scopes for messaging
    const slackScopes = [
      "channels:history",
      "channels:read",
      "chat:write",
      "groups:history",
      "groups:read",
      "im:history",
      "im:read",
      "im:write",
      "mpim:history",
      "mpim:read",
      "users:read",
    ].join(",");
    oauthUrl = `https://slack.com/oauth/v2/authorize?client_id=${SLACK_CLIENT_ID}&redirect_uri=${encodeURIComponent(SLACK_OAUTH_REDIRECT_URI)}&scope=${encodeURIComponent(slackScopes)}&state=${encodeURIComponent(state)}`;
  } else if (platform === "instagram") {
    // Instagram API with Instagram Login - connects an Instagram professional
    // (Business/Creator) account DIRECTLY. The consent screen is Instagram-only;
    // there is no Facebook Page picker because no Page is involved. Scopes are
    // comma-separated, business-prefixed.
    const igScopes = [
      "instagram_business_basic",
      "instagram_business_manage_messages",
      "instagram_business_manage_comments",
    ].join(",");
    oauthUrl = `https://www.instagram.com/oauth/authorize?client_id=${INSTAGRAM_APP_ID}&redirect_uri=${encodeURIComponent(INSTAGRAM_OAUTH_REDIRECT_URI)}&response_type=code&scope=${encodeURIComponent(igScopes)}&state=${encodeURIComponent(state)}`;
  } else {
    // Messenger (Facebook Login for Pages)
    const scopes: Record<string, string> = {
      messenger: "pages_show_list,pages_messaging,pages_manage_metadata,pages_read_engagement",
    };
    oauthUrl = `https://www.facebook.com/v25.0/dialog/oauth?client_id=${META_APP_ID}&redirect_uri=${encodeURIComponent(OAUTH_REDIRECT_URI)}&state=${encodeURIComponent(state)}&scope=${scopes[platform]}`;
  }

  return { kind: "url", url: oauthUrl };
}

/** Where a channel connect lands in the redesigned app. Fixed path, closed codes. */
// The app has been at the root since 2026-10-21 (it was under /v2; the
// gateway 301s any old /v2 link).
const REDESIGN_BASE_PATH = "";
const CHANNEL_ERROR_CODES = new Set([
  "denied",
  "token_exchange_failed",
  "state_already_used",
  "invalid_state",
  "not_configured",
  "already_connected",
  // The account is held by ANOTHER workspace's live channel (2026-12-14);
  // `already_connected` reads "...to this workspace", which it is not.
  "already_connected_elsewhere",
  "gmail_no_email",
  "outlook_no_email",
  "no_pages",
  "no_instagram_account",
  "no_whatsapp_numbers",
  "slack_no_team",
  "callback_error",
  "limit_reached",
  "picker_failed",
]);
/** The callback's existing codes, folded onto the closed list. */
const CHANNEL_ERROR_ALIASES: Record<string, string> = {
  gmail_already_connected: "already_connected",
  outlook_already_connected: "already_connected",
  slack_already_connected: "already_connected",
  slack_token_failed: "token_exchange_failed",
  connection_failed: "callback_error",
  missing_params: "callback_error",
};

/** The reasons a connect can land as connected-but-pending (closed list). */
const PENDING_REASONS = new Set(["SUBSCRIBE_FAILED"]);

export function redesignChannelsUrl(origin: string, platform: string | undefined, legacyQuery: string, flow = "redesign_studio"): string {
  const legacy = new URLSearchParams(legacyQuery);
  const out = new URLSearchParams();
  const err = legacy.get("error");
  if (err) {
    const code = CHANNEL_ERROR_ALIASES[err] ?? err;
    if (platform) out.set("platform", platform);
    out.set("error", CHANNEL_ERROR_CODES.has(code) ? code : "callback_error");
  } else if (legacy.get("pick") === "1" && legacy.get("session")) {
    // More than one Page was granted: the customer chooses (2026-10-09).
    out.set("pick", "1");
    if (platform) out.set("platform", platform);
    out.set("session", String(legacy.get("session")));
  } else {
    out.set("connected", legacy.get("connected") || platform || "");
    if (legacy.get("count") != null) out.set("count", String(legacy.get("count")));
    if (legacy.get("pending") === "true") {
      out.set("pending", "1");
      // Connected but cannot receive yet, with a reason (2026-10-10): say
      // which channel and why. WhatsApp's reasonless pending is unchanged.
      const reason = legacy.get("reason");
      if (reason && PENDING_REASONS.has(reason)) {
        if (platform) out.set("platform", platform);
        out.set("reason", reason);
      }
    }
  }
  const path = CHANNEL_FLOW_PATHS[isRedesignFlow(flow) ? flow : "redesign_studio"];
  return `${origin}${REDESIGN_BASE_PATH}${path}?${out.toString()}`;
}

/**
 * The flow carried by a state whose SIGNATURE is ours, even when it can no
 * longer be consumed (replayed or expired). Choosing a landing page needs only
 * proof that we issued it; nothing is granted on this read.
 */
function signedFlowOf(state: unknown): { flow?: string; platform?: string } {
  if (typeof state !== "string" || !state) return {};
  try {
    const c: any = jwt.verify(state, getOAuthStateSecret(), { ignoreExpiration: true });
    return c?.provider === "meta_channels" ? { flow: c.flow, platform: c.platform } : {};
  } catch {
    return {};
  }
}

// ─── Messenger Pages: one connect path for the callback and the picker ───

/**
 * The app-scoped id of the Facebook login that granted this token (GET /me), for Meta's data-deletion and deauthorize
 * callbacks, which name the person by it (2026-12-09, item 1 follow-up; stored as platformMeta.metaUserId). Null when
 * Meta does not answer: the connect never fails for it. One call per token (a short in-process memo: the WhatsApp
 * callback stores several numbers from one grant).
 */
const metaUserMemo = new Map<string, { at: number; id: Promise<string | null> }>();
export function metaUserIdOf(accessToken: string | undefined | null, get: (url: string, cfg: any) => Promise<any> = axios.get): Promise<string | null> {
  if (!accessToken) return Promise.resolve(null);
  const key = crypto.createHash("sha256").update(accessToken).digest("hex");
  const hit = metaUserMemo.get(key);
  if (hit && Date.now() - hit.at < 120_000) return hit.id;
  const id = get(`${FB_API_URL}/me`, { params: { fields: "id", access_token: accessToken }, timeout: 5000 })
    .then((r: any) => { const v = String(r?.data?.id ?? ""); return /^\d{1,32}$/.test(v) ? v : null; })
    .catch((e: any) => { console.warn("[channels] /me for the login id failed:", e?.response?.data?.error?.message ?? e?.message); return null; });
  metaUserMemo.set(key, { at: Date.now(), id });
  for (const [k, v] of metaUserMemo) if (Date.now() - v.at > 120_000) metaUserMemo.delete(k);
  return id;
}
/** platformMeta with the login's id merged in (unchanged without one). */
export function withMetaUser(meta: unknown, metaUserId: string | null): any {
  const base = meta && typeof meta === "object" && !Array.isArray(meta) ? (meta as Record<string, unknown>) : {};
  return metaUserId ? { ...base, metaUserId } : (meta ?? undefined);
}

/**
 * Where a Page stands for this tenant. "here" is a live row of ours; "new"
 * needs a seat: no row, a DISCONNECTED row of ours (not counted by
 * countChannels, 2026-10-09), or another tenant's row, which this connect
 * takes over (lib/channel-claim, 2026-12-14: the person passed Meta's login,
 * so the Page is theirs). "taken" is no longer produced; kept for the type.
 */
type PageStanding = "taken" | "here" | "new";

async function messengerStandings(
  tenantId: string,
  pageIds: string[],
): Promise<Map<string, { standing: PageStanding; existing: any }>> {
  const out = new Map<string, { standing: PageStanding; existing: any }>();
  for (const pageId of pageIds) {
    // findUnique on the unique index is exempt from TenantGuard (see prisma.ts),
    // which is what lets us see a Page another tenant owns.
    const existing = await prisma.channelAccount.findUnique({
      where: { channel_externalId: { channel: "MESSENGER", externalId: pageId } },
    });
    const standing: PageStanding = !existing
      ? "new"
      : existing.tenantId !== tenantId
        ? "new"
        : existing.connectionStatus === "DISCONNECTED"
          ? "new"
          : "here";
    out.set(pageId, { standing, existing });
  }
  return out;
}

export interface MessengerPageResult {
  id: string;
  name: string;
  status: "connected" | "reconnected" | "taken";
  subscribed: boolean;
}

/**
 * Connect ONE Page. The callback's loop and POST /messenger/select both run
 * this, so the two cannot drift (2026-10-09).
 *
 * A Page another tenant owns is refused before anything is called or written.
 * A failed subscribe keeps the page (its token is good) as PENDING with a code,
 * as the WhatsApp connect does: CONNECTED would be a lie, and the 6-hourly Meta
 * token sweep clears lastError on any CONNECTED row with a valid token, so the
 * reason would vanish while nothing arrives.
 */
async function connectMessengerPage(
  ctx: { tenantId: string; userId: string; tokenExpiresAt: Date; metaUserId?: string | null },
  page: PageCandidate,
  existing: any,
): Promise<MessengerPageResult> {
  const { tenantId, userId, tokenExpiresAt } = ctx;
  const pageId = page.id;
  const pageName = page.name || pageId;

  if (existing && existing.tenantId !== tenantId) {
    // Another tenant's row gives the Page up (lib/channel-claim).
    if (!(await takeOverFromOtherTenant(existing, tenantId, userId))) {
      console.warn(`Messenger page ${pageId} already connected to another tenant`);
      return { id: pageId, name: pageName, status: "taken", subscribed: false };
    }
    await getRedis().del(`channel_account:MESSENGER:${pageId}`);
    existing = null;
  }

  // `feed` delivers comment + post events (the Comment Trigger);
  // `message_reactions` delivers reactions to inbound messages.
  let subscribeError: string | null = null;
  try {
    const pageSubResp = await axios.post(`${FB_API_URL}/${pageId}/subscribed_apps`, null, {
      params: {
        subscribed_fields: "messages,messaging_postbacks,messaging_optins,message_deliveries,message_reads,message_reactions,feed",
        access_token: page.accessToken,
      },
    });
    console.log(`[MESSENGER-CALLBACK] Page ${pageId} subscribed_apps result:`, pageSubResp.data);
  } catch (subErr: any) {
    console.error(`[MESSENGER-CALLBACK] Page subscription FAILED for ${pageId}:`, subErr.response?.data || subErr.message);
    subscribeError = withErrorCode(
      "SUBSCRIBE_FAILED",
      `Messenger page subscription failed, so messages cannot arrive: ${providerReason(subErr)}`,
    );
  }
  const pageStatus = subscribeError ? ("PENDING" as const) : ("CONNECTED" as const);

  const credentials = encryptCredentials({ accessToken: page.accessToken, userId, pageId, pageName });

  if (existing) {
    await prisma.channelAccount.update({
      where: { id: existing.id },
      data: {
        credentials,
        connectionStatus: pageStatus,
        connectedAt: new Date(),
        connectedBy: userId,
        tokenExpiresAt,
        isActive: true,
        lastError: subscribeError,
        displayName: pageName,
        ...(ctx.metaUserId ? { platformMeta: withMetaUser(existing.platformMeta, ctx.metaUserId) } : {}),
      },
    });
  } else {
    await prisma.channelAccount.create({
      data: {
        tenantId,
        channel: "MESSENGER",
        externalId: pageId,
        displayName: pageName,
        credentials,
        connectionStatus: pageStatus,
        lastError: subscribeError,
        connectedAt: new Date(),
        connectedBy: userId,
        tokenExpiresAt,
        isActive: true,
        ...(ctx.metaUserId ? { platformMeta: { metaUserId: ctx.metaUserId } } : {}),
      },
    });
  }

  await getRedis().del(`channel_account:MESSENGER:${pageId}`);
  return { id: pageId, name: pageName, status: existing ? "reconnected" : "connected", subscribed: !subscribeError };
}

/**
 * Connect a set of Pages, after checking the plan has room for the NEW ones.
 * A reconnect never needs a seat, so a tenant already over its limit (after a
 * downgrade) can still refresh the Pages it has. Throws EntitlementDeniedError
 * before anything is written.
 */
async function connectMessengerPages(
  ctx: { tenantId: string; userId: string; tokenExpiresAt: Date; metaUserId?: string | null },
  pages: PageCandidate[],
): Promise<MessengerPageResult[]> {
  const standings = await messengerStandings(ctx.tenantId, pages.map((p) => p.id));
  const adding = pages.filter((p) => standings.get(p.id)?.standing === "new").length;
  if (adding > 0) {
    await assertWithinLimit(ctx.tenantId, "limit:channels", await countChannels(ctx.tenantId), adding);
  }
  const results: MessengerPageResult[] = [];
  for (const page of pages) {
    results.push(await connectMessengerPage(ctx, page, standings.get(page.id)?.existing ?? null));
  }
  return results;
}

router.get("/oauth/init", async (req: Request, res: Response) => {
  // Special handling: accept token from query param since this is a redirect from frontend
  // The authenticate middleware reads from Bearer header, so we manually verify here
  const tokenParam = req.query.token as string;
  if (!tokenParam) {
    res.status(401).json({ error: "Missing token" });
    return;
  }

  // This is a redirect from the frontend, so the token arrives as a query
  // param instead of a Bearer header. Verify it the SAME way the rest of the
  // app does - resolvePrincipal checks the Authentik RS256 signature via JWKS
  // and resolves the local account - NOT jwt.verify() with the OAuth-state
  // HMAC secret, which cannot validate an RS256 token and 401'd every real
  // user after the Authentik migration.
  let principal;
  try {
    principal = await resolvePrincipal(tokenParam);
  } catch {
    res.status(401).json({ error: "Invalid token" });
    return;
  }

  // Inject tenant/user context like the authenticate middleware would.
  req.tenantId = principal.tenantId;
  (req as any).userId = principal.userId;
  (req as any).user = principal;

  // The same connect gate as /oauth/init-url; it answers the 403 itself.
  let allowed = false;
  await requireChannelConnect(req, res, () => { allowed = true; });
  if (!allowed) return;

  try {
    const flow = parseChannelFlow(req.query.flow);
    const outcome = buildChannelOAuth({
      tenantId: req.tenantId!,
      userId: principal.userId,
      platform: req.query.platform,
      wabaId: req.query.wabaId as string,
      phoneNumberId: req.query.phoneNumberId as string,
      waMode: req.query.mode,
      flow,
    });
    if (outcome.kind === "bad_platform") {
      res.status(400).json({ error: "Invalid platform. Must be 'messenger', 'instagram', 'whatsapp', 'gmail', 'outlook', or 'slack'" });
      return;
    }
    if (outcome.kind === "not_configured") {
      res.redirect(
        isRedesignFlow(flow)
          ? redesignChannelsUrl(FRONTEND_URL, outcome.platform, "error=not_configured", flow)
          : `${FRONTEND_URL}/settings/channels?error=not_configured&platform=${outcome.platform}`,
      );
      return;
    }
    res.redirect(outcome.url);
  } catch (err) {
    console.error("OAuth init error:", err);
    res.status(500).json({ error: "Failed to initialize OAuth" });
  }
});

/**
 * GET /oauth/init-url - the same init for a BFF client.
 *
 * The redirect variant above takes the user's token in the QUERY STRING,
 * which a BFF browser does not have and which lands in logs and history. Here
 * the caller authenticates the normal way (Authorization header or session
 * cookie, through the one auth gate) and gets the provider URL back as JSON;
 * the browser then navigates to it. Same platforms, same flows, same state.
 */
router.get("/oauth/init-url", authenticate, resolveTenant, requireChannelConnect, async (req: Request, res: Response) => {
  const user = (req as any).user;
  try {
    const outcome = buildChannelOAuth({
      tenantId: req.tenantId!,
      userId: user.userId,
      platform: req.query.platform,
      wabaId: req.query.wabaId as string,
      phoneNumberId: req.query.phoneNumberId as string,
      waMode: req.query.mode,
      flow: parseChannelFlow(req.query.flow),
    });
    if (outcome.kind === "bad_platform") {
      res.status(400).json({ error: "invalid_platform", platforms: CHANNEL_PLATFORMS });
      return;
    }
    if (outcome.kind === "not_configured") {
      // `code` is the machine code every reader keys on (2026-10-09).
      res.status(409).json({ error: "not_configured", code: "NOT_CONFIGURED", platform: outcome.platform });
      return;
    }
    res.json({ url: outcome.url });
  } catch (err) {
    console.error("OAuth init-url error:", err);
    res.status(500).json({ error: "Failed to initialize OAuth" });
  }
});

// ─── OAuth Callback ──────────────────────────────────────────

router.get("/oauth/callback", async (req: Request, res: Response) => {
  // Note: This endpoint does NOT use authenticate middleware since it's a redirect from Meta
  const frontendUrl = resolveAppPublicUrl(process.env);
  // Known once the state verifies. Until then every answer is the legacy one.
  let flow: string | undefined;
  let platformForReturn: string | undefined;
  const back = (legacyQuery: string) =>
    isRedesignFlow(flow)
      ? redesignChannelsUrl(frontendUrl, platformForReturn, legacyQuery, flow)
      : `${frontendUrl}/settings/channels?${legacyQuery}`;

  try {
    const { code, state, error: oauthError } = req.query;

    if (oauthError) {
      // The user pressed Cancel at the provider. The state is still ours to
      // spend: for the redesign flow it decides the landing (error=denied);
      // every other flow gets exactly the answer it always had.
      if (typeof state === "string" && state) {
        const consumed = await consumeOAuthState<{ flow?: string; platform?: string }>(state, "meta_channels");
        if (consumed.ok && isRedesignFlow(consumed.claims.flow)) {
          res.redirect(redesignChannelsUrl(frontendUrl, consumed.claims.platform, "error=denied", consumed.claims.flow));
          return;
        }
      }
      res.redirect(`${frontendUrl}/settings/channels?error=${encodeURIComponent(oauthError as string)}`);
      return;
    }

    if (!code || !state) {
      res.redirect(`${frontendUrl}/settings/channels?error=missing_params`);
      return;
    }

    // Verify AND consume the state - single use, so a captured callback URL
    // cannot be replayed to re-link a channel.
    // NOTE: the state value itself is never logged. It is a bearer token for
    // this flow; echoing it into logs is exactly how a replay gets handed to
    // whoever can read them.
    const consumedState = await consumeOAuthState<{ tenantId: string; userId: string; platform: string; wabaId?: string; phoneNumberId?: string }>(
      state as string, "meta_channels",
    );
    if (!consumedState.ok) {
      console.error(`[OAUTH-CALLBACK] state rejected: ${consumedState.reason}`);
      // A replayed or expired state of ours still says which app to land in.
      const signed = signedFlowOf(state);
      flow = parseChannelFlow(signed.flow);
      platformForReturn = signed.platform;
      res.redirect(back(`error=${consumedState.reason === "replayed" ? "state_already_used" : "invalid_state"}`));
      return;
    }
    const statePayload: any = consumedState.claims;

    const { tenantId, userId, platform } = statePayload;
    flow = parseChannelFlow(statePayload.flow);
    platformForReturn = platform;

    let accessToken: string;
    let tokenExpiresAt: Date;
    // Instagram-Login: the IG professional account ID (user_id) returned by the
    // token exchange, carried into the storage branch below.
    let igLoginUserId = "";

    if (platform === "whatsapp") {
      // WhatsApp Embedded Signup: exchange code for business token
      // Try GET first (per official docs), then POST with grant_type as fallback
      console.log("[WA-CALLBACK] Exchanging code for WhatsApp business token...");
      let token: string | undefined;

      // Try GET (official docs method)
      try {
        const resp = await axios.get(`${FB_API_URL}/oauth/access_token`, {
          params: { client_id: META_APP_ID, client_secret: META_APP_SECRET, redirect_uri: OAUTH_REDIRECT_URI, code },
        });
        token = resp.data.access_token || (typeof resp.data === "string" ? resp.data : undefined);
      } catch (e: any) {
        console.warn("[WA-CALLBACK] GET exchange failed:", e.response?.data?.error?.message);
      }

      // Fallback: POST with grant_type
      if (!token) {
        try {
          const resp = await axios.post(`${FB_API_URL}/oauth/access_token`, {
            client_id: META_APP_ID, client_secret: META_APP_SECRET,
            grant_type: "authorization_code", redirect_uri: OAUTH_REDIRECT_URI, code,
          }, { headers: { "Content-Type": "application/json" } });
          token = resp.data.access_token;
        } catch (e: any) {
          console.warn("[WA-CALLBACK] POST exchange failed:", e.response?.data?.error?.message);
        }
      }

      if (!token) {
        res.redirect(back(`error=token_exchange_failed`));
        return;
      }
      accessToken = token;
      tokenExpiresAt = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000); // Business tokens don't expire
      console.log("[WA-CALLBACK] Business token obtained successfully");
    } else if (platform === "messenger") {
      // Messenger: standard Facebook OAuth token exchange
      const tokenResponse = await axios.get(`${FB_API_URL}/oauth/access_token`, {
        params: {
          client_id: META_APP_ID,
          client_secret: META_APP_SECRET,
          redirect_uri: OAUTH_REDIRECT_URI,
          code,
        },
      });
      const shortLivedToken = tokenResponse.data.access_token;

      // Exchange for long-lived token (60 days)
      let longLivedToken = shortLivedToken;
      let expiresIn = 5184000;
      try {
        const longLivedResponse = await axios.get(`${FB_API_URL}/oauth/access_token`, {
          params: {
            grant_type: "fb_exchange_token",
            client_id: META_APP_ID,
            client_secret: META_APP_SECRET,
            fb_exchange_token: shortLivedToken,
          },
        });
        longLivedToken = longLivedResponse.data.access_token || shortLivedToken;
        expiresIn = longLivedResponse.data.expires_in || 5184000;
      } catch (exchangeErr: any) {
        console.warn("Long-lived token exchange failed:", exchangeErr.response?.data?.error?.message);
      }
      accessToken = longLivedToken;
      tokenExpiresAt = new Date(Date.now() + expiresIn * 1000);
    } else if (platform === "instagram") {
      // Instagram Login token exchange (two steps, against Instagram's own hosts).
      // Step 1: short-lived token + the IG professional account id (user_id).
      const form = new URLSearchParams();
      form.append("client_id", INSTAGRAM_APP_ID);
      form.append("client_secret", INSTAGRAM_APP_SECRET);
      form.append("grant_type", "authorization_code");
      form.append("redirect_uri", INSTAGRAM_OAUTH_REDIRECT_URI);
      form.append("code", code as string);

      let shortLivedToken: string | undefined;
      try {
        const tokenResponse = await axios.post(
          "https://api.instagram.com/oauth/access_token",
          form,
          { headers: { "Content-Type": "application/x-www-form-urlencoded" } }
        );
        shortLivedToken = tokenResponse.data?.access_token;
        igLoginUserId = String(tokenResponse.data?.user_id || "");
        console.log("[INSTAGRAM-CALLBACK] token-exchange response:", JSON.stringify({
          user_id: tokenResponse.data?.user_id,
          permissions: tokenResponse.data?.permissions,
          token_len: (tokenResponse.data?.access_token || "").length,
          token_head: (tokenResponse.data?.access_token || "").slice(0, 6),
        }));
      } catch (igErr: any) {
        console.error("[INSTAGRAM-CALLBACK] Token exchange failed:", igErr.response?.data || igErr.message);
      }

      if (!shortLivedToken) {
        res.redirect(back(`error=token_exchange_failed`));
        return;
      }

      // Step 2: exchange the short-lived (1h) token for a long-lived (~60d) one.
      let longLivedToken = shortLivedToken;
      let expiresIn = 5184000;
      try {
        const longLivedResponse = await axios.get(`${IG_API_URL}/access_token`, {
          params: {
            grant_type: "ig_exchange_token",
            client_secret: INSTAGRAM_APP_SECRET,
            access_token: shortLivedToken,
          },
        });
        longLivedToken = longLivedResponse.data?.access_token || shortLivedToken;
        expiresIn = longLivedResponse.data?.expires_in || 5184000;
      } catch (exchangeErr: any) {
        console.warn("[INSTAGRAM-CALLBACK] Long-lived token exchange failed:", exchangeErr.response?.data?.error?.message);
      }
      accessToken = longLivedToken;
      tokenExpiresAt = new Date(Date.now() + expiresIn * 1000);
    } else {
      // Gmail, Outlook, Slack: token exchange handled in platform-specific section below
      accessToken = "";
      tokenExpiresAt = new Date();
    }

    const connectedAccounts: string[] = [];
    // Any account saved PENDING because its subscription failed: the landing
    // says so instead of a plain "connected" (2026-10-10).
    let subscribeGap = false;
    const redis = getRedis();

    if (platform === "whatsapp") {
      // ─── WHATSAPP ──────────────────────────────────────
      // Get session info from state JWT (passed from popup → redirect)
      let wabaId = statePayload.wabaId || "";
      let phoneNumberIds: string[] = statePayload.phoneNumberId ? [statePayload.phoneNumberId] : [];

      // If no session info, try debug_token discovery
      if (!wabaId) {
        console.log("[WA-CALLBACK] No session WABA ID, trying debug_token...");
        try {
          const debugResponse = await axios.get(`${FB_API_URL}/debug_token`, {
            params: { input_token: accessToken },
            headers: { Authorization: `Bearer ${META_APP_ID}|${META_APP_SECRET}` },
          });
          const debugData = debugResponse.data?.data;
          console.log("[WA-CALLBACK] debug_token:", JSON.stringify(debugData?.granular_scopes, null, 2));
          const granularScopes = debugData?.granular_scopes || [];
          const wabaScope = granularScopes.find((s: any) => s.scope === "whatsapp_business_management");
          const wabaIds = wabaScope?.target_ids || [];
          if (wabaIds.length > 0) wabaId = wabaIds[0];
        } catch (debugErr: any) {
          console.warn("[WA-CALLBACK] debug_token failed:", debugErr.response?.data?.error?.message);
        }
      }

      if (!wabaId) {
        // Store the token in Redis for later completion (when session info arrives from popup)
        console.log("[WA-CALLBACK] No WABA found. Storing token for session completion...");
        await redis.set(`wa_pending_token:${tenantId}`, accessToken, "EX", 300); // 5 min TTL
        res.redirect(back(`connected=whatsapp&pending=true`));
        return;
      }

      console.log("[WA-CALLBACK] Using WABA:", wabaId);

      // Subscribe app to WABA webhooks
      try {
        await axios.post(`${FB_API_URL}/${wabaId}/subscribed_apps`, {}, {
          headers: { Authorization: `Bearer ${accessToken}` },
        });
      } catch (subErr: any) {
        console.warn("[WA-CALLBACK] Webhook subscription warning:", subErr.response?.data?.error?.message);
      }

      // If we don't have phone number IDs, fetch from WABA
      if (phoneNumberIds.length === 0) {
        try {
          const phonesResponse = await axios.get(`${FB_API_URL}/${wabaId}/phone_numbers`, {
            headers: { Authorization: `Bearer ${accessToken}` },
          });
          phoneNumberIds = (phonesResponse.data?.data || []).map((p: any) => p.id);
        } catch (phonesErr: any) {
          console.warn("[WA-CALLBACK] Phone numbers fetch failed:", phonesErr.response?.data?.error?.message);
        }
      }

      for (const phoneNumberId of phoneNumberIds) {
        let phoneDetails: any = { id: phoneNumberId };
        try {
          const resp = await axios.get(`${FB_API_URL}/${phoneNumberId}`, {
            params: { fields: "id,display_phone_number,verified_name,quality_rating" },
            headers: { Authorization: `Bearer ${accessToken}` },
          });
          phoneDetails = resp.data;
        } catch {}

        const displayPhone = phoneDetails.display_phone_number || phoneDetails.verified_name || phoneNumberId;

        // Register phone number
        try {
          await axios.post(`${FB_API_URL}/${phoneNumberId}/register`,
            { messaging_product: "whatsapp", pin: "000000" },
            { headers: { Authorization: `Bearer ${accessToken}` } }
          );
        } catch (regErr: any) {
          console.warn(`[WA-CALLBACK] Phone reg note ${phoneNumberId}:`, regErr.response?.data?.error?.message);
        }

        // Unique-key lookup; refuse if already bound to a different tenant.
        const existing = await prisma.channelAccount.findUnique({
          where: { channel_externalId: { channel: "WHATSAPP", externalId: phoneNumberId } },
        });
        if (existing && existing.tenantId !== tenantId) continue;

        const credentials = encryptCredentials({ accessToken, wabaId, phoneNumber: displayPhone });

        if (existing) {
          await prisma.channelAccount.update({
            where: { id: existing.id },
            data: { credentials, connectionStatus: "CONNECTED", connectedAt: new Date(), connectedBy: userId, tokenExpiresAt, isActive: true, lastError: null, displayName: phoneDetails.verified_name || displayPhone, platformMeta: withMetaUser(whatsappMeta(existing.platformMeta, wabaId, phoneDetails), await metaUserIdOf(accessToken)) },
          });
        } else {
          await prisma.channelAccount.create({
            data: { tenantId, channel: "WHATSAPP", externalId: phoneNumberId, displayName: phoneDetails.verified_name || displayPhone, credentials, connectionStatus: "CONNECTED", connectedAt: new Date(), connectedBy: userId, tokenExpiresAt, isActive: true, platformMeta: withMetaUser(whatsappMeta(null, wabaId, phoneDetails), await metaUserIdOf(accessToken)) },
          });
        }

        await redis.del(`channel_account:WHATSAPP:${phoneNumberId}`);
        connectedAccounts.push(phoneDetails.verified_name || displayPhone);
      }

      if (connectedAccounts.length === 0) {
        res.redirect(back(`error=no_whatsapp_numbers`));
        return;
      }
    } else if (platform === "messenger") {
      // ─── MESSENGER ──────────────────────────────────────
      // Try /me/accounts first (standard Facebook Login)
      const pagesResponse = await axios.get(`${FB_API_URL}/me/accounts`, {
        params: { access_token: accessToken, fields: "id,name,access_token,category" },
      });
      let pages: any[] = pagesResponse.data?.data || [];
      console.log("[MESSENGER-CALLBACK] /me/accounts returned", pages.length, "pages");

      // If empty, token may be from Facebook Login for Business.
      // Fall back to debug_token to discover granted page IDs from granular_scopes.
      if (pages.length === 0) {
        console.log("[MESSENGER-CALLBACK] /me/accounts empty, trying debug_token to discover pages...");
        try {
          const debugResponse = await axios.get(`${FB_API_URL}/debug_token`, {
            params: { input_token: accessToken },
            headers: { Authorization: `Bearer ${META_APP_ID}|${META_APP_SECRET}` },
          });
          const granularScopes = debugResponse.data?.data?.granular_scopes || [];
          console.log("[MESSENGER-CALLBACK] debug_token granular_scopes:", JSON.stringify(granularScopes));

          // Collect page IDs from any page-related scope
          const pageIdSet = new Set<string>();
          for (const scope of granularScopes) {
            if (scope.target_ids && Array.isArray(scope.target_ids)) {
              for (const id of scope.target_ids) pageIdSet.add(id);
            }
          }
          const discoveredPageIds = Array.from(pageIdSet);
          console.log("[MESSENGER-CALLBACK] Discovered page IDs:", discoveredPageIds);

          // Fetch each page's details + page access token
          for (const pageId of discoveredPageIds) {
            try {
              const pageResp = await axios.get(`${FB_API_URL}/${pageId}`, {
                params: { fields: "id,name,access_token,category", access_token: accessToken },
              });
              if (pageResp.data?.id) {
                pages.push(pageResp.data);
              }
            } catch (pageErr: any) {
              console.warn(`[MESSENGER-CALLBACK] Failed to fetch page ${pageId}:`, pageErr.response?.data?.error?.message);
            }
          }
          console.log("[MESSENGER-CALLBACK] Resolved", pages.length, "pages from debug_token");
        } catch (debugErr: any) {
          console.warn("[MESSENGER-CALLBACK] debug_token failed:", debugErr.response?.data?.error?.message);
        }
      }

      // A Page without its own token cannot be connected or chosen.
      const usable: PageCandidate[] = [];
      for (const page of pages) {
        if (!page?.id || !page.access_token) {
          console.warn(`[MESSENGER-CALLBACK] No access_token for page ${page?.id}, skipping`);
          continue;
        }
        usable.push({ id: String(page.id), name: page.name || String(page.id), category: page.category ?? null, accessToken: page.access_token });
      }

      if (usable.length === 0) {
        console.error("[MESSENGER-CALLBACK] No connectable pages via /me/accounts or debug_token");
        res.redirect(back(`error=no_pages`));
        return;
      }

      // The redesigned app lets the customer choose when the grant holds more
      // than one Page; connecting every Page a person can manage was never
      // their choice (2026-10-09). v1 has no picker and keeps connecting all.
      if (isRedesignFlow(flow) && usable.length > 1) {
        let sessionId: string;
        try {
          sessionId = await startPageSession(tenantId, userId, { tokenExpiresAt: tokenExpiresAt.toISOString(), pages: usable, metaUserId: await metaUserIdOf(accessToken) });
        } catch (sessErr: any) {
          console.error("[MESSENGER-CALLBACK] could not keep the Page choices:", sessErr?.message);
          res.redirect(back(`error=picker_failed`));
          return;
        }
        res.redirect(back(`pick=1&session=${encodeURIComponent(sessionId)}`));
        return;
      }

      let results: MessengerPageResult[];
      try {
        results = await connectMessengerPages({ tenantId, userId, tokenExpiresAt, metaUserId: await metaUserIdOf(accessToken) }, usable);
      } catch (capErr) {
        if (capErr instanceof EntitlementDeniedError) {
          res.redirect(back(`error=limit_reached`));
          return;
        }
        throw capErr;
      }
      const saved = results.filter((r) => r.status !== "taken");
      // Nothing saved used to land on "connected" with count=0 (2026-10-09).
      if (saved.length === 0) {
        // Every Page was "taken": held by another workspace's live channel.
        res.redirect(back(`error=already_connected_elsewhere`));
        return;
      }
      for (const r of saved) connectedAccounts.push(r.name);
      if (saved.some((r) => r.subscribed === false)) subscribeGap = true;
    } else if (platform === "instagram") {
      // ─── INSTAGRAM (Instagram API with Instagram Login) ──
      // No Facebook Page involved: the IG professional account is connected
      // directly, the token is an IG-user token (graph.instagram.com host),
      // and webhooks are subscribed on the IG account itself.

      // Resolve the IG professional account id + username from the token.
      let igBusinessId = igLoginUserId;
      let igUsername = "";
      try {
        const profileResp = await axios.get(`${IG_API_URL}/me`, {
          params: { fields: "user_id,username", access_token: accessToken },
        });
        igBusinessId = String(profileResp.data?.user_id || igLoginUserId);
        igUsername = profileResp.data?.username || igBusinessId;
      } catch (profileErr: any) {
        console.warn("[INSTAGRAM-CALLBACK] Profile fetch failed:", profileErr.response?.data?.error?.message);
        igUsername = igBusinessId;
      }

      if (!igBusinessId) {
        console.error("[INSTAGRAM-CALLBACK] No IG account id resolved from token");
        res.redirect(back(`error=no_instagram_account`));
        return;
      }

      // Subscribe THIS Instagram account to the app's webhooks. With Instagram
      // Login the subscription is per-account (no Page), via /me/subscribed_apps.
      // The webhook callback URL + verify token are configured under the
      // Instagram product in the Meta App Dashboard, not via API.
      // A failure is PENDING with a code, for the reason Messenger's is.
      let subscribeError: string | null = null;
      try {
        const subResp = await axios.post(`${IG_API_URL}/me/subscribed_apps`, null, {
          params: {
            subscribed_fields: "messages,messaging_postbacks,comments,message_reactions",
            access_token: accessToken,
          },
        });
        console.log(`[INSTAGRAM-CALLBACK] IG ${igBusinessId} subscribed_apps result:`, subResp.data);
      } catch (subErr: any) {
        console.error(`[INSTAGRAM-CALLBACK] IG subscription FAILED for ${igBusinessId}:`, subErr.response?.data || subErr.message);
        subscribeError = withErrorCode(
          "SUBSCRIBE_FAILED",
          `Instagram app subscription failed, so messages cannot arrive: ${providerReason(subErr)}`,
        );
      }
      const igStatus = subscribeError ? ("PENDING" as const) : ("CONNECTED" as const);
      if (subscribeError) subscribeGap = true;

      // Unique-key lookup on (channel, externalId) - see Messenger.
      let existing = await prisma.channelAccount.findUnique({
        where: { channel_externalId: { channel: "INSTAGRAM", externalId: igBusinessId } },
      });

      if (existing && existing.tenantId !== tenantId) {
        // Another tenant's row gives the account up, in any state (lib/channel-claim).
        if (!(await takeOverFromOtherTenant(existing, tenantId, userId ?? null))) {
          console.warn(`Instagram account ${igBusinessId} already connected to another tenant`);
          res.redirect(back(`error=already_connected_elsewhere`));
          return;
        }
        await redis.del(`channel_account:INSTAGRAM:${igBusinessId}`);
        existing = null;
      }

      const credentials = encryptCredentials({
        accessToken,        // IG-user token; used against graph.instagram.com
        igBusinessId,
        igUsername,
        igLogin: true,      // adapter switches host based on this flag
      });

      if (existing) {
        await prisma.channelAccount.update({
          where: { id: existing.id },
          data: {
            credentials,
            connectionStatus: igStatus,
            connectedAt: new Date(),
            connectedBy: userId,
            tokenExpiresAt,
            isActive: true,
            lastError: subscribeError,
            displayName: `@${igUsername}`,
          },
        });
      } else {
        await prisma.channelAccount.create({
          data: {
            tenantId,
            channel: "INSTAGRAM",
            externalId: igBusinessId,
            displayName: `@${igUsername}`,
            credentials,
            connectionStatus: igStatus,
            lastError: subscribeError,
            connectedAt: new Date(),
            connectedBy: userId,
            tokenExpiresAt,
            isActive: true,
            platformMeta: { igLogin: true, ...(igLoginUserId ? { metaUserId: igLoginUserId } : {}) },
          },
        });
      }

      await redis.del(`channel_account:INSTAGRAM:${igBusinessId}`);
      connectedAccounts.push(`@${igUsername}`);

      if (connectedAccounts.length === 0) {
        res.redirect(back(`error=no_instagram_account`));
        return;
      }
    } else if (platform === "gmail") {
      // ─── GMAIL ───────────────────────────────────────────
      // Exchange code for tokens
      const tokenResponse = await axios.post("https://oauth2.googleapis.com/token", {
        client_id: GOOGLE_CLIENT_ID,
        client_secret: GOOGLE_CLIENT_SECRET,
        code,
        grant_type: "authorization_code",
        redirect_uri: GOOGLE_OAUTH_REDIRECT_URI,
      });

      const { access_token: gmailAccessToken, refresh_token: gmailRefreshToken, expires_in } = tokenResponse.data;
      tokenExpiresAt = new Date(Date.now() + (expires_in || 3600) * 1000);

      // The mailbox address comes from Gmail's own getProfile, not from
      // Google's oauth2 userinfo endpoint. userinfo needs a userinfo.* scope of
      // its own, while getProfile hands back the address AND the current
      // historyId under the gmail.modify we already hold. Two calls collapse
      // into one, and one scope disappears.
      let emailAddress = "";
      let initialHistoryId: string | undefined;
      try {
        const gmailProfileRes = await axios.get(
          "https://gmail.googleapis.com/gmail/v1/users/me/profile",
          { headers: { Authorization: `Bearer ${gmailAccessToken}` } }
        );
        emailAddress = gmailProfileRes.data.emailAddress || "";
        initialHistoryId = gmailProfileRes.data.historyId?.toString();
      } catch (profileErr: any) {
        console.error("[GMAIL-CALLBACK] getProfile failed:", profileErr.response?.data || profileErr.message);
      }

      if (!emailAddress) {
        res.redirect(back(`error=gmail_no_email`));
        return;
      }

      // A mailbox is its address. The old code read `name` off userinfo, but we
      // only ever asked for userinfo.email, never userinfo.profile, so `name`
      // was absent and this fell through to the address anyway. Same value,
      // without the scope.
      const displayName = emailAddress;

      // Set up Gmail push notifications via Pub/Sub. The watch response carries
      // the mailbox history record at the moment the watch was armed, which is
      // the correct starting point: an older id would replay mail that arrived
      // before we were listening.
      //
      // No topic or a failed watch keeps the mailbox CONNECTED with a code,
      // not PENDING as Messenger does: the daily watch renewal re-arms only
      // CONNECTED Gmail rows and clears lastError only after a watch succeeds,
      // so PENDING would turn a passing failure into a permanent one
      // (2026-10-09).
      let watchError: string | null = null;
      const watchTopic = process.env.GMAIL_PUBSUB_TOPIC || "";
      if (!watchTopic) {
        watchError = withErrorCode(
          "WATCH_FAILED",
          "Gmail push is not set up on this server (no Pub/Sub topic), so new mail will not arrive.",
        );
      } else {
        try {
          const watchRes = await axios.post(
            `https://gmail.googleapis.com/gmail/v1/users/me/watch`,
            { topicName: watchTopic, labelIds: ["INBOX"] },
            { headers: { Authorization: `Bearer ${gmailAccessToken}` } }
          );
          initialHistoryId = watchRes.data?.historyId?.toString() || initialHistoryId;
          console.log(`[GMAIL-CALLBACK] Push notifications enabled for ${emailAddress}`);
        } catch (watchErr: any) {
          console.warn("[GMAIL-CALLBACK] Watch setup warning:", watchErr.response?.data || watchErr.message);
          watchError = withErrorCode("WATCH_FAILED", `Gmail watch failed, so new mail will not arrive: ${providerReason(watchErr)}`);
        }
      }

      console.log(`[GMAIL-CALLBACK] Initial historyId: ${initialHistoryId}`);

      // Unique-key lookup; refuse if mailbox is already bound elsewhere.
      const existing = await prisma.channelAccount.findUnique({
        where: { channel_externalId: { channel: "GMAIL", externalId: emailAddress } },
      });

      if (existing && existing.tenantId !== tenantId) {
        res.redirect(back(`error=gmail_already_connected`));
        return;
      }

      const credentials = encryptCredentials({
        accessToken: gmailAccessToken,
        refreshToken: gmailRefreshToken,
        clientId: GOOGLE_CLIENT_ID,
        clientSecret: GOOGLE_CLIENT_SECRET,
        fromAddress: emailAddress,
      });

      const gmailPlatformMeta = {
        ...(existing ? (existing.platformMeta as any) || {} : {}),
        ...(initialHistoryId ? { lastHistoryId: initialHistoryId } : {}),
      };

      if (existing) {
        await prisma.channelAccount.update({
          where: { id: existing.id },
          data: {
            credentials,
            connectionStatus: "CONNECTED",
            connectedAt: new Date(),
            connectedBy: userId,
            tokenExpiresAt,
            isActive: true,
            lastError: watchError,
            displayName,
            platformMeta: gmailPlatformMeta,
          },
        });
      } else {
        await prisma.channelAccount.create({
          data: {
            tenantId,
            channel: "GMAIL",
            externalId: emailAddress,
            displayName,
            credentials,
            connectionStatus: "CONNECTED",
            lastError: watchError,
            connectedAt: new Date(),
            connectedBy: userId,
            tokenExpiresAt,
            isActive: true,
            platformMeta: gmailPlatformMeta,
          },
        });
      }

      await redis.del(`channel_account:GMAIL:${emailAddress}`);

      // Auto-create a default router rule for this Gmail channel (if none exists)
      await ensureEmailRouterRule(tenantId, "GMAIL", displayName);

      connectedAccounts.push(displayName);
    } else if (platform === "outlook") {
      // ─── OUTLOOK ─────────────────────────────────────────
      // Exchange code for tokens
      const tokenResponse = await axios.post(
        `https://login.microsoftonline.com/${MICROSOFT_TENANT_ID}/oauth2/v2.0/token`,
        new URLSearchParams({
          client_id: MICROSOFT_CLIENT_ID,
          client_secret: MICROSOFT_CLIENT_SECRET,
          code: code as string,
          grant_type: "authorization_code",
          redirect_uri: MICROSOFT_OAUTH_REDIRECT_URI,
          scope: "https://graph.microsoft.com/Mail.ReadWrite https://graph.microsoft.com/Mail.Send https://graph.microsoft.com/User.Read offline_access",
        }).toString(),
        { headers: { "Content-Type": "application/x-www-form-urlencoded" } }
      );

      const { access_token: outlookAccessToken, refresh_token: outlookRefreshToken, expires_in: outlookExpiresIn } = tokenResponse.data;
      tokenExpiresAt = new Date(Date.now() + (outlookExpiresIn || 3600) * 1000);

      // Get user profile
      const profileResponse = await axios.get("https://graph.microsoft.com/v1.0/me", {
        headers: { Authorization: `Bearer ${outlookAccessToken}` },
      });
      const emailAddress = profileResponse.data.mail || profileResponse.data.userPrincipalName;
      const displayName = profileResponse.data.displayName || emailAddress;

      if (!emailAddress) {
        res.redirect(back(`error=outlook_no_email`));
        return;
      }

      // Unique-key lookup; refuse if mailbox is already bound elsewhere. BEFORE
      // the Graph subscription: a refusal after it left a live subscription
      // behind, pushing this mailbox's mail at us for nobody (2026-10-10).
      const existing = await prisma.channelAccount.findUnique({
        where: { channel_externalId: { channel: "OUTLOOK", externalId: emailAddress } },
      });

      if (existing && existing.tenantId !== tenantId) {
        res.redirect(back(`error=outlook_already_connected`));
        return;
      }

      // Create a mail subscription for incoming messages via Microsoft Graph webhooks.
      //
      // clientState is per account and STORED: the webhook compares each
      // notification against it. It was random and dropped, so every
      // notification failed the check (2026-10-09). A missing webhook URL or a
      // refused subscription keeps the mailbox CONNECTED (the 6-hourly Outlook
      // probe refreshes its 1h token only for CONNECTED/ERROR rows) with a code.
      const webhookUrl = process.env.OUTLOOK_WEBHOOK_URL || "";
      let subscriptionId: string | null = null;
      let storedClientState: string | null = null;
      let subscriptionExpiresAt: string | null = null;
      let subscriptionError: string | null = null;
      if (!webhookUrl) {
        subscriptionError = withErrorCode(
          "OUTLOOK_SUBSCRIPTION_FAILED",
          "Outlook push is not set up on this server (no webhook URL), so new mail will not arrive.",
        );
      } else {
        try {
          const clientState = crypto.randomBytes(32).toString("hex");
          const subscriptionResponse = await axios.post(
            "https://graph.microsoft.com/v1.0/subscriptions",
            {
              changeType: "created",
              notificationUrl: webhookUrl,
              resource: "me/mailFolders('Inbox')/messages",
              expirationDateTime: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString(), // 3 days max
              clientState,
            },
            { headers: { Authorization: `Bearer ${outlookAccessToken}`, "Content-Type": "application/json" } }
          );
          // Without an id no notification can be matched to this mailbox.
          if (!subscriptionResponse.data?.id) throw new Error("Graph returned no subscription id");
          subscriptionId = String(subscriptionResponse.data.id);
          storedClientState = clientState;
          subscriptionExpiresAt = subscriptionResponse.data.expirationDateTime ?? null;
          console.log(`[OUTLOOK-CALLBACK] Webhook subscription created: ${subscriptionId}`);
        } catch (subErr: any) {
          console.warn("[OUTLOOK-CALLBACK] Subscription warning:", subErr.response?.data || subErr.message);
          subscriptionError = withErrorCode(
            "OUTLOOK_SUBSCRIPTION_FAILED",
            `Outlook subscription failed, so new mail will not arrive: ${providerReason(subErr)}`,
          );
        }
      }

      const credentials = encryptCredentials({
        accessToken: outlookAccessToken,
        refreshToken: outlookRefreshToken,
        clientId: MICROSOFT_CLIENT_ID,
        clientSecret: MICROSOFT_CLIENT_SECRET,
        tenantIdAzure: MICROSOFT_TENANT_ID,
        fromAddress: emailAddress,
      });

      // All three are rewritten together: a reconnect's old clientState must
      // not outlive the subscription it belonged to.
      const prevMeta = existing?.platformMeta;
      const outlookMeta = {
        ...(prevMeta && typeof prevMeta === "object" && !Array.isArray(prevMeta) ? (prevMeta as Record<string, unknown>) : {}),
        subscriptionId,
        clientState: storedClientState,
        subscriptionExpiresAt,
      };

      if (existing) {
        await prisma.channelAccount.update({
          where: { id: existing.id },
          data: {
            credentials,
            connectionStatus: "CONNECTED",
            connectedAt: new Date(),
            connectedBy: userId,
            tokenExpiresAt,
            isActive: true,
            lastError: subscriptionError,
            displayName,
            platformMeta: outlookMeta,
          },
        });
      } else {
        await prisma.channelAccount.create({
          data: {
            tenantId,
            channel: "OUTLOOK",
            externalId: emailAddress,
            displayName,
            credentials,
            connectionStatus: "CONNECTED",
            lastError: subscriptionError,
            connectedAt: new Date(),
            connectedBy: userId,
            tokenExpiresAt,
            isActive: true,
            platformMeta: outlookMeta,
          },
        });
      }

      await redis.del(`channel_account:OUTLOOK:${emailAddress}`);

      // Auto-create a default router rule for this Outlook channel (if none exists)
      await ensureEmailRouterRule(tenantId, "OUTLOOK", displayName);

      connectedAccounts.push(displayName);
    } else if (platform === "slack") {
      // ─── SLACK ───────────────────────────────────────────
      // Exchange code for bot token (Slack V2 OAuth)
      const tokenResponse = await axios.post(
        "https://slack.com/api/oauth.v2.access",
        new URLSearchParams({
          client_id: SLACK_CLIENT_ID,
          client_secret: SLACK_CLIENT_SECRET,
          code: code as string,
          redirect_uri: SLACK_OAUTH_REDIRECT_URI,
        }).toString(),
        { headers: { "Content-Type": "application/x-www-form-urlencoded" } }
      );

      const slackData = tokenResponse.data;
      if (!slackData.ok) {
        console.error("[SLACK-CALLBACK] Token exchange failed:", slackData.error);
        res.redirect(back(`error=slack_token_failed`));
        return;
      }

      const botToken = slackData.access_token;
      const teamId = slackData.team?.id || "";
      const teamName = slackData.team?.name || teamId;
      const botUserId = slackData.bot_user_id || "";
      // Slack bot tokens don't expire
      tokenExpiresAt = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);

      if (!teamId) {
        res.redirect(back(`error=slack_no_team`));
        return;
      }

      // Unique-key lookup; refuse if workspace is already bound elsewhere.
      const existing = await prisma.channelAccount.findUnique({
        where: { channel_externalId: { channel: "SLACK", externalId: teamId } },
      });

      if (existing && existing.tenantId !== tenantId) {
        res.redirect(back(`error=slack_already_connected`));
        return;
      }

      const credentials = encryptCredentials({
        accessToken: botToken,
        signingSecret: SLACK_SIGNING_SECRET,
        botUserId,
        teamId,
      });

      if (existing) {
        await prisma.channelAccount.update({
          where: { id: existing.id },
          data: {
            credentials,
            connectionStatus: "CONNECTED",
            connectedAt: new Date(),
            connectedBy: userId,
            tokenExpiresAt,
            isActive: true,
            lastError: null,
            displayName: teamName,
            platformMeta: { teamId, botUserId },
          },
        });
      } else {
        await prisma.channelAccount.create({
          data: {
            tenantId,
            channel: "SLACK",
            externalId: teamId,
            displayName: teamName,
            credentials,
            connectionStatus: "CONNECTED",
            connectedAt: new Date(),
            connectedBy: userId,
            tokenExpiresAt,
            isActive: true,
            platformMeta: { teamId, botUserId },
          },
        });
      }

      await redis.del(`channel_account:SLACK:${teamId}`);
      connectedAccounts.push(teamName);
    }

    res.redirect(back(
      `connected=${platform}&count=${connectedAccounts.length}` +
        // v1's pending copy is WhatsApp's; only the redesign says this one.
        (subscribeGap && isRedesignFlow(flow) ? `&pending=true&reason=SUBSCRIBE_FAILED` : ""),
    ));
  } catch (err: any) {
    console.error("OAuth callback error:", err.response?.data || err.message);
    res.redirect(back(`error=connection_failed`));
  }
});

// ─── Messenger Page picker (redesigned app) ──────────────────

/** Same answer for missing, expired, another workspace's or another person's session. */
const sessionExpired = (res: Response) => res.status(410).json({ error: "session_expired", code: "SESSION_EXPIRED" });

/**
 * GET /messenger/candidates?session= - the Pages a grant offered, to choose
 * from. Names and ids only: the Page tokens stay in the encrypted session.
 */
router.get("/messenger/candidates", authenticate, resolveTenant, requireChannelConnect, async (req: Request, res: Response) => {
  try {
    const sessionId = typeof req.query.session === "string" ? req.query.session : "";
    const session = await readPageSession(req.tenantId!, sessionId, (req as any).user?.userId);
    if (!session) {
      sessionExpired(res);
      return;
    }
    const standings = await messengerStandings(req.tenantId!, session.pages.map((p) => p.id));
    res.json({
      data: {
        pages: session.pages.map((p) => ({
          id: p.id,
          name: p.name,
          category: p.category ?? null,
          connectedHere: standings.get(p.id)?.standing === "here",
          takenElsewhere: standings.get(p.id)?.standing === "taken",
        })),
        expiresAt: session.expiresAt,
      },
    });
  } catch (err: any) {
    console.error("[MESSENGER-PICKER] candidates error:", err?.message);
    res.status(500).json({ error: "Failed to load Pages" });
  }
});

const messengerSelectSchema = z.object({
  session: z.string().min(1).max(100),
  pageIds: z
    .array(z.string().min(1).max(64))
    .min(1)
    .max(50)
    .transform((ids) => Array.from(new Set(ids))),
});

/**
 * POST /messenger/select { session, pageIds } - connect the chosen Pages.
 * Only ids the grant offered are accepted. The session ends on success, so a
 * replay is 410; a refusal (unknown id, limit) leaves it for another try.
 */
router.post("/messenger/select", authenticate, resolveTenant, requireChannelConnect, validate(messengerSelectSchema), async (req: Request, res: Response) => {
  const tenantId = req.tenantId!;
  const userId: string = (req as any).user?.userId;
  try {
    const { session: sessionId, pageIds } = req.body as z.infer<typeof messengerSelectSchema>;
    const session = await readPageSession(tenantId, sessionId, userId);
    if (!session) {
      sessionExpired(res);
      return;
    }
    const offered = new Map(session.pages.map((p) => [p.id, p]));
    const unknown = pageIds.filter((id) => !offered.has(id));
    if (unknown.length > 0) {
      res.status(422).json({ error: "unknown_page", code: "UNKNOWN_PAGE", pageIds: unknown });
      return;
    }

    let results: MessengerPageResult[];
    try {
      results = await connectMessengerPages(
        { tenantId, userId, tokenExpiresAt: new Date(session.tokenExpiresAt), metaUserId: session.metaUserId ?? null },
        pageIds.map((id) => offered.get(id)!),
      );
    } catch (capErr) {
      if (handleEntitlementError(capErr, res)) return;
      throw capErr;
    }

    const connected = results.filter((r) => r.status !== "taken").length;
    if (connected === 0) {
      res.status(409).json({ error: "none_connected", code: "NONE_CONNECTED", data: { results, connected } });
      return;
    }
    await endPageSession(tenantId, sessionId, userId);
    res.json({ data: { results, connected } });
  } catch (err: any) {
    console.error("[MESSENGER-PICKER] select error:", err?.response?.data || err?.message);
    res.status(500).json({ error: "Failed to connect Pages" });
  }
});

// The per-channel "response mode" (AI answers / a person answers with AI
// help) was removed 2026-10-07: nothing ever read it at runtime. Who answers
// is decided by the playbook and automations (Conversation.handledBy), and
// Copilot suggestions are generated per conversation, only while a person
// owns or awaits it (ai copilot-suggestions isCopilotConversation). The column
// stays, unread and unwritten, until its migration is approved.

// ─── Disconnect Channel ──────────────────────────────────────

/**
 * PATCH /api/channels/:id/relevance-filter { relevanceFilterEnabled: boolean } -> { data: { id, relevanceFilterEnabled } }
 * The business decides, per connected account, whether the relevance filter runs on it (2026-11-18, Omer).
 * Off: no classification, no AI hold by a label, and none of its conversations show as not relevant; the labels
 * are kept and come back when it is on. The same permission as the other channel settings.
 */
router.patch("/:id/relevance-filter", authenticate, resolveTenant, requirePermission("channels:manage:update"), async (req: Request, res: Response) => {
  try {
    const enabled = req.body?.relevanceFilterEnabled;
    if (typeof enabled !== "boolean") { res.status(400).json({ error: "relevanceFilterEnabled must be true or false", code: "INVALID_RELEVANCE_FILTER" }); return; }
    const found = await prisma.channelAccount.findFirst({ where: { id: String(req.params.id), tenantId: req.tenantId! }, select: { id: true, channel: true } });
    if (!found) { res.status(404).json({ error: "Channel not found", code: "CHANNEL_NOT_FOUND" }); return; }
    // A site or store chat and voice have no relevance filter.
    if (!relevanceChannel(found.channel)) { res.status(400).json({ error: "This channel has no relevance filter.", code: "RELEVANCE_FILTER_NOT_APPLICABLE" }); return; }
    const row = await prisma.channelAccount.update({ where: { id: found.id }, data: { relevanceFilterEnabled: enabled }, select: { id: true, relevanceFilterEnabled: true } });
    res.json({ data: row });
  } catch (err: any) {
    console.error("[channels] relevance filter failed:", err?.message);
    res.status(500).json({ error: "We could not save the setting.", code: "RELEVANCE_FILTER_SAVE_FAILED" });
  }
});

/**
 * PATCH /api/channels/:id/reopen-template { templateId: string | null }
 *   -> 200 { data: { id, reopenTemplateId } }
 * The template a WhatsApp number reopens a conversation with past the 24 h window (Omer I4, 2026-12-01): the inbox's
 * template picker starts on it. null puts back GOTCHA's own (gotcha_reopen). Kept in platformMeta (no migration).
 *   404 CHANNEL_NOT_FOUND; 400 REOPEN_TEMPLATE_NOT_APPLICABLE (not WhatsApp);
 *   422 { code: "REOPEN_TEMPLATE_INVALID", reason: "unreadable" | "not_found" | "not_approved" | "wrong_category" | "other_number" }
 */
router.patch("/:id/reopen-template", authenticate, resolveTenant, requirePermission("channels:manage:update"), async (req: Request, res: Response) => {
  try {
    const tenantId = req.tenantId!;
    const found = await prisma.channelAccount.findFirst({ where: { id: String(req.params.id), tenantId }, select: { id: true, channel: true, platformMeta: true } });
    if (!found) { res.status(404).json({ error: "Channel not found", code: "CHANNEL_NOT_FOUND" }); return; }
    if (String(found.channel) !== "WHATSAPP") { res.status(400).json({ error: "Only a WhatsApp number reopens a conversation with a template.", code: "REOPEN_TEMPLATE_NOT_APPLICABLE" }); return; }
    const raw = req.body?.templateId;
    if (raw !== null && (typeof raw !== "string" || !raw.trim() || raw.length > 64)) { res.status(422).json({ error: "The template could not be read.", code: "REOPEN_TEMPLATE_INVALID", reason: "unreadable" }); return; }
    if (typeof raw === "string") {
      const t = await prisma.messageTemplate.findFirst({ where: { id: raw, tenantId }, select: { status: true, category: true, channel: true, channelAccountId: true, isActive: true } });
      const reject = (reason: string, error: string) => res.status(422).json({ error, code: "REOPEN_TEMPLATE_INVALID", reason });
      if (!t || (t.channel && String(t.channel) !== "WHATSAPP")) { reject("not_found", "There is no such WhatsApp template."); return; }
      if (t.channelAccountId && t.channelAccountId !== found.id) { reject("other_number", "This template belongs to another number."); return; }
      if (String(t.status) !== "APPROVED" || t.isActive === false) { reject("not_approved", "Only a template Meta approved can reopen a conversation."); return; }
      if (!["UTILITY", "MARKETING"].includes(String(t.category).toUpperCase())) { reject("wrong_category", "A reopen template is a utility or marketing template."); return; }
    }
    const meta = found.platformMeta && typeof found.platformMeta === "object" && !Array.isArray(found.platformMeta) ? { ...(found.platformMeta as Record<string, unknown>) } : {};
    if (raw === null) delete meta.reopenTemplateId; else meta.reopenTemplateId = raw;
    await prisma.channelAccount.update({ where: { id: found.id }, data: { platformMeta: meta as any } });
    res.json({ data: { id: found.id, reopenTemplateId: raw } });
  } catch (err: any) {
    console.error("[channels] reopen template failed:", err?.message);
    res.status(500).json({ error: "We could not save the setting.", code: "REOPEN_TEMPLATE_SAVE_FAILED" });
  }
});

/**
 * PATCH /api/channels/accounts/:id/handler { handler: { kind: "team" } | { kind: "user", userId } }
 *   -> 200 { data: { id, handler: { kind: "team" } | { kind: "user", userId, name } } }
 * The account's handler (2026-11-29): one workspace member sees its conversations (and gets the AI's hand-over),
 * or the whole team. The same permission as the other channel settings (an admin's). A change applies at once to
 * what people see; conversations already assigned stay with their person.
 *   404 { error, code: "CHANNEL_NOT_FOUND" }  not an account of this workspace
 *   422 { error, field: "handler", code: "handler_invalid", reason: "inactive_user" | "unreadable" }
 */
router.patch("/accounts/:id/handler", authenticate, resolveTenant, requirePermission("channels:manage:update"), async (req: Request, res: Response) => {
  try {
    const tenantId = req.tenantId!;
    const found = await prisma.channelAccount.findFirst({ where: { id: String(req.params.id), tenantId }, select: { id: true, channel: true, handlerUserId: true } });
    if (!found) { res.status(404).json({ error: "Channel not found", code: "CHANNEL_NOT_FOUND" }); return; }
    const input = parseHandlerInput(req.body);
    if (!input) { res.status(422).json({ error: "The handler could not be read.", field: "handler", code: "handler_invalid", reason: "unreadable" }); return; }
    let handlerUserId: string | null = null;
    const names = new Map<string, string>();
    if (input.kind === "user") {
      const member = await prisma.user.findFirst({ where: { id: input.userId, tenantId, kind: "member", isActive: true }, select: { id: true, name: true } });
      if (!member) { res.status(422).json({ error: "The handler must be an active member of this workspace.", field: "handler", code: "handler_invalid", reason: "inactive_user" }); return; }
      handlerUserId = member.id;
      names.set(member.id, member.name);
    }
    const row = await prisma.channelAccount.update({ where: { id: found.id }, data: { handlerUserId }, select: { id: true, handlerUserId: true } });
    void writeAudit({
      tenantId, actorType: "user", actorId: req.user?.userId ?? null,
      action: "channel.handler_updated", targetType: "channel_account", targetId: found.id,
      metadata: { channel: found.channel, from: found.handlerUserId ?? null, to: row.handlerUserId ?? null },
    });
    res.json({ data: { id: row.id, handler: handlerView(row.handlerUserId, names) } });
  } catch (err: any) {
    console.error("[channels] handler save failed:", err?.message);
    res.status(500).json({ error: "We could not save the handler.", code: "HANDLER_SAVE_FAILED" });
  }
});

/** The tenant's primary WhatsApp number is connected and active: a non-WhatsApp account can hand over to it. */
async function whatsappContinuationAvailable(tenantId: string): Promise<boolean> {
  try {
    const { channelAccountId } = await primaryWhatsAppState(tenantId);
    if (!channelAccountId) return false;
    const wa = await prisma.channelAccount.findFirst({ where: { id: channelAccountId, tenantId, channel: "WHATSAPP" as any, isActive: true, connectionStatus: "CONNECTED" as any }, select: { id: true } });
    return !!wa;
  } catch {
    return false;
  }
}

/**
 * PATCH /api/channels/accounts/:id/handover { mode: "inbox" | "message" | "none" | "whatsapp", message? }
 *   -> 200 { data: { mode, message, whatsappAvailable } }
 * What a hand-over does on this account (2026-11-30). The same permission as the handler. A webchat account's
 * widget allowHumanHandoff is written as a mirror ("none" off, any other mode on) for readers of the widget config.
 *   404 { error, code: "CHANNEL_NOT_FOUND" }
 *   422 { error: "handover_invalid", reason: "mode_invalid" | "mode_unavailable" | "message_empty" | "message_too_long" | "whatsapp_unavailable" }
 */
router.patch("/accounts/:id/handover", authenticate, resolveTenant, requirePermission("channels:manage:update"), async (req: Request, res: Response) => {
  try {
    const tenantId = req.tenantId!;
    const found = await prisma.channelAccount.findFirst({ where: { id: String(req.params.id), tenantId }, select: { id: true, channel: true } });
    if (!found) { res.status(404).json({ error: "Channel not found", code: "CHANNEL_NOT_FOUND" }); return; }
    const isWhatsApp = String(found.channel) === "WHATSAPP";
    const available = !isWhatsApp && (await whatsappContinuationAvailable(tenantId));
    const before = (await readChannelHandovers(tenantId))[found.id] ?? null;
    const liveModes = liveHandoverModes();
    const parsed = parseHandoverInput(req.body, { saved: before, isWhatsAppAccount: isWhatsApp, whatsappAvailable: available, liveModes });
    if (!parsed.ok) { res.status(422).json({ error: "handover_invalid", reason: parsed.reason }); return; }
    await writeChannelHandover(tenantId, found.id, parsed.saved, req.user?.userId);
    if (String(found.channel) === "WEBCHAT") {
      const w = await prisma.channelAccount.findFirst({ where: { id: found.id, tenantId }, select: { credentials: true } });
      const current = normalizeWebchatConfig(w?.credentials);
      const allow = parsed.saved.mode !== "none";
      if (current.behaviour.allowHumanHandoff !== allow) {
        const next = normalizeWebchatConfig({ ...current, behaviour: { ...current.behaviour, allowHumanHandoff: allow } }, current);
        await prisma.channelAccount.update({ where: { id: found.id }, data: { credentials: next as any } });
      }
    }
    void writeAudit({
      tenantId, actorType: "user", actorId: req.user?.userId ?? null,
      action: "channel.handover_updated", targetType: "channel_account", targetId: found.id,
      metadata: { channel: found.channel, from: before?.mode ?? null, to: parsed.saved.mode },
    });
    res.json({ data: handoverView(parsed.saved, {}, available, liveModes) });
  } catch (err: any) {
    console.error("[channels] handover save failed:", err?.message);
    res.status(500).json({ error: "We could not save the hand-over setting.", code: "HANDOVER_SAVE_FAILED" });
  }
});

/**
 * Another live channel of the workspace on the same provider subscription: a WhatsApp number on the same WABA, or an
 * Instagram account through the same Facebook page. Unsubscribing would cut it too, so a delete leaves the
 * subscription alone. Unreadable credentials count as shared (never cut another channel by mistake).
 */
export async function sharesProviderSubscription(tenantId: string, account: { id: string; channel: string; externalId: string; credentials: unknown; platformMeta?: unknown }, db: any = prisma): Promise<boolean> {
  const creds = (c: unknown): any => { try { return typeof c === "string" ? decryptCredentials(c) : (c as any); } catch { return null; } };
  const mine = creds(account.credentials);
  const pageOf = (a: any) => String(creds(a.credentials)?.pageId ?? (a.platformMeta as any)?.pageId ?? "");
  if (account.channel === "WHATSAPP") {
    if (!mine?.wabaId) return false;
    const others = await db.channelAccount.findMany({ where: { tenantId, channel: "WHATSAPP", isActive: true, id: { not: account.id } }, select: { credentials: true } });
    return others.some((o: any) => { const c = creds(o.credentials); return !c || String(c.wabaId ?? "") === String(mine.wabaId); });
  }
  if (account.channel === "MESSENGER" || account.channel === "INSTAGRAM") {
    const page = account.channel === "MESSENGER" ? account.externalId : pageOf(account);
    if (!page) return false;
    const others = await db.channelAccount.findMany({ where: { tenantId, channel: { in: ["MESSENGER", "INSTAGRAM"] }, isActive: true, id: { not: account.id } }, select: { channel: true, externalId: true, credentials: true, platformMeta: true } });
    return others.some((o: any) => (o.channel === "MESSENGER" ? o.externalId : pageOf(o)) === page);
  }
  return false;
}

/**
 * The provider side of a channel going away (disconnect and delete): its webhook subscription removed (a WhatsApp
 * WABA, a Messenger or Instagram page), Gmail push stopped, the Graph subscription deleted, the Slack token revoked.
 * Logged, never thrown: the local disconnect or delete goes on even when the provider call fails.
 */
export async function unsubscribeChannelAtProvider(account: { channel: string; externalId: string; credentials: unknown; platformMeta?: unknown }): Promise<void> {
  try {
    const credentials = typeof account.credentials === "string"
      ? decryptCredentials(account.credentials as string)
      : (account.credentials as any);

    const accessToken = credentials?.accessToken;

    if (accessToken) {
      if (account.channel === "WHATSAPP") {
        const wabaId = credentials.wabaId;
        if (wabaId) {
          await axios.delete(`${FB_API_URL}/${wabaId}/subscribed_apps`, {
            headers: { Authorization: `Bearer ${accessToken}` },
          });
        }
      } else if (account.channel === "MESSENGER") {
        const pageId = account.externalId;
        await axios.delete(`${FB_API_URL}/${pageId}/subscribed_apps`, {
          params: { access_token: accessToken },
        });
      } else if (account.channel === "INSTAGRAM") {
        const pageId = credentials.pageId || (account.platformMeta as any)?.pageId;
        if (pageId) {
          await axios.delete(`${FB_API_URL}/${pageId}/subscribed_apps`, {
            params: { access_token: accessToken },
          });
        }
      } else if (account.channel === "GMAIL") {
        // Stop Gmail push notifications
        await axios.post(
          "https://gmail.googleapis.com/gmail/v1/users/me/stop",
          {},
          { headers: { Authorization: `Bearer ${accessToken}` } }
        );
      } else if (account.channel === "OUTLOOK") {
        // Delete Microsoft Graph webhook subscription
        const subscriptionId = (account.platformMeta as any)?.subscriptionId;
        if (subscriptionId) {
          await axios.delete(`https://graph.microsoft.com/v1.0/subscriptions/${subscriptionId}`, {
            headers: { Authorization: `Bearer ${accessToken}` },
          });
        }
      } else if (account.channel === "SLACK") {
        // Revoke Slack bot token
        await axios.post("https://slack.com/api/auth.revoke", null, {
          headers: { Authorization: `Bearer ${accessToken}` },
        });
      }
    }
  } catch (cleanupErr: any) {
    // Log but don't fail - we still want to disconnect locally even if Meta API fails
    console.warn("Channel disconnect cleanup warning:", cleanupErr.response?.data || cleanupErr.message);
  }
}

router.post("/:id/disconnect", authenticate, resolveTenant, requirePermission("channels:manage:update"), async (req: Request, res: Response) => {
  try {
    const account = await prisma.channelAccount.findFirst({
      where: { id: req.params.id as string, tenantId: req.tenantId! },
    });

    if (!account) {
      res.status(404).json({ error: "Channel not found" });
      return;
    }

    // Attempt platform-specific cleanup (never fails the disconnect).
    await unsubscribeChannelAtProvider(account);

    // Soft disconnect: keep record, clear credentials. A widget's "credentials"
    // are its settings, not a secret: wiping them left nothing to come back to,
    // so a widget keeps them and /webchat/create revives it (2026-10-10).
    const keepsSettings = account.channel === "WEBCHAT";
    await prisma.channelAccount.update({
      where: { id: account.id },
      data: {
        connectionStatus: "DISCONNECTED",
        isActive: false,
        ...(keepsSettings ? {} : { credentials: {} }),
        lastError: null,
      },
    });

    // Invalidate Redis cache
    const redis = getRedis();
    await redis.del(`channel_account:${account.channel}:${account.externalId}`);
    // A disconnected primary stops being the choice; the next number takes over.
    if (account.channel === "WHATSAPP") {
      await releasePrimaryIfRemoved(req.tenantId!, account.id, prisma).catch(() => {});
    }

    res.json({ success: true });
  } catch (err) {
    console.error("Disconnect channel error:", err);
    res.status(500).json({ error: "Failed to disconnect channel" });
  }
});

// DELETE /api/channels/:id was removed (2026-12-09): nothing called it, its deleteMany had no tenantId (the TenantGuard
// refused it), and it removed no files. A channel is deleted through DELETE /api/agents/settings/channels/:id.

// ─── Channel Health Check ────────────────────────────────────

router.get("/:id/status", authenticate, resolveTenant, requirePermission("channels:manage:read"), async (req: Request, res: Response) => {
  try {
    const account = await prisma.channelAccount.findFirst({
      where: { id: req.params.id as string, tenantId: req.tenantId! },
    });

    if (!account) {
      res.status(404).json({ error: "Channel not found" });
      return;
    }

    if (account.connectionStatus === "DISCONNECTED") {
      res.json({ data: { status: "DISCONNECTED", tokenValid: false } });
      return;
    }

    let tokenValid = false;
    let tokenExpiresAt = account.tokenExpiresAt;

    try {
      const credentials = typeof account.credentials === "string"
        ? decryptCredentials(account.credentials as string)
        : (account.credentials as any);

      const accessToken = credentials?.accessToken;

      if (accessToken) {
        const metaChannels = ["WHATSAPP", "MESSENGER", "INSTAGRAM"];

        if (metaChannels.includes(account.channel)) {
          // Meta channels: use Facebook debug_token API
          const debugResponse = await axios.get(`${FB_API_URL}/debug_token`, {
            params: { input_token: accessToken },
            headers: { Authorization: `Bearer ${META_APP_ID}|${META_APP_SECRET}` },
          });

          const tokenData = debugResponse.data?.data;
          tokenValid = tokenData?.is_valid === true;

          if (tokenData?.expires_at && tokenData.expires_at > 0) {
            tokenExpiresAt = new Date(tokenData.expires_at * 1000);
          }
        } else if (account.channel === "GMAIL") {
          // Gmail: validate token via Google's tokeninfo endpoint
          const tokenInfoRes = await axios.get("https://oauth2.googleapis.com/tokeninfo", {
            params: { access_token: accessToken },
          });
          tokenValid = !!tokenInfoRes.data?.email;
          if (tokenInfoRes.data?.expires_in) {
            tokenExpiresAt = new Date(Date.now() + tokenInfoRes.data.expires_in * 1000);
          }
        } else if (account.channel === "OUTLOOK") {
          // Outlook: validate by calling Microsoft Graph /me endpoint
          const meRes = await axios.get("https://graph.microsoft.com/v1.0/me", {
            headers: { Authorization: `Bearer ${accessToken}` },
          });
          tokenValid = !!meRes.data?.id;
        } else if (account.channel === "SLACK") {
          // Slack: validate via auth.test API
          const slackRes = await axios.post("https://slack.com/api/auth.test", null, {
            headers: { Authorization: `Bearer ${accessToken}` },
          });
          tokenValid = slackRes.data?.ok === true;
        } else {
          // Other channels: assume connected if token exists
          tokenValid = true;
        }
      }
    } catch (debugErr: any) {
      console.warn("Token debug error:", debugErr.response?.data || debugErr.message);
    }

    // A valid token says nothing about a failed subscription: keep that row's
    // status and coded error, or this button would mark it healthy while
    // nothing arrives (2026-10-09).
    const keepsGap = tokenValid && SUBSCRIPTION_GAP_CODES.has(splitErrorCode(account.lastError).lastErrorCode ?? "");
    const newStatus = keepsGap ? account.connectionStatus : tokenValid ? "CONNECTED" : "ERROR";
    const lastError = keepsGap ? account.lastError : tokenValid ? null : "Token is invalid or expired";

    await prisma.channelAccount.update({
      where: { id: account.id },
      data: {
        connectionStatus: newStatus,
        lastHealthCheck: new Date(),
        lastError,
        tokenExpiresAt,
      },
    });

    res.json({
      data: {
        status: newStatus,
        tokenValid,
        tokenExpiresAt,
        lastHealthCheck: new Date(),
      },
    });
  } catch (err) {
    console.error("Channel status check error:", err);
    res.status(500).json({ error: "Failed to check channel status" });
  }
});

// ─── Connect Email Channel ─────────────────────────────────────
const connectEmailSchema = z.object({
  emailAddress: z.string().email(),
  displayName: z.string().min(1),
  smtpHost: z.string().min(1),
  smtpPort: z.number().int().min(1).max(65535),
  smtpUser: z.string().min(1),
  smtpPass: z.string().min(1),
  imapHost: z.string().optional(),
  imapPort: z.number().int().min(1).max(65535).optional(),
  imapUser: z.string().optional(),
  imapPass: z.string().optional(),
});

router.post("/connect/email", authenticate, resolveTenant, requirePermission("channels:manage:update"), requireChannelCapacity, validate(connectEmailSchema), async (req: Request, res: Response) => {
  try {
    const { emailAddress, displayName, smtpHost, smtpPort, smtpUser, smtpPass, imapHost, imapPort, imapUser, imapPass } = req.body;

    // Unique-key lookup (see /connect/whatsapp), so another tenant's address is
    // a clean 409 rather than a failed create. Our own DISCONNECTED row is a
    // reconnect: refusing it left the address unusable forever (2026-10-10).
    const existing = await prisma.channelAccount.findUnique({
      where: { channel_externalId: { channel: "EMAIL", externalId: emailAddress } },
    });
    const reconnecting = !!existing && existing.tenantId === req.tenantId! && existing.connectionStatus === "DISCONNECTED";
    if (existing && !reconnecting) {
      res.status(409).json({ error: "This email address is already connected" });
      return;
    }

    const credentials = {
      smtpHost, smtpPort, smtpUser, smtpPass,
      imapHost, imapPort, imapUser, imapPass,
      fromAddress: emailAddress,
    };

    if (existing && reconnecting) {
      const revived = await prisma.channelAccount.update({
        where: { id: existing.id },
        data: {
          displayName,
          credentials: encryptCredentials(credentials),
          connectionStatus: "CONNECTED",
          isActive: true,
          lastError: null,
          connectedAt: new Date(),
          connectedBy: req.user!.userId,
        },
      });
      await getRedis().del(`channel_account:EMAIL:${emailAddress}`);
      res.json({ data: [publicChannelAccount(revived)] });
      return;
    }

    const channelAccount = await prisma.channelAccount.create({
      data: {
        tenantId: req.tenantId!,
        channel: "EMAIL",
        externalId: emailAddress,
        displayName,
        credentials: encryptCredentials(credentials),
        connectionStatus: "CONNECTED",
        connectedAt: new Date(),
        connectedBy: req.user!.userId,
      },
    });

    res.json({ data: [publicChannelAccount(channelAccount)] });
  } catch (err: any) {
    console.error("Email connection error:", err);
    res.status(500).json({ error: "Failed to connect email channel" });
  }
});

// ─── Create Embedded Chat Widget ─────────────────────────────

// No channel-capacity gate: the workspace's one website chat is part of every
// plan, the same rule as its first widget save (Omer, 2026-11-01).
router.post("/webchat/create", authenticate, resolveTenant, requirePermission("channels:manage:update"), async (req: Request, res: Response) => {
  try {
    const widgetId = `widget_${crypto.randomBytes(12).toString("hex")}`;

    // Idempotent regardless of state: one widget per tenant. (Previously only
    // CONNECTED rows counted, which could mint duplicates of PENDING drafts.)
    const existing = await prisma.channelAccount.findFirst({
      where: { tenantId: req.tenantId!, channel: "WEBCHAT" },
    });

    // A disconnected widget comes back as the SAME widget, settings intact:
    // its id is in the customer's embed code. PENDING, as a fresh create, since
    // /bootstrap and /init (ai embedded-chat) accept only PENDING or CONNECTED
    // and flip PENDING to CONNECTED on the first real load (2026-10-10).
    // One site chat per workspace (2026-12-16): bringing the web chat back, or making it, while another site chat
    // is on - or on a Shopify workspace, which uses the app embed - is refused with what to do instead.
    const turningOn = !existing || existing.connectionStatus === "DISCONNECTED";
    if (turningOn) {
      const refusal = siteChatRefusalOf(await readSiteChatFacts(prisma, req.tenantId!), { channel: "WEBCHAT", accountId: existing?.id ?? null });
      if (refusal) {
        res.status(409).json(refusal);
        return;
      }
    }

    if (existing && existing.connectionStatus === "DISCONNECTED") {
      const revived = await prisma.channelAccount.update({
        where: { id: existing.id },
        data: { connectionStatus: "PENDING", isActive: true, lastError: null },
      });
      await getRedis().del(`channel_account:WEBCHAT:${existing.externalId}`);
      res.json({ data: publicChannelAccount(revived) });
      return;
    }

    if (existing) {
      res.json({ data: publicChannelAccount(existing) });
      return;
    }

    // A freshly created widget is a DRAFT (PENDING), not a connected channel:
    // there is nothing on the customer's website yet. The embedded-chat
    // runtime flips it to CONNECTED on the first real widget load - that is
    // the installation verification, and only then does it count as a
    // connected channel anywhere in the product.
    // Its copy in the workspace's language: a Hebrew workspace's widget was
    // created all in English, and the first Settings save stored it (2026-10-25).
    const tenant = await prisma.tenant.findUnique({ where: { id: req.tenantId! }, select: { defaultLocale: true } });
    const locale = tenant?.defaultLocale;
    const account = await prisma.channelAccount.create({
      data: {
        tenantId: req.tenantId!,
        channel: "WEBCHAT",
        externalId: widgetId,
        displayName: req.body.name || (locale === "he" ? WEBCHAT_COPY.he.channelName : "Website Chat Widget"),
        connectionStatus: "PENDING",
        credentials: webchatSeedConfig(locale) as any,
      },
    });

    res.status(201).json({ data: publicChannelAccount(account) });
  } catch (err) {
    console.error("Create webchat widget error:", err);
    res.status(500).json({ error: "Failed to create widget" });
  }
});

// ─── Update Webchat Widget Settings ─────────────────────────

// Changing the widget is managing a channel (it used to need only sign-in).
router.put("/webchat/:id/settings", authenticate, resolveTenant, requirePermission("channels:manage:update"), async (req: Request, res: Response) => {
  try {
    const account = await prisma.channelAccount.findFirst({
      where: { id: String(req.params.id), tenantId: req.tenantId!, channel: "WEBCHAT" },
    });
    if (!account) { res.status(404).json({ error: "Widget not found" }); return; }

    // The stored blob used to be whatever six fields this route happened to
    // destructure. It is now the same experience the storefront widget is
    // configured with - launcher, hero, welcome, proactive teaser, sounds -
    // normalized on the way in so nothing unvalidated can reach a visitor's
    // browser on someone else's website.
    //
    // The old flat keys are still accepted: a client that has not been
    // updated keeps working, and `normalizeWebchatConfig` migrates them.
    const current = normalizeWebchatConfig(account.credentials);
    const incoming = isLegacyWebchatSettings(req.body) ? req.body : { ...req.body, v: 2 };
    const settings = normalizeWebchatConfig(incoming, current);

    const updated = await prisma.channelAccount.update({
      where: { id: account.id },
      data: { credentials: settings as any },
    });
    res.json({ data: { ...publicChannelAccount(updated), config: settings } });
  } catch (err) {
    console.error("Update webchat settings error:", err);
    res.status(500).json({ error: "Failed to update widget settings" });
  }
});

// ─── Get Webchat Widget Settings ────────────────────────────

router.get("/webchat/:id/settings", authenticate, resolveTenant, requirePermission("channels:manage:read"), async (req: Request, res: Response) => {
  try {
    const account = await prisma.channelAccount.findFirst({
      where: { id: String(req.params.id), tenantId: req.tenantId!, channel: "WEBCHAT" },
    });
    if (!account) { res.status(404).json({ error: "Widget not found" }); return; }

    // Migrated on read, so a widget configured before the two channels
    // shared an editor opens with its branding intact rather than reset.
    res.json({ data: normalizeWebchatConfig(account.credentials) });
  } catch (err) {
    console.error("Get webchat settings error:", err);
    res.status(500).json({ error: "Failed to get widget settings" });
  }
});

// ─── Get OAuth Config (for frontend) ─────────────────────────

router.get("/config", authenticate, resolveTenant, requirePermission("channels:manage:read"), async (req: Request, res: Response) => {
  res.json({
    data: {
      metaAppId: META_APP_ID,
      embeddedSignupConfigId: EMBEDDED_SIGNUP_CONFIG_ID,
      // The canonical launch parameters. The browser passes these straight to
      // FB.login rather than assembling its own, which is what let the two
      // paths drift onto different Embedded Signup versions.
      // `?mode=coexistence|new_number` picks the launch for that choice; no
      // mode is the configured default, as before.
      embeddedSignup: embeddedSignupFor(parseWhatsappMode(req.query.mode)),
      // Both choices at once, for a screen that offers them side by side.
      embeddedSignupByMode: {
        coexistence: embeddedSignupFor("coexistence"),
        new_number: embeddedSignupFor("new_number"),
      },
      oauthConfigured: !!(META_APP_ID && META_APP_SECRET && OAUTH_REDIRECT_URI),
      whatsappConfigured: !!(META_APP_ID && META_APP_SECRET && EMBEDDED_SIGNUP_CONFIG_ID),
      // Per-provider readiness: a provider whose app credentials are absent
      // can never complete OAuth - the UI shows "Requires setup" instead of
      // a Connect button that dead-ends.
      providers: {
        messenger: !!(META_APP_ID && META_APP_SECRET && OAUTH_REDIRECT_URI),
        instagram: !!(INSTAGRAM_APP_ID && INSTAGRAM_OAUTH_REDIRECT_URI),
        gmail: !!(GOOGLE_CLIENT_ID && GOOGLE_OAUTH_REDIRECT_URI),
        outlook: !!(process.env.MICROSOFT_CLIENT_ID && process.env.MICROSOFT_OAUTH_REDIRECT_URI),
        slack: !!(process.env.SLACK_CLIENT_ID && process.env.SLACK_OAUTH_REDIRECT_URI),
        whatsapp: !!(META_APP_ID && META_APP_SECRET && EMBEDDED_SIGNUP_CONFIG_ID),
      },
    },
  });
});

export default router;
