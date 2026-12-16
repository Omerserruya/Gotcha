/**
 * Shopify Live Chat - PUBLIC storefront API.
 *
 * Every request here arrives from a shopper's browser on a merchant's
 * storefront. There is no authentication and there never will be: the
 * trust model is
 *
 *   public channel key  +  verified request Origin  +  signed session
 *
 * and nothing else. In particular the browser never names a tenant, and
 * nothing it says about price, stock, identity or store membership is
 * believed - those are re-resolved server-side against Shopify.
 *
 * Failure responses are deliberately uniform. A disabled channel, a
 * lapsed entitlement, a disconnected store and an unknown key all return
 * the same `unavailable` body: the storefront is not a debugging surface
 * and must not leak billing or configuration state.
 */

import { latestPhase } from "@chatcenter/shared/src/lib/visitor-phase";
import { aiRepliesFor } from "../services/visitor-ai-replies";
import { readUpload, storeVisitorImage, rememberVisitorImage, visitorImageFor, visitorImagesFeature, IMAGE_PLACEHOLDER } from "../services/visitor-image.service";
import { Router, Request, Response, NextFunction } from "express";
import rateLimit from "express-rate-limit";
import crypto from "crypto";
import {
  prisma,
  incomingMessageQueue,
  analyticsQueue,
  publishEvent,
  signVisitorSession,
  verifyVisitorSession,
  newVisitorId,
  normalizeStorefrontContext,
  isOriginAllowed,
  projectVisitorMessage,
  publicUxConfig,
  verifyAppProxySignature,
  loggedInCustomerId,
  signCustomerIdentity,
  verifyCustomerIdentity,
  verifiedCustomerExternalId,
  getShopifyAppIdentity,
  normalizeShopifyShopDomain,
  MAX_VISITOR_MESSAGE_CHARS,
  type VisitorSessionPayload,
  type StorefrontContext,
  type HandoffRecord,
  visitorLocaleOf,
  widgetTextsOf,
  isWidgetLocale,
  handoffMessage, plainHandoffMessage,
  waMeUrl,
  recordHandover, assignSoleMemberOnHandoff } from "@chatcenter/shared";
import { customAppForShop } from "@chatcenter/shared/src/lib/shopify-custom-app";
import { holdShopifyLine, recordCartFailure, settleShopifyResult } from "../services/commerce-measure/cart";
import { sanitizeUntrusted } from "../services/prompt-sanitizer.service";
import {
  resolveForBootstrap,
  loadChannel,
  recordHeartbeat,
  type ShopifyLiveChatChannel,
} from "../services/shopify-live-chat.service";
import { validateCartLine } from "../services/shopify-catalog.service";
import { similarForShopify, similarResponse } from "../services/similar-items.service";
import { handoffTarget, mintHandoffRef, brandOf } from "../services/website-widget.service";
import { translateWidgetTexts } from "../services/widget-text-translation.service";
import { tryEmit } from "../services/notifications-emit";
import { emitInboundMessage } from "@chatcenter/shared/src/lib/notifications/inbound-push";
import { BOT_CLOSE_REOPEN_DAYS, reopenBotClosed } from "@chatcenter/shared/src/lib/bot-idle";
import {
  findLiveInstallation,
  recordInstallationHeartbeat,
  clearStaleUninstalledError,
  isKnownStorefrontOrigin,
} from "../services/shopify-chat-install.service";

const router = Router();

// ─── Rate limiting ───────────────────────────────────────────
//
// Keys are (channel key | visitor, ip). We read them from the body
// before verification on purpose: the limiter's job is to stop floods
// from ever reaching the verification step, not to authorise anything.

function envInt(name: string, fallback: number): number {
  const v = process.env[name];
  if (!v) return fallback;
  const n = parseInt(v, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function limiter(name: string, defaultMax: number, key: (req: Request) => string) {
  return rateLimit({
    windowMs: 60 * 1000,
    max: envInt(`SHOPIFY_CHAT_${name.toUpperCase()}_RPM`, defaultMax),
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => `${name}:${key(req)}:${req.ip}`,
    message: { error: "rate_limited" },
  });
}

const visitorKey = (req: Request) =>
  String((req.body as any)?.sessionToken ?? req.get("x-visitor-token") ?? "").slice(-24);
// Either identifier the storefront can present. Bucketing by shop domain
// matters now that it is the primary key an App Store install sends.
const channelKey = (req: Request) =>
  String((req.body as any)?.publicKey ?? (req.body as any)?.shopDomain ?? "").slice(0, 64);

const bootstrapLimiter = limiter("bootstrap", 20, channelKey);
const conversationLimiter = limiter("conversation", 20, visitorKey);
const messageLimiter = limiter("message", 20, visitorKey);
const similarLimiter = limiter("similar", 10, visitorKey);
const pollLimiter = limiter("poll", 60, visitorKey);
const cartLimiter = limiter("cart", 30, visitorKey);
const eventLimiter = limiter("events", 60, visitorKey);

// ─── CORS ────────────────────────────────────────────────────
//
// The storefront lives on the merchant's own domain, so these responses
// are genuinely cross-origin. We echo the Origin only for a storefront we
// recognise - including on refusals, so the browser can read our
// deliberate "unavailable" body instead of an opaque CORS error. An
// unrecognised origin gets no header at all, and its preflight is refused
// outright rather than handed a list of methods.
//
// None of this is authorization: the per-channel origin allowlist still
// decides who is actually served.

function allowOrigin(res: Response, origin: string | undefined): void {
  if (!origin) return;
  res.setHeader("Access-Control-Allow-Origin", origin);
}

/**
 * `Vary: Origin` on EVERY response, including refusals.
 *
 * These responses genuinely differ by origin, so a shared cache that
 * ignored Origin could hand one merchant's storefront a response minted
 * for another's. It belongs on the refusals too, or the refusal is the
 * thing that gets cached and replayed.
 */
router.use(async (req: Request, res: Response, next: NextFunction) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Vary", "Origin");

  // Take the CORS headers back from the service-wide `cors()` in
  // createServiceApp. That one is written for the GOTCHA dashboard: it
  // pins Access-Control-Allow-Origin to FRONTEND_URL and sets
  // credentials: true. Both are wrong here - this surface answers many
  // merchant origins and carries its session in a body field, never a
  // cookie - and leaving credentials on would also make the header set
  // invalid the moment an origin is echoed.
  res.removeHeader("Access-Control-Allow-Origin");
  res.removeHeader("Access-Control-Allow-Credentials");

  const origin = req.get("origin");
  // Recognised = "belongs to some merchant we have verified". Not
  // authorization: the per-channel origin check still runs on the real
  // request. This only decides whether the browser may READ our answer.
  const recognised = origin ? await isKnownStorefrontOrigin(origin) : false;
  (req as any).__originRecognised = recognised;

  // Set it here, once, so EVERY response carries it - including the 4xx
  // and 5xx paths. A refusal without a CORS header is replaced by the
  // browser with an opaque CORS error, which hides the deliberate,
  // detail-free body we wrote and sends the merchant chasing the wrong
  // fault. The body still says nothing but "unavailable".
  if (recognised) allowOrigin(res, origin);

  if (req.method === "OPTIONS") {
    // A preflight carries no body, so we cannot know which shop this is
    // for. Answer only for origins we recognise; an unrelated site gets a
    // bare 403 rather than a list of the methods it may use.
    if (!recognised) {
      console.warn(`[shopify-chat] preflight refused for unrecognised origin: ${origin ?? "(none)"}`);
      res.status(403).end();
      return;
    }
    allowOrigin(res, origin);
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Visitor-Token");
    res.setHeader("Access-Control-Max-Age", "600");
    // Deliberately no Access-Control-Allow-Credentials: the storefront
    // surface carries its session in a body field, never in a cookie.
    res.status(204).end();
    return;
  }
  next();
});

/**
 * Mirror the storefront heartbeat onto the Chat installation record.
 *
 * Best-effort and fire-and-forget: a merchant whose widget is serving
 * shoppers must never see a page slow down because we were bookkeeping.
 */
async function touchInstallationHeartbeat(shopDomain: string | null | undefined): Promise<void> {
  if (!shopDomain) return;
  const installation = await findLiveInstallation(shopDomain);
  if (!installation) return;
  await recordInstallationHeartbeat(installation.id);
  // A storefront that is serving shoppers is installed (2026-10-09).
  await clearStaleUninstalledError(installation).catch(() => false);
}

/**
 * One shape for every refusal. Callers get no detail; our logs do.
 *
 * The CORS header for a recognised storefront was already set by the
 * middleware above, so a merchant's browser can read this body instead of
 * an opaque CORS error. An unrecognised origin still gets no header.
 */
function unavailable(res: Response, reason: string): void {
  console.warn(`[shopify-chat] refused: ${reason}`);
  res.status(403).json({ error: "unavailable" });
}

// ─── Session helpers ─────────────────────────────────────────

interface VisitorContext {
  session: VisitorSessionPayload;
  channel: ShopifyLiveChatChannel;
}

/**
 * Resolve a signed visitor session AND re-check that the channel is still
 * servable. A session issued yesterday must not keep working after the
 * merchant disables the widget or the entitlement lapses, so the channel
 * state is re-read on every call rather than baked into the token.
 */
async function requireVisitor(req: Request, res: Response): Promise<VisitorContext | null> {
  const token = (req.body as any)?.sessionToken ?? req.get("x-visitor-token");
  const session = verifyVisitorSession(token);
  if (!session) {
    res.status(401).json({ error: "session_expired" });
    return null;
  }
  const channel = await loadChannel(session.tenantId, session.channelAccountId);
  if (!channel || !channel.config.enabled || channel.connectionStatus !== "CONNECTED") {
    unavailable(res, "session channel no longer servable");
    return null;
  }
  if (channel.config.shopDomain !== session.shopDomain) {
    unavailable(res, "session shop domain no longer matches channel");
    return null;
  }
  const origin = req.get("origin");
  const allowed = [
    ...(channel.config.shopDomain ? [`https://${channel.config.shopDomain}`] : []),
    ...channel.config.install.storefrontDomains.map((d) => `https://${d}`),
  ];
  // Same-origin XHR from a Shopify theme may omit Origin on GET; only
  // enforce when the browser sent one.
  if (origin && !isOriginAllowed(origin, allowed)) {
    unavailable(res, "origin not allowed for session");
    return null;
  }
  allowOrigin(res, origin);
  return { session, channel };
}

// ─── POST /bootstrap ─────────────────────────────────────────

router.post("/bootstrap", bootstrapLimiter, async (req: Request, res: Response) => {
  try {
    const origin = req.get("origin");
    const resolution = await resolveForBootstrap({
      // App Store installs identify themselves by shop domain, which the
      // Theme App Embed already knows. `publicKey` stays accepted for the
      // manual/recovery path.
      shopDomain: (req.body as any)?.shopDomain,
      publicKey: (req.body as any)?.publicKey,
      origin,
    });
    if (!resolution.ok) {
      unavailable(res, resolution.denial);
      return;
    }
    allowOrigin(res, origin);

    const { channel, availability, productMessagingEnabled } = resolution;
    const context = normalizeStorefrontContext((req.body as any)?.context);

    // Installation heartbeat. This is what makes "is the App Embed
    // actually live?" an observed fact rather than the merchant's word.
    recordHeartbeat(channel.id, channel.config, {
      themeId: (req.body as any)?.themeId ?? null,
      path: context.path,
    }).catch((err) => console.warn("[shopify-chat] heartbeat failed:", err?.message));
    // The installation carries its own heartbeat so the onboarding wizard
    // can verify activation without loading the whole channel config.
    touchInstallationHeartbeat(channel.config.shopDomain).catch(() => undefined);

    // Reuse the browser's existing visitor id when it presents a valid
    // session for THIS channel; otherwise mint a new anonymous one.
    const existing = verifyVisitorSession((req.body as any)?.sessionToken);
    const visitorId =
      existing && existing.channelAccountId === channel.id ? existing.visitorId : newVisitorId();

    // Identity, if the shopper has one. The token can only have come from
    // /proxy/identity, which only answers a request Shopify signed - so
    // this is the one place a customer id may enter, and it never comes
    // from the request body's own say-so.
    const identity = verifyCustomerIdentity(
      (req.body as any)?.identityToken,
      channel.config.shopDomain!,
    );
    // An existing session that was already identified stays identified
    // across page loads, so the shopper does not lose their thread while
    // browsing.
    const customerId =
      identity?.customerId ??
      (existing && existing.channelAccountId === channel.id ? existing.customerId ?? null : null);

    const sessionToken = signVisitorSession({
      tenantId: channel.tenantId,
      channelAccountId: channel.id,
      visitorId,
      customerId,
      shopDomain: channel.config.shopDomain!,
    });

    // "Continue on WhatsApp" / the WhatsApp kind: only when its number can
    // take it. The number never reaches the storefront.
    const waTarget = channel.config.ux.whatsapp.enabled
      ? await handoffTarget(channel.tenantId, channel.config.ux).catch(() => null)
      : null;
    if (channel.config.ux.kind === "whatsapp" && !waTarget) {
      unavailable(res, "whatsapp kind without a number that can take it");
      return;
    }
    const widget = publicWidgetConfig(channel, availability, productMessagingEnabled);

    res.json({
      data: {
        session: { token: sessionToken },
        availability,
        // Whether we know who this is. A boolean, never the id: the
        // storefront has no use for it and every reason not to hold it.
        identified: !!customerId,
        widget: {
          ...widget,
          // The business's wordmark on the bubble and pop-up (design 7).
          brand: await brandOf(channel.tenantId).catch(() => null),
          // The store chat offers the wa.me link only (W2: "leave your number" is the web chat's).
          features: { ...widget.features, whatsappHandoff: !!waTarget, waHandoffMode: waTarget ? "code" : "off", visitorImages: visitorImagesFeature() },
        },
      },
    });
  } catch (err) {
    console.error("[shopify-chat] bootstrap error:", (err as Error)?.message);
    res.status(500).json({ error: "unavailable" });
  }
});

/**
 * The ONLY channel data a storefront ever receives.
 *
 * Note what is absent: tenant id, channel account id, AI agent id,
 * department id, integration id, Shopify credentials, entitlement state.
 * The public key the widget already has is its whole identity.
 */
function publicWidgetConfig(
  channel: ShopifyLiveChatChannel,
  availability: string,
  productMessagingEnabled: boolean,
) {
  const { appearance, welcome, hours, routing, commerce } = channel.config;
  const offline = availability === "offline";
  return {
    appearance: {
      primaryColor: appearance.primaryColor,
      contrastColor: appearance.contrastColor,
      logoUrl: appearance.logoUrl,
      avatarUrl: appearance.avatarUrl,
      launcherIcon: appearance.launcherIcon,
      launcherPosition: appearance.launcherPosition,
      cornerRadius: appearance.cornerRadius,
      language: appearance.language,
      direction: appearance.direction,
      showPoweredBy: appearance.showPoweredBy,
    },
    welcome: {
      headline: welcome.headline,
      subline: welcome.subline,
      assistantName: welcome.assistantName,
      suggestedQuestions: welcome.suggestedQuestions,
    },
    offline: {
      active: offline,
      message: hours.offlineMessage,
      behavior: hours.offlineBehavior,
      formFields: hours.offlineFormFields,
      consentRequired: channel.config.privacy.requireOfflineConsent,
      consentText: hours.offlineConsentText,
    },
    features: {
      humanHandoff: routing.allowHumanHandoff,
      productMessaging: productMessagingEnabled,
      addToCart: productMessagingEnabled && commerce.addToCartEnabled,
      // "Similar items" on a card (POST /products/similar): only a server that has the route says so.
      similarItems: productMessagingEnabled,
    },
    // Launcher / hero / teaser / sounds / behaviour. Presentation only -
    // publicUxConfig is the boundary that keeps identifiers out of it.
    ux: publicUxConfig(channel.config.ux),
  };
}

// ─── GET /proxy/identity - Shopify vouches for the shopper ───
//
// Reached ONLY through Shopify's App Proxy: the browser calls the
// merchant's own origin (`https://shop.myshopify.com/apps/gotcha-chat/
// identity`) and Shopify forwards it here, appending
// `logged_in_customer_id` and a `signature` made with our app secret.
//
// That is what makes the answer trustworthy. The browser never holds the
// secret, so it cannot manufacture the signature - unlike Liquid's
// `customer.id`, which any shopper can edit before it reaches us.
//
// A logged-out shopper is not an error: the request is still validly
// signed, there is simply no id, and the widget carries on anonymously.
router.get("/proxy/identity", bootstrapLimiter, async (req: Request, res: Response) => {
  try {
    // The unified app signs proxy requests with the CORE secret. There is no
    // second Shopify app and no second secret; see lib/shopify-app-identity.
    // Signed by the app the store installed: its per-merchant custom app when it has one (2026-11-22),
    // else the official app. Never a secret of an app we do not know.
    const { clientSecret } = getShopifyAppIdentity();
    const proxyQuery = req.query as Record<string, string | string[] | undefined>;
    const custom = await customAppForShop(Array.isArray(proxyQuery.shop) ? proxyQuery.shop[0] : proxyQuery.shop).catch(() => null);
    if (![custom?.clientSecret, clientSecret].filter((s): s is string => !!s).some((s) => verifyAppProxySignature(proxyQuery, s))) {
      // Uniform refusal: a bad signature, a missing secret and a replayed
      // request all look the same from the storefront.
      res.status(401).json({ error: "unavailable" });
      return;
    }

    const shopRaw = req.query.shop;
    const shopDomain = normalizeShopifyShopDomain(typeof shopRaw === "string" ? shopRaw : "");
    if (!shopDomain) {
      res.status(401).json({ error: "unavailable" });
      return;
    }

    const customerId = loggedInCustomerId(req.query as Record<string, string | string[] | undefined>);
    if (!customerId) {
      // Signed, valid, and nobody is logged in. Say so plainly.
      res.json({ data: { identified: false } });
      return;
    }

    res.json({
      data: {
        identified: true,
        // Short-lived and encrypted: the browser carries it straight back
        // to /bootstrap and it is worthless anywhere else.
        identityToken: signCustomerIdentity({ shopDomain, customerId }),
      },
    });
  } catch (err) {
    console.error("[shopify-chat] proxy identity error:", (err as Error)?.message);
    res.status(500).json({ error: "unavailable" });
  }
});

// ─── POST /conversation - create or resume ───────────────────

router.post("/conversation", conversationLimiter, async (req: Request, res: Response) => {
  const ctx = await requireVisitor(req, res);
  if (!ctx) return;
  try {
    const { session, channel } = ctx;
    // "New conversation" (2026-10-14): the visitor's open conversation is
    // DETACHED, not closed: it stays open in the inbox for staff, untouched
    // (no conversation:closed, so no closing automations, post-chat or CSAT
    // now; its SLA and idle policy carry on like any conversation the customer
    // walked away from), and a new one starts. Every later lookup takes the
    // newest open conversation, so the visitor is on the new one.
    const fresh = (req.body as any)?.fresh === true;
    let conversation;
    if (fresh) {
      // No note is written on either conversation: a system message on the
      // old one would switch its idle policy off (it acts only when the last
      // message is an agent's), and one on the new one would count as its
      // first inbound message for automations. Both share the visitor's
      // customer key, so staff see them under the same customer.
      conversation = await createConversation(session, channel);
    } else {
      conversation = await findOrCreateConversation(session, channel);
    }
    const messages = await loadVisibleMessages(session.tenantId, conversation.id, channel);
    res.json({
      data: {
        conversationId: conversation.id,
        status: conversation.status,
        handledBy: conversation.handledBy,
        isHandedOver: conversation.isHandedOver,
        // Whether the bot answers here (2026-12-02, shared visitorAiReplies); absent is true.
        aiReplies: await aiRepliesFor(session.tenantId, conversation as any),
        messages,
        // What the bot is doing now, for a widget whose socket is blocked (2026-12-15): or null when no turn runs.
        phase: await latestPhase(conversation.id),
      },
    });
  } catch (err) {
    console.error("[shopify-chat] conversation error:", (err as Error)?.message);
    res.status(500).json({ error: "unavailable" });
  }
});

/**
 * One conversation per visitor per channel, resumed until it closes.
 *
 * Deliberately keyed on the visitor id rather than a tab session: the
 * customer who refreshes, navigates from the product page to the cart,
 * or comes back an hour later expects the same thread - not a new one
 * with a fresh bot greeting.
 */
/**
 * The key a storefront conversation is filed under.
 *
 * A verified Shopify customer gets a namespaced, stable key, so their
 * conversations follow them across browsers and devices and their history
 * and summaries accrue to a person. An anonymous shopper keeps the
 * per-browser visitor id, which is all we honestly know about them.
 *
 * Note what does NOT happen: an anonymous conversation is never adopted
 * into an identity when the shopper later signs in. On a shared device
 * that would hand one person's messages to whoever logs in next.
 */
function conversationKey(session: VisitorSessionPayload): string {
  return session.customerId ? verifiedCustomerExternalId(session.customerId) : session.visitorId;
}

/**
 * `forMessage`: the visitor is writing. A conversation the bot closed (silence, or the visitor ended it) is
 * reopened and carried on, inside BOT_CLOSE_REOPEN_DAYS: the widget was not told of that close and still
 * shows this conversation, and the close message said "write here again any time" (shared lib/bot-idle).
 * Only for a message: opening the widget alone never reopens anything.
 */
async function findOrCreateConversation(
  session: VisitorSessionPayload,
  channel: ShopifyLiveChatChannel,
  forMessage = false,
) {
  const externalId = conversationKey(session);
  const mine = { tenantId: session.tenantId, channel: "SHOPIFY_LIVE_CHAT" as any, customerExternalId: externalId };
  const existing = await prisma.conversation.findFirst({
    where: { ...mine, status: { not: "CLOSED" } },
    orderBy: { createdAt: "desc" },
  });
  if (existing) return existing;
  if (forMessage) {
    const newest = await prisma.conversation.findFirst({ where: mine, orderBy: { createdAt: "desc" }, select: { id: true } });
    if (newest && (await reopenBotClosed(prisma, { tenantId: session.tenantId, conversationId: newest.id, maxDays: BOT_CLOSE_REOPEN_DAYS }))) {
      const reopened = await prisma.conversation.findFirst({ where: { id: newest.id, tenantId: session.tenantId } });
      if (reopened) {
        console.log(`[shopify-chat] reopened after a bot close conv=${reopened.id}`);
        return reopened;
      }
    }
  }
  return createConversation(session, channel);
}

function createConversation(session: VisitorSessionPayload, channel: ShopifyLiveChatChannel) {
  const externalId = conversationKey(session);
  return prisma.conversation.create({
    data: {
      tenantId: session.tenantId,
      channelAccountId: channel.id,
      channel: "SHOPIFY_LIVE_CHAT" as any,
      customerExternalId: externalId,
      // Their actual name needs read_customers, which this app does not
      // hold. "Signed-in" is the honest distinction we can draw today.
      customerName: session.customerId
        ? `Signed-in shopper on ${channel.config.shopDomain}`
        : `Shopper on ${channel.config.shopDomain}`,
      status: "OPEN",
      // Deliberately NOT pre-assigned. The Main Playbook graph routes a
      // new conversation exactly as it does for every other channel.
      //
      // Setting departmentId here was worse than duplication: the worker
      // only routes when `messageCount <= 1 && !conversation.departmentId`,
      // so a channel with a configured department silently skipped
      // routeConversation entirely - the graph never ran, and which
      // behaviour you got depended on whether a merchant had filled in a
      // dropdown on the channel page.
    },
  });
}

// ─── POST /message ───────────────────────────────────────────

router.post("/message", messageLimiter, async (req: Request, res: Response) => {
  const ctx = await requireVisitor(req, res);
  if (!ctx) return;
  try {
    const { session, channel } = ctx;
    // An image (2026-12-02): { mediaUrl, messageType: "image" } from POST /upload, with an optional caption as body.
    const mediaUrl = (req.body as any)?.mediaUrl;
    const withImage = mediaUrl != null && mediaUrl !== "";
    if (withImage && (req.body as any)?.messageType !== "image") {
      res.status(400).json({ error: "messageType must be image" });
      return;
    }
    const raw = typeof (req.body as any)?.body === "string" ? (req.body as any).body : withImage ? "" : (req.body as any)?.body;
    if (typeof raw !== "string" || (!raw.trim() && !withImage)) {
      res.status(400).json({ error: "empty_message" });
      return;
    }
    // Refuse absurd payloads outright rather than paying to normalise
    // them - an oversized body is a flood, not a question.
    if (raw.length > MAX_VISITOR_MESSAGE_CHARS * 4) {
      res.status(413).json({ error: "message_too_large" });
      return;
    }
    const body = raw ? sanitizeUntrusted(raw, { wrap: false, maxLength: MAX_VISITOR_MESSAGE_CHARS }) : "";
    if (!body.trim() && !withImage) {
      res.status(400).json({ error: "empty_message" });
      return;
    }

    const conversation = await findOrCreateConversation(session, channel, true);
    // Only an image this same conversation uploaded: never an outside link or another chat's file.
    const image = withImage ? await visitorImageFor(conversation.id, mediaUrl) : null;
    if (withImage && !image) {
      res.status(400).json({ error: "media_not_yours" });
      return;
    }
    const context = normalizeStorefrontContext((req.body as any)?.context);

    // Client-supplied id makes the send idempotent: a retry after a flaky
    // network collapses onto the same externalMessageId, which the
    // incoming worker already dedupes on. That is what stops a double-tap
    // (or an offline retry) becoming two questions to the AI employee.
    const clientId = normalizeClientId((req.body as any)?.clientId);
    const externalMessageId = `sfychat_${conversation.id}_${clientId}`;

    await incomingMessageQueue.add(
      "process",
      {
        tenantId: session.tenantId,
        channel: "SHOPIFY_LIVE_CHAT",
        channelAccountId: channel.id,
        normalizedMessage: {
          externalMessageId,
          senderId: session.visitorId,
          senderDisplayName: conversation.customerName ?? "Shopper",
          timestamp: new Date().toISOString(),
          contentType: image ? "image" : "text",
          body: image ? body.trim() || IMAGE_PLACEHOLDER : body,
          messageType: image ? "image" : "text",
          ...(image ? { mediaUrl: String(mediaUrl), mimeType: image.mimeType } : {}),
          metadata: { storefront: context },
        },
      },
      { attempts: 3, backoff: { type: "exponential", delay: 1000 } },
    );

    // A shopper's message is the storefront working: same bookkeeping as
    // the bootstrap heartbeat, never in the way of the reply.
    touchInstallationHeartbeat(channel.config.shopDomain).catch(() => undefined);

    trackEvent(session.tenantId, "shopify_chat_message_sent", {
      conversationId: conversation.id,
      pageType: context.pageType,
    });

    // The language the shopper wrote in, for the widget to switch to (W10).
    res.json({ data: { accepted: true, conversationId: conversation.id, clientId, locale: body.trim() ? visitorLocaleOf(body) : null } });
  } catch (err) {
    console.error("[shopify-chat] message error:", (err as Error)?.message);
    res.status(500).json({ error: "unavailable" });
  }
});

function normalizeClientId(raw: unknown): string {
  if (typeof raw === "string" && /^[A-Za-z0-9_-]{6,48}$/.test(raw)) return raw;
  return crypto.randomBytes(8).toString("hex");
}

// ─── POST /upload - a shopper's image (2026-12-02) ───────────
//
// multipart `file`, the session as X-Visitor-Token (or sessionToken), like every route here. JPEG, PNG, WebP or GIF
// (from the bytes), at most visitorImages.maxBytes; metadata removed and stored under a random name by the
// conversation service (visitor-image.service.ts). The url then goes with POST /message { mediaUrl, messageType:
// "image" }, and only this conversation may send it. 413 too_large { max }, 415 unsupported_type, 401 session_expired.

router.post("/upload", messageLimiter, async (req: Request, res: Response) => {
  const ctx = await requireVisitor(req, res);
  if (!ctx) return;
  try {
    if (!String(req.headers["content-type"] ?? "").startsWith("multipart/form-data")) { res.status(400).json({ error: "multipart_required" }); return; }
    const { file, truncated } = await readUpload(req);
    if (truncated) { res.status(413).json({ error: "too_large", max: visitorImagesFeature().maxBytes }); return; }
    if (!file || !file.length) { res.status(400).json({ error: "no_file" }); return; }
    const conversation = await findOrCreateConversation(ctx.session, ctx.channel, true);
    const stored = await storeVisitorImage(file);
    if (!stored.ok) { res.status(stored.status).json({ error: stored.error, ...(stored.max ? { max: stored.max } : {}) }); return; }
    await rememberVisitorImage(conversation.id, stored);
    res.json({ data: { url: stored.url, mediaId: stored.url.split("/").pop(), mimeType: stored.mimeType, byteSize: stored.byteSize } });
  } catch (err) {
    console.error("[shopify-chat] upload error:", (err as Error)?.message);
    res.status(500).json({ error: "unavailable" });
  }
});

// ─── GET /messages - poll / reconnect ────────────────────────

router.get("/messages", pollLimiter, async (req: Request, res: Response) => {
  const ctx = await requireVisitor(req, res);
  if (!ctx) return;
  try {
    const { session, channel } = ctx;
    const conversation = await prisma.conversation.findFirst({
      where: {
        tenantId: session.tenantId,
        channel: "SHOPIFY_LIVE_CHAT" as any,
        customerExternalId: session.visitorId,
        status: { not: "CLOSED" },
      },
      orderBy: { createdAt: "desc" },
    });
    if (!conversation) {
      res.json({ data: { messages: [], conversationId: null } });
      return;
    }
    const after = typeof req.query.after === "string" ? new Date(req.query.after) : null;
    const messages = await loadVisibleMessages(
      session.tenantId,
      conversation.id,
      channel,
      after && !Number.isNaN(after.getTime()) ? after : null,
    );
    res.json({
      data: {
        conversationId: conversation.id,
        status: conversation.status,
        isHandedOver: conversation.isHandedOver,
        aiReplies: await aiRepliesFor(session.tenantId, conversation as any),
        messages,
        // What the bot is doing now, for a widget whose socket is blocked (2026-12-15): or null when no turn runs.
        phase: await latestPhase(conversation.id),
      },
    });
  } catch (err) {
    console.error("[shopify-chat] poll error:", (err as Error)?.message);
    res.status(500).json({ error: "unavailable" });
  }
});

/**
 * Read a page of history and hand every row to the shared visitor
 * projection - the same function the realtime socket path uses, so
 * polling and streaming can never disagree about what is safe to show.
 */
async function loadVisibleMessages(
  tenantId: string,
  conversationId: string,
  channel: ShopifyLiveChatChannel,
  after: Date | null = null,
) {
  const rows = await prisma.message.findMany({
    where: {
      tenantId,
      conversationId,
      ...(after ? { createdAt: { gt: after } } : {}),
      messageType: { not: "system" },
    },
    orderBy: { createdAt: "asc" },
    take: 100,
    select: {
      id: true,
      direction: true,
      body: true,
      messageType: true,
      senderName: true,
      metadata: true,
      mediaUrl: true,
      createdAt: true,
    },
  });

  const projectionContext = {
    assistantName: channel.config.welcome.assistantName,
    shopDomain: channel.config.shopDomain ?? "",
    channelAccountId: channel.id,
    // Signs an image's visitor link (2026-12-02).
    tenantId,
  };
  return rows
    .map((m) => projectVisitorMessage(m, projectionContext))
    .filter((m): m is NonNullable<typeof m> => m !== null);
}

// ─── POST /products/similar ──────────────────────────────────
//
// Similar items from a card (2026-12-03, async parity): { productId } with the
// visitor token. Up to 6 products like it, in stock now, appended to the
// conversation as the bot's carousel and pushed on the socket; returns the
// message as the poll projects it. Nothing like it: { message: null, products: [] }.
// 400 invalid_product, 401 session, 403 product messaging off, 404 product_not_found,
// 429 per visitor (10 a minute).
router.post("/products/similar", similarLimiter, async (req: Request, res: Response) => {
  const ctx = await requireVisitor(req, res);
  if (!ctx) return;
  try {
    const { session, channel } = ctx;
    if (!channel.config.commerce.productMessagingEnabled || !channel.config.shopDomain) {
      res.status(403).json({ error: "product_messaging_disabled" });
      return;
    }
    const conversation = await prisma.conversation.findFirst({
      where: { tenantId: session.tenantId, channel: "SHOPIFY_LIVE_CHAT" as any, customerExternalId: session.visitorId, status: { not: "CLOSED" } },
      orderBy: { createdAt: "desc" },
      select: { id: true },
    });
    if (!conversation) {
      res.status(401).json({ error: "no_conversation" });
      return;
    }
    const r = await similarForShopify({
      tenantId: session.tenantId,
      conversationId: conversation.id,
      channelAccountId: channel.id,
      shopDomain: channel.config.shopDomain,
      productId: (req.body as any)?.productId,
      addToCartEnabled: channel.config.commerce.addToCartEnabled,
      allowUnpublished: channel.config.commerce.allowUnpublishedProducts,
    });
    const out = similarResponse(r, (m) => projectVisitorMessage(m, { assistantName: channel.config.welcome.assistantName, shopDomain: channel.config.shopDomain ?? "", channelAccountId: channel.id, tenantId: session.tenantId }));
    res.status(out.status).json(out.body);
  } catch (err) {
    console.error("[shopify-chat] similar error:", (err as Error)?.message);
    res.status(500).json({ error: "unavailable" });
  }
});

// ─── POST /cart/validate ─────────────────────────────────────

router.post("/cart/validate", cartLimiter, async (req: Request, res: Response) => {
  const ctx = await requireVisitor(req, res);
  if (!ctx) return;
  try {
    const { session, channel } = ctx;
    if (!channel.config.commerce.addToCartEnabled) {
      res.status(403).json({ error: "add_to_cart_disabled" });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const result = await validateCartLine({
      tenantId: session.tenantId,
      // The shop comes from the CHANNEL, never from the request - this is
      // what makes "add a variant from another store" unrepresentable.
      expectedShopDomain: channel.config.shopDomain!,
      productId: String(body.productId ?? ""),
      variantId: String(body.variantId ?? ""),
      quantity: Number(body.quantity ?? 1),
      allowUnpublished: channel.config.commerce.allowUnpublishedProducts,
    });

    // Commerce measurement (commerce-measure/cart.ts): the visitor's open conversation, ids only.
    const cartConv = await prisma.conversation.findFirst({
      where: { tenantId: session.tenantId, channel: "SHOPIFY_LIVE_CHAT" as any, customerExternalId: session.visitorId, status: { not: "CLOSED" } },
      orderBy: { createdAt: "desc" },
      select: { id: true },
    }).catch(() => null);

    if (!result.ok) {
      trackEvent(session.tenantId, "shopify_chat_add_to_cart_failed", { code: result.code });
      res.status(409).json({ error: result.code, message: result.detail });
      void recordCartFailure({ tenantId: session.tenantId, conversationId: cartConv?.id ?? null, channel: "SHOPIFY_LIVE_CHAT", storePlatform: "shopify" }, result.code);
      return;
    }
    void holdShopifyLine(session.tenantId, session.visitorId, {
      conversationId: cartConv?.id ?? null,
      productId: String(body.productId ?? "") || null,
      variantId: result.variantId,
      quantity: result.quantity,
      price: result.price,
      currency: result.currency,
    }).catch((err) => console.warn("[shopify-chat] cart line not held:", (err as Error)?.message));

    trackEvent(session.tenantId, "shopify_chat_add_to_cart_validated", {
      variantId: result.variantId,
    });

    // We return a validated variant id and quantity - the storefront
    // bridge performs the actual cart mutation same-origin against the
    // theme's own /cart/add.js. No Admin credential is involved, and no
    // order is ever created from chat.
    res.json({
      data: {
        variantId: result.variantId,
        quantity: result.quantity,
        price: result.price,
        currency: result.currency,
        title: result.title,
        variantTitle: result.variantTitle,
        productUrl: result.productUrl,
      },
    });
  } catch (err) {
    console.error("[shopify-chat] cart validate error:", (err as Error)?.message);
    res.status(500).json({ error: "unavailable" });
  }
});

// ─── POST /cart/result - report the storefront outcome ───────

router.post("/cart/result", cartLimiter, async (req: Request, res: Response) => {
  const ctx = await requireVisitor(req, res);
  if (!ctx) return;
  const ok = (req.body as any)?.ok === true;
  trackEvent(ctx.session.tenantId, ok ? "shopify_chat_add_to_cart_succeeded" : "shopify_chat_add_to_cart_failed", {
    stage: "storefront",
  });
  void settleShopifyResult(ctx.session.tenantId, ctx.session.visitorId, ok)
    .catch((err) => console.warn("[shopify-chat] cart result not recorded:", (err as Error)?.message));
  res.json({ data: { recorded: true } });
});

// ─── POST /handoff - ask for a human ─────────────────────────

router.post("/handoff", conversationLimiter, async (req: Request, res: Response) => {
  const ctx = await requireVisitor(req, res);
  if (!ctx) return;
  try {
    const { session, channel } = ctx;
    if (!channel.config.routing.allowHumanHandoff) {
      res.status(403).json({ error: "handoff_disabled" });
      return;
    }
    const conversation = await findOrCreateConversation(session, channel);
    await recordHandover({
      tenantId: session.tenantId,
      conversationId: conversation.id,
      to: "human",
      reason: "takeover",
      data: { isHandedOver: true, status: "WAITING" },
    });
    // A workspace of one: the handoff is theirs, not a queue's (sole-member.ts).
    const soleMember = await assignSoleMemberOnHandoff(session.tenantId, conversation.id);
    const handoffMessage = await prisma.message.create({
      data: {
        tenantId: session.tenantId,
        conversationId: conversation.id,
        channel: "SHOPIFY_LIVE_CHAT" as any,
        direction: "INBOUND",
        body: "",
        messageType: "system",
        senderName: "System",
        status: "DELIVERED",
        metadata: { systemEvent: "visitor_requested_human" },
      },
    });
    // The inbox orders by `lastMessageAt`, and this path never set it - so a
    // storefront visitor who asked for a human sorted as though nothing had
    // happened since whichever earlier writer last remembered. Uses the
    // message's own `createdAt`, matching message.service.ts:85 rather than
    // `new Date()`.
    await prisma.conversation.update({
      where: { id: conversation.id },
      data: { lastMessageAt: handoffMessage.createdAt },
    });
    // Routing and agent notification are the existing platform's job -
    // this event is the same one every other channel raises on handoff.
    await publishEvent({
      event: "conversation:updated",
      tenantId: session.tenantId,
      data: { id: conversation.id, isHandedOver: true, ...(soleMember ? { status: "OPEN", assignedAgentId: soleMember } : { status: "WAITING" }), channel: "SHOPIFY_LIVE_CHAT" },
    });
    // The team is told, not only the inbox socket (2026-10-26: a visitor's
    // press reached nobody who was not already looking at the inbox).
    tryEmit({
      type: "conversation.escalated",
      tenantId: session.tenantId,
      data: { reason: "The visitor pressed \"talk to a person\" in the store chat", priority: "high" },
      metadata: { conversationId: conversation.id },
    });
    trackEvent(session.tenantId, "shopify_chat_handoff_requested", { conversationId: conversation.id });
    res.json({ data: { handedOver: true } });
  } catch (err) {
    console.error("[shopify-chat] handoff error:", (err as Error)?.message);
    res.status(500).json({ error: "unavailable" });
  }
});

// ─── POST /whatsapp-start - the WhatsApp kind ────────────────
//
// { sessionToken, text?, locale?, context? } -> { url, ref }. No storefront
// conversation: the shopper's message opens wa.me pre-filled to the
// business number with a code; the code carries the page (product handle,
// re-resolved before anything quotes it) to the WhatsApp side. 404 unless
// the channel is the WhatsApp kind and its number can take it.

router.post("/whatsapp-start", conversationLimiter, async (req: Request, res: Response) => {
  const ctx = await requireVisitor(req, res);
  if (!ctx) return;
  try {
    const { session, channel } = ctx;
    if (channel.config.ux.kind !== "whatsapp") { res.status(404).json({ error: "unavailable" }); return; }
    const target = await handoffTarget(session.tenantId, channel.config.ux);
    if (!target) { res.status(404).json({ error: "unavailable" }); return; }
    const page = normalizeStorefrontContext((req.body as any)?.context);
    const record: HandoffRecord = {
      tenantId: session.tenantId,
      conversationId: null,
      // Only minted for a connected number (below); a typed one has no channel.
      whatsappChannelAccountId: target.channelAccountId ?? "",
      createdAt: new Date().toISOString(),
      context: { pageType: page.pageType, productHandle: page.productHandle, productId: page.productId, path: page.path },
    };
    // A typed number: the link only, no code (nothing would read it).
    const ref = target.channelAccountId ? await mintHandoffRef(record, (n) => crypto.randomBytes(n)) : null;
    if (target.channelAccountId && !ref) { res.status(503).json({ error: "try_again" }); return; }
    const asked = (req.body as any)?.locale;
    const locale = asked === "he" || asked === "en" ? asked : channel.config.appearance.language === "he" ? "he" : "en";
    const raw = (req.body as any)?.text;
    const text = typeof raw === "string" ? sanitizeUntrusted(raw, { wrap: false, maxLength: 500 }).trim() : "";
    const prefilled = ref ? (text ? `${text} (${ref})` : handoffMessage(ref, locale)) : (text || plainHandoffMessage(locale));
    trackEvent(session.tenantId, "shopify_chat_whatsapp_start", {});
    res.json({ data: { url: waMeUrl(target.digits, prefilled), ref } });
  } catch (err) {
    console.error("[shopify-chat] whatsapp-start error:", (err as Error)?.message);
    res.status(500).json({ error: "unavailable" });
  }
});

// ─── POST /texts - the merchant's texts in the shopper's language (W10) ──
//
// { sessionToken, locale: "he" | "en" } -> { locale, texts: { key: text } }:
// only the texts written in another language, translated once per text and
// language (cached). Same keys as /api/embedded-chat/texts.

router.post("/texts", conversationLimiter, async (req: Request, res: Response) => {
  const ctx = await requireVisitor(req, res);
  if (!ctx) return;
  try {
    const locale = (req.body as any)?.locale;
    if (!isWidgetLocale(locale)) { res.status(400).json({ error: "locale must be he or en" }); return; }
    const { session, channel } = ctx;
    const texts = await translateWidgetTexts(session.tenantId, widgetTextsOf(channel.config.ux, channel.config.hours.offlineMessage), locale);
    res.json({ data: { locale, texts } });
  } catch (err) {
    console.error("[shopify-chat] texts error:", (err as Error)?.message);
    res.status(500).json({ error: "unavailable" });
  }
});

// ─── POST /lead - offline contact form ───────────────────────

router.post("/lead", conversationLimiter, async (req: Request, res: Response) => {
  const ctx = await requireVisitor(req, res);
  if (!ctx) return;
  try {
    const { session, channel } = ctx;
    if (channel.config.hours.offlineBehavior !== "form") {
      res.status(403).json({ error: "lead_form_disabled" });
      return;
    }
    if (channel.config.privacy.requireOfflineConsent && (req.body as any)?.consent !== true) {
      res.status(400).json({ error: "consent_required" });
      return;
    }
    const fields = channel.config.hours.offlineFormFields;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const name = fields.includes("name") ? clean(body.name, 80) : "";
    const email = fields.includes("email") ? cleanEmail(body.email) : "";
    const note = fields.includes("message") ? clean(body.message, 1000) : "";
    if (!note && !email) {
      res.status(400).json({ error: "nothing_to_submit" });
      return;
    }

    const conversation = await findOrCreateConversation(session, channel);
    await prisma.conversation.update({
      where: { id: conversation.id },
      data: {
        customerName: name || conversation.customerName,
        status: "WAITING",
        isHandedOver: true,
      },
    });
    // The visitor left their details for a person: in a workspace of one, that person.
    await assignSoleMemberOnHandoff(session.tenantId, conversation.id);
    const offlineMessage = await prisma.message.create({
      data: {
        tenantId: session.tenantId,
        conversationId: conversation.id,
        channel: "SHOPIFY_LIVE_CHAT" as any,
        direction: "INBOUND",
        body: note || "(no message)",
        messageType: "text",
        senderName: name || "Shopper",
        status: "DELIVERED",
        metadata: { source: "offline_form", email: email || null, consent: true },
      },
    });
    // Same reason. The `update` above sets status/isHandedOver and predates the
    // message, so the ordering column is set here from the message itself.
    await prisma.conversation.update({
      where: { id: conversation.id },
      data: { lastMessageAt: offlineMessage.createdAt },
    });
    await publishEvent({
      event: "conversation:updated",
      tenantId: session.tenantId,
      data: { id: conversation.id, status: "WAITING", channel: "SHOPIFY_LIVE_CHAT" },
    });
    // The form is the shopper writing, and it never passes the incoming
    // worker. The update above just handed the chat to the team, so it
    // reaches the assignee's phone, else the team's (never for a sandbox, a
    // test chat or imported history). The row read before that update does
    // not say so yet.
    emitInboundMessage({
      tenantId: session.tenantId,
      conversation: { ...conversation, isHandedOver: true },
      messageId: offlineMessage.id,
      body: note || "(no message)",
      messageType: "text",
      channel: "SHOPIFY_LIVE_CHAT",
      customerName: name || conversation.customerName,
    });
    trackEvent(session.tenantId, "shopify_chat_offline_lead", { conversationId: conversation.id });
    res.json({ data: { submitted: true } });
  } catch (err) {
    console.error("[shopify-chat] lead error:", (err as Error)?.message);
    res.status(500).json({ error: "unavailable" });
  }
});

function clean(raw: unknown, max: number): string {
  if (typeof raw !== "string") return "";
  return sanitizeUntrusted(raw, { wrap: false, maxLength: max }).trim();
}

function cleanEmail(raw: unknown): string {
  const v = clean(raw, 160).toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v) ? v : "";
}

// ─── POST /events - widget analytics ─────────────────────────

const ALLOWED_EVENTS = new Set([
  "widget_opened",
  "widget_closed",
  "conversation_started",
  "suggested_question_clicked",
  "product_shown",
  "product_clicked",
  "variant_selected",
  "add_to_cart_attempted",
  // The add-to-cart nudge (2026-12-09): shown, and tapped. Only pageType and productId are kept, as for every event.
  "cart_nudge_shown",
  "cart_nudge_tapped",
]);

router.post("/events", eventLimiter, async (req: Request, res: Response) => {
  const ctx = await requireVisitor(req, res);
  if (!ctx) return;
  const raw = (req.body as any)?.events;
  const events = Array.isArray(raw) ? raw.slice(0, 20) : [];
  for (const e of events) {
    const name = typeof e?.name === "string" ? e.name : "";
    if (!ALLOWED_EVENTS.has(name)) continue;
    trackEvent(ctx.session.tenantId, `shopify_chat_${name}`, {
      // Only structural facts are kept. No message text, no cart value,
      // no identifiers beyond the product being looked at.
      pageType: typeof e?.pageType === "string" ? e.pageType.slice(0, 20) : null,
      productId: typeof e?.productId === "string" ? e.productId.slice(0, 32) : null,
    });
  }
  res.json({ data: { recorded: events.length } });
});

/**
 * Analytics ride the existing pipeline. Fire-and-forget on purpose: a
 * Redis hiccup must never break a shopper's chat.
 */
function trackEvent(tenantId: string, event: string, data: Record<string, unknown>): void {
  analyticsQueue
    .add(event, { tenantId, event, data, timestamp: new Date().toISOString() })
    .catch(() => {});
}

export default router;
