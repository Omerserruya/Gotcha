import { latestPhase } from "@chatcenter/shared/src/lib/visitor-phase";
import { Router, Request, Response } from "express";
import rateLimit from "express-rate-limit";
import {
  prisma,
  incomingMessageQueue,
  withCrossTenantAccess,
  recordHandover,
  publishEvent,
  normalizeWebchatConfig,
  publicWebchatConfig,
  getRedis,
  BUSINESS_HOURS_KEY,
  parseBusinessHours,
  evaluateBusinessHours, readDurableSetting, normalizeStorefrontContext,
  visitorLocaleOf, widgetTextsOf, isWidgetLocale, projectWooCommerce, wooCartLine,
  HANDOFF_TTL_SECONDS, handoffRefKey, handoffConversationKey, newHandoffRef, handoffMessage, plainHandoffMessage, handoffButtonLabel, waMeUrl,
  type HandoffRecord, type WebchatConfig, visitorSenderName, visitorQuickReplies, visitorAuthor, assignSoleMemberOnHandoff,
  outgoingMessageQueue, normalizeWhatsappPhone, waMeDigits, PHONE_HANDOFF_SOURCE, handoffButtonPayload,
  handoffPendingKey, phoneHandoffLimitKeys, type HandoffPending } from "@chatcenter/shared";
import crypto from "crypto";
import { sanitizeVisitorName, sanitizeUntrusted } from "../services/prompt-sanitizer.service";
import { aiRepliesFor } from "../services/visitor-ai-replies";
import { readUpload, storeVisitorImage, rememberVisitorImage, visitorImageFor, visitorImagesFeature, IMAGE_PLACEHOLDER, visitorBody } from "../services/visitor-image.service";
import { visitorMediaUrl } from "@chatcenter/shared";
import { recordWebchatSeen, hostOf, handoffTarget, mintHandoffRef, connectedWooStore, brandOf, waHandoffModeFor, phoneHandoffTemplate } from "../services/website-widget.service";
import { answeringEmployee } from "../services/widget-assignment.service";
import { continueOnWhatsapp, conversationRef, overLimit } from "../services/whatsapp-continue.service";
import { translateWidgetTexts } from "../services/widget-text-translation.service";
import { executeAdapterTool } from "../services/connectors/integration-framework";
import { listActivePromotions } from "../services/widget-promotions.service";
import { resolveWooCurrency } from "../services/discovery-integration.service";
import { tryEmit } from "../services/notifications-emit";
import { emitInboundMessage } from "@chatcenter/shared/src/lib/notifications/inbound-push";
import { reopenBotClosed } from "@chatcenter/shared/src/lib/bot-idle";
import { isOptedOutOn } from "@chatcenter/shared/src/lib/marketing-optout";
import { offerCrossSellAfterCart } from "../services/woo-chat-turn.service";
import { similarForWebchat, similarResponse } from "../services/similar-items.service";
import { recordCartAdd, recordCartFailure, wooLinePrice } from "../services/commerce-measure/cart";
import { tagLinkForConversation } from "../services/commerce-measure/egress";
import { mintWebchatDraft, draftChannelAccount, createDraftConversation, visitorNameFromOrigin, rememberDraftName, draftName } from "../services/webchat-draft.service";

const router = Router();

/**
 * Rate limiters - applied to the public, unauthenticated embedded-chat
 * surface. The widget is loaded by every visitor on the tenant's site,
 * so the keys are (widgetId, ip) for init and (sessionId, ip) for
 * message/messages. We trust the JSON body for widget/session ids since
 * the routes themselves verify them downstream - the limiter just keeps
 * unbounded floods from reaching the verification step or burning OpenAI
 * tokens via the BullMQ enqueue.
 *
 * Caps are conservative for the public internet but never block a normal
 * conversation:
 *
 *   /bootstrap, /texts, /init
 *             - 60 / min / (route, widgetId, ip), and 1200 / min / (route,
 *               widgetId) as the flood guard
 *   /message  - 20 / min / (sessionId, ip)      - burst-tolerant, denies floods
 *   /messages - 60 / min / (sessionId, ip)      - polling endpoint
 *
 * The init cap was 5 / min / (widgetId, ip), shared by all three routes
 * (2026-10-25). Every page view bootstraps, so one office testing on three
 * devices, or shoppers behind one carrier NAT, used it up in seconds: 28 of
 * 46 bootstraps on the dev Woo store answered 429 and the widget did not
 * draw. A 429 carries `retryAfter` (seconds) in its body, because a
 * cross-origin script cannot read the Retry-After header.
 *
 * Overrides via env: AI_WIDGET_INIT_RPM / AI_WIDGET_INIT_WIDGET_RPM /
 * AI_WIDGET_MESSAGE_RPM / AI_WIDGET_POLL_RPM.
 */
function envInt(name: string, fallback: number): number {
  const v = process.env[name];
  if (!v) return fallback;
  const n = parseInt(v, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** The 429 body, with the wait the widget should honour before retrying. */
function limitedHandler(error: string) {
  return (req: Request, res: Response) => {
    const reset = (req as any).rateLimit?.resetTime as Date | undefined;
    const retryAfter = reset ? Math.max(1, Math.ceil((reset.getTime() - Date.now()) / 1000)) : 60;
    res.setHeader("Retry-After", String(retryAfter));
    res.status(429).json({ error, retryAfter });
  };
}

const initPerVisitor = rateLimit({
  windowMs: 60 * 1000,
  max: envInt("AI_WIDGET_INIT_RPM", 60),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => {
    const wid = String((req.body as any)?.widgetId ?? "");
    return `init:${req.path}:${wid}:${req.ip}`;
  },
  handler: limitedHandler("Too many initialisation attempts. Please slow down."),
});

const initPerWidget = rateLimit({
  windowMs: 60 * 1000,
  max: envInt("AI_WIDGET_INIT_WIDGET_RPM", 1200),
  standardHeaders: false,
  legacyHeaders: false,
  keyGenerator: (req) => `initw:${req.path}:${String((req.body as any)?.widgetId ?? "")}`,
  handler: limitedHandler("Too many initialisation attempts. Please slow down."),
});

// Per visitor first: a request one address is refused never counts toward
// the widget's shared cap, so a single flooding address cannot spend it.
const initLimiter = [initPerVisitor, initPerWidget];

const messageLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: envInt("AI_WIDGET_MESSAGE_RPM", 20),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => {
    const sid = String((req.body as any)?.sessionId ?? "");
    return `msg:${sid}:${req.ip}`;
  },
  message: { error: "Too many messages. Please slow down." },
});

const similarLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: envInt("AI_WIDGET_SIMILAR_RPM", 10),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `similar:${String((req.body as any)?.sessionId ?? "")}:${req.ip}`,
  message: { error: "rate_limited" },
});

const pollLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: envInt("AI_WIDGET_POLL_RPM", 60),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => {
    const sid = String(req.params.sessionId ?? "");
    return `poll:${sid}:${req.ip}`;
  },
  message: { error: "Too many polls. Please slow down." },
});

/**
 * Hard caps applied before anything else - defends against 100KB
 * customer messages that would balloon the prompt + bill OpenAI.
 */
const MAX_BODY_LENGTH = envInt("AI_WIDGET_MAX_BODY_CHARS", 4000);
const MAX_VISITOR_NAME = 32;
const MAX_PAGE_URL = 512;

// POST /api/embedded-chat/init - Initialize a chat session (public, no auth)
/**
 * POST /bootstrap - everything the widget needs before it draws anything.
 *
 * This exists so a widget that no longer belongs to anyone draws NOTHING.
 * Previously the script painted its launcher unconditionally and only
 * called the server when a visitor opened it; delete the channel and the
 * customer's site kept a chat button that opened onto silence. Asking
 * first means a deleted widget simply is not there.
 *
 * The refusal is uniform on purpose. A deleted widget, a disabled one and
 * an id that never existed all answer the same way: a public endpoint on
 * someone else's website is not a place to explain our internal state.
 *
 * And it answers 200 with an empty body rather than 404. "Render nothing"
 * is a legitimate answer to "what should I render", not a failure - and a
 * 404 puts a red line in the console of a tenant's own website that no
 * amount of handling in the script can suppress. It also stops the status
 * code from confirming whether a given widget id exists.
 */
router.post("/bootstrap", initLimiter, async (req: Request, res: Response) => {
  try {
    const widgetId = String((req.body as any)?.widgetId ?? "").trim();
    if (!widgetId || widgetId.length > 128) {
      res.json({ data: {} });
      return;
    }

    // Public and anonymous: the caller has no tenant context, and the
    // widget id is globally unique by design, so this lookup must be
    // cross-tenant. Everything after it is scoped to the row we found.
    const account = await withCrossTenantAccess(async () =>
      prisma.channelAccount.findFirst({
        where: {
          externalId: widgetId,
          channel: "WEBCHAT",
          connectionStatus: { in: ["CONNECTED", "PENDING"] },
        },
      }),
    );

    if (!account) {
      res.json({ data: {} });
      return;
    }

    // The first real load IS the installation verification.
    if (account.connectionStatus === "PENDING") {
      await withCrossTenantAccess(async () =>
        prisma.channelAccount.update({
          where: { id: account.id },
          data: { connectionStatus: "CONNECTED", connectedAt: new Date(), lastError: null },
        }),
      ).catch(() => undefined);
    }

    // Last seen + host for Install (throttled to hourly inside).
    void withCrossTenantAccess(async () =>
      recordWebchatSeen(account.id, hostOf(req.headers.origin, req.headers.referer)),
    ).catch(() => undefined);

    const config = normalizeWebchatConfig(account.credentials);

    // The tenant's own opening hours - the same ones the AI employee and
    // the storefront widget read. One business, one schedule.
    let offline = false;
    try {
      const hours = parseBusinessHours(await readDurableSetting(account.tenantId, "businessHours"));
      offline = !evaluateBusinessHours(hours).open;
    } catch {
      // Config store unreachable → answer as open. A widget that says
      // "we are closed" because Redis blinked is worse than one that
      // answers out of hours.
      offline = false;
    }

    const widget = await withHandoff(account.tenantId, config, offline);
    // The WhatsApp kind whose number cannot take the conversation: there is
    // nothing to draw (the same uniform "render nothing" as above).
    if (!widget) {
      res.json({ data: {} });
      return;
    }
    res.json({
      data: {
        availability: offline ? "offline" : "online",
        widget,
      },
    });
  } catch (err) {
    console.error("Embedded chat bootstrap error:", (err as Error)?.message);
    res.status(500).json({ error: "unavailable" });
  }
});

/**
 * The visitor's proof that a web chat conversation is theirs: the session
 * token /init returned (the conversation's customerExternalId, random). Every
 * read and write after /init must present it; a conversation id alone (it
 * shows up in URLs and logs) is never enough, and only a WEBCHAT conversation
 * qualifies. Anything else is a plain 404: no hint that the id exists.
 */
/**
 * The public config plus "Continue on WhatsApp": the button shows only when
 * the merchant turned it on AND its number can take it (connected, phone
 * known). The number itself never reaches the page.
 */
/**
 * The language the widget opens in (2026-10-25): the merchant's choice, else
 * the business's own (Tenant.defaultLocale), never the page's. A theme left at
 * lang="en-US" opened a Hebrew shop's widget in English. The customer's first
 * message still switches it to the language they wrote in (W10).
 */
async function openingLanguage(tenantId: string, config: WebchatConfig): Promise<"he" | "en"> {
  const chosen = config.appearance.language;
  if (chosen === "he" || chosen === "en") return chosen;
  const tenant = await withCrossTenantAccess(async () =>
    prisma.tenant.findUnique({ where: { id: tenantId }, select: { defaultLocale: true } }),
  ).catch(() => null);
  return /^he/i.test(String(tenant?.defaultLocale ?? "")) ? "he" : "en";
}

async function withHandoff(tenantId: string, config: WebchatConfig, offline = false) {
  // Products and promotions only while the store they come from is connected (W9).
  const wantsStore = config.commerce.productMessagingEnabled || config.commerce.promotions.couponIds.length > 0;
  const storeConnected = wantsStore
    ? !!(await withCrossTenantAccess(() => connectedWooStore(tenantId)).catch(() => null))
    : false;
  const base = publicWebchatConfig(config, { offline, storeConnected });
  // The coupons the merchant chose, live right now (W9 phase d). None chosen, none shown.
  const promotions = storeConnected && config.commerce.promotions.couponIds.length
    ? await withCrossTenantAccess(() => listActivePromotions(tenantId, config.commerce.promotions.couponIds)).catch(() => [])
    : [];
  // A fixed-amount coupon needs the store's currency to read "₪20 off":
  // the store's own (cached on the connection), never guessed. Null if unknown.
  const promotionCurrency = promotions.length
    ? (await withCrossTenantAccess(() => resolveWooCurrency(tenantId)).catch(() => ({ currency: undefined }))).currency ?? null
    : null;
  // The WhatsApp handoff and which form it takes (W2): "phone", "code" (the wa.me link) or "off".
  const { mode: waHandoffMode, target } = await withCrossTenantAccess(() => waHandoffModeFor(tenantId, config.ux))
    .catch(() => ({ mode: "off" as const, target: null }));
  const lang = await openingLanguage(tenantId, config);
  if (config.ux.kind === "whatsapp" && !target) return null;
  // The business's wordmark on the bubble and pop-up (design 7).
  const brand = await withCrossTenantAccess(() => brandOf(tenantId)).catch(() => null);
  // The header's name (nameSource "employee"): the employee the automation
  // routes this web chat to, so changing who answers changes the name. When
  // the route names no one (conditions, a team), the typed name stays.
  const employeeName = config.nameSource === "employee"
    ? (await withCrossTenantAccess(() => answeringEmployee(tenantId, "WEBCHAT")).catch(() => null))?.employee?.name?.trim() || null
    : null;
  const assistantName = employeeName ?? base.welcome.assistantName;
  return {
    ...base,
    appearance: { ...base.appearance, language: lang },
    welcome: { ...base.welcome, assistantName },
    ux: { ...base.ux, welcome: { ...base.ux.welcome, assistantName } },
    nameSource: employeeName ? "employee" : "custom",
    brand,
    promotions: promotions.map(({ id: _id, ...p }) => ({ ...p, currency: promotionCurrency })),
    // visitorImages (2026-12-02): the widget shows its attach button only when this is here.
    // waNudge (2026-12-02): offer WhatsApp once after N visitor messages; only where the button itself shows, and only
    // when the business set it (absent is off).
    features: {
      ...base.features, whatsappHandoff: !!target, waHandoffMode, visitorImages: visitorImagesFeature(),
      // similarItems (2026-12-03): "similar items" on a card (POST /products/similar); only a server with the route says so.
      similarItems: !!base.features.productMessaging,
      ...(target && waHandoffMode !== "off" && config.ux.whatsapp.nudgeAfterTurns ? { waNudge: { afterTurns: config.ux.whatsapp.nudgeAfterTurns } } : {}),
    },
    ...(target ? { whatsapp: { label: handoffButtonLabel(lang) } } : {}),
  };
}

async function visitorConversation(conversationId: string, token: unknown) {
  if (typeof token !== "string" || !token || !conversationId) return null;
  const c = await prisma.conversation.findUnique({
    where: { id: conversationId },
    select: {
      id: true, tenantId: true, channel: true, channelAccountId: true, customerExternalId: true, customerName: true,
      // Who owns it, for message.inbound (a customer message written here
      // rather than by the incoming worker).
      assignedAgentId: true, handledBy: true, isHandedOver: true, departmentId: true, isTest: true, origin: true,
      status: true,
      // Who answers, for aiReplies (2026-12-02).
      assignedAiAgentId: true, chatbotNodeId: true, automationRunId: true,
    },
  });
  if (!c || c.channel !== "WEBCHAT" || !c.customerExternalId) return null;
  const a = Buffer.from(String(c.customerExternalId));
  const b = Buffer.from(token);
  return a.length === b.length && crypto.timingSafeEqual(a, b) ? c : null;
}

/** Reopen a conversation the bot closed, for silence or because the customer ended it (shared lib/bot-idle). */
async function reopenAfterBotIdle(conversationId: string, tenantId: string): Promise<boolean> {
  const reopened = await reopenBotClosed(prisma, { tenantId, conversationId });
  if (reopened) console.log(`[embedded-chat] reopened after a bot close conv=${conversationId}`);
  return reopened;
}

/**
 * The visitor's conversation, created now when (id, token) is a draft /init
 * minted (the first message, "talk to a person", "continue on WhatsApp").
 * Opening the widget alone never writes a conversation.
 */
async function visitorConversationOrCreate(conversationId: string, token: unknown, req: Request) {
  const found = await visitorConversation(conversationId, token);
  if (found) return found;
  const channelAccountId = draftChannelAccount(conversationId, token);
  if (!channelAccountId) return null;
  // The name the visitor gave at /init (sanitized there), else none.
  const given = await draftName(conversationId);
  const made = await withCrossTenantAccess(() => createDraftConversation(prisma, {
    id: conversationId, token: String(token), channelAccountId,
    customerName: given ?? visitorNameFromOrigin(req.get("origin")),
  }));
  return made ? visitorConversation(conversationId, token) : null;
}

/**
 * POST /handoff { sessionId, sessionToken } -> { handedOver: true }
 * The widget's "talk to a person" button (2026-10-26). It had no route here:
 * the site adapter answered it locally with an empty success, so the visitor
 * saw "handed over" and nobody was told. Mirrors Shopify Live Chat's POST
 * /handoff, and also tells the team (conversation.escalated), which a waiting
 * conversation alone does not. 403 unless the merchant turned the button on
 * (opt-in: unset is off); 404 on a wrong session. The employee's own
 * escalate_to_human is a different path.
 */
router.post("/handoff", messageLimiter, async (req: Request, res: Response) => {
  try {
    const conv = await withCrossTenantAccess(() => visitorConversationOrCreate(String(req.body?.sessionId ?? ""), req.body?.sessionToken, req));
    if (!conv || !conv.channelAccountId) { res.status(404).json({ error: "unavailable" }); return; }
    const account = await withCrossTenantAccess(() => prisma.channelAccount.findFirst({
      where: { id: conv.channelAccountId!, tenantId: conv.tenantId, channel: "WEBCHAT" },
      select: { credentials: true },
    }));
    if (!account) { res.status(404).json({ error: "unavailable" }); return; }
    if (!normalizeWebchatConfig(account.credentials).behaviour.allowHumanHandoff) {
      res.status(403).json({ error: "handoff_disabled" });
      return;
    }
    await recordHandover({
      tenantId: conv.tenantId,
      conversationId: conv.id,
      to: "human",
      reason: "takeover",
      data: { isHandedOver: true, status: "WAITING" },
    });
    // A workspace of one: the handoff is theirs, not a queue's (sole-member.ts).
    const soleMember = await withCrossTenantAccess(() => assignSoleMemberOnHandoff(conv.tenantId, conv.id));
    const marker = await withCrossTenantAccess(() => prisma.message.create({
      data: {
        tenantId: conv.tenantId,
        conversationId: conv.id,
        channel: "WEBCHAT" as any,
        direction: "INBOUND",
        body: "",
        messageType: "system",
        senderName: "System",
        status: "DELIVERED",
        metadata: { systemEvent: "visitor_requested_human" },
      },
    }));
    // The inbox sorts by lastMessageAt (the same reason as Shopify's route).
    await withCrossTenantAccess(() => prisma.conversation.updateMany({
      where: { id: conv.id, tenantId: conv.tenantId },
      data: { lastMessageAt: marker.createdAt },
    }));
    await publishEvent({
      event: "conversation:updated",
      tenantId: conv.tenantId,
      data: { id: conv.id, isHandedOver: true, ...(soleMember ? { status: "OPEN", assignedAgentId: soleMember } : { status: "WAITING" }), channel: "WEBCHAT" },
    });
    tryEmit({
      type: "conversation.escalated",
      tenantId: conv.tenantId,
      data: { reason: "The visitor pressed \"talk to a person\" in the website chat", priority: "high" },
      metadata: { conversationId: conv.id },
    });
    res.json({ data: { handedOver: true } });
  } catch (err) {
    console.error("[embedded-chat] handoff error:", (err as Error)?.message);
    res.status(500).json({ error: "unavailable" });
  }
});

/** Keep the visitor's own words in the website chat, with no website reply (the answer comes on WhatsApp). */
async function recordVisitorText(conv: any, raw: unknown, source: string): Promise<string> {
  const text = typeof raw === "string" ? sanitizeUntrusted(raw, { wrap: false, maxLength: 500 }).trim() : "";
  if (!text) return "";
  const written = await withCrossTenantAccess(() => prisma.message.create({
    data: {
      tenantId: conv.tenantId, conversationId: conv.id, channel: "WEBCHAT", direction: "INBOUND",
      body: text, messageType: "text", status: "DELIVERED", senderName: conv.customerName || null, // no English placeholder (2026-12-14)
      metadata: { source },
    },
  }));
  // Never through the incoming worker, so it announces itself (the rule lives in shared).
  emitInboundMessage({ tenantId: conv.tenantId, conversation: conv, messageId: written.id, body: text, messageType: "text", channel: "WEBCHAT" });
  return text;
}

/** The consent line as the widget showed it: kept with the send, cut at 300 characters. */
const CONSENT_MAX = 300;

/**
 * POST /whatsapp-phone-handoff { sessionId, sessionToken, phone, consent: true, consentText, locale?, text? }
 *   -> 200 { data: { sent: true } }
 * "Continue on WhatsApp? Enter your phone" (W2, 2026-11-22). The business's connected WhatsApp number
 * sends the visitor its approved template, from its own WABA (Meta bills the business), carrying this
 * conversation's code in the button, so the reply joins the same thread (W1). Only while the widget's
 * mode is "phone" (waHandoffModeFor: connected, template approved, no payment failure).
 *   400 invalid_phone | consent_required
 *   409 not_available { data: { url, ref } }: the widget falls back to the wa.me link (the mode is not
 *       "phone" now, or the visitor's number opted out of WhatsApp messages from this business)
 *   429 rate_limited: one per visitor number per business number a day, two per web chat a day, five
 *       per address an hour, 200 per business a day
 *   404 unavailable: no such visitor chat, or no WhatsApp handoff at all
 * No WhatsApp conversation is opened here: the template's row waits with no conversation and joins the
 * one the visitor's answer opens (incoming-worker).
 */
router.post("/whatsapp-phone-handoff", messageLimiter, async (req: Request, res: Response) => {
  try {
    const conv = await withCrossTenantAccess(() => visitorConversationOrCreate(String(req.body?.sessionId ?? ""), req.body?.sessionToken, req));
    if (!conv || !conv.channelAccountId) { res.status(404).json({ error: "unavailable" }); return; }
    const account = await withCrossTenantAccess(() => prisma.channelAccount.findFirst({
      where: { id: conv.channelAccountId!, tenantId: conv.tenantId, channel: "WEBCHAT" },
      select: { credentials: true },
    }));
    if (!account) { res.status(404).json({ error: "unavailable" }); return; }
    const config = normalizeWebchatConfig(account.credentials);
    const { mode, target } = await withCrossTenantAccess(() => waHandoffModeFor(conv.tenantId, config.ux));
    if (!target || !target.channelAccountId) { res.status(404).json({ error: "unavailable" }); return; }

    const consentText = typeof req.body?.consentText === "string" ? req.body.consentText.trim().slice(0, CONSENT_MAX) : "";
    if (req.body?.consent !== true || !consentText) { res.status(400).json({ error: "consent_required" }); return; }
    const digits = waMeDigits(normalizeWhatsappPhone(req.body?.phone));
    if (!digits) { res.status(400).json({ error: "invalid_phone" }); return; }

    const asked = req.body?.locale;
    const locale = asked === "he" || asked === "en" ? asked : await openingLanguage(conv.tenantId, config);
    // The one send (whatsapp-continue.service), shared with automations and the AI employee (2026-11-27).
    const r = await continueOnWhatsapp({ conv, config, mode: "phone", phone: req.body?.phone, consent: { text: consentText, source: "widget" }, locale, ip: String(req.ip ?? "-") });
    if (r.outcome === "try_again") { res.status(503).json({ error: "try_again" }); return; }
    if (r.outcome === "no_number") { res.status(404).json({ error: "unavailable" }); return; }
    if (r.outcome === "rate_limited") { res.status(429).json({ error: "rate_limited" }); return; }
    if (r.outcome === "invalid_phone") { res.status(400).json({ error: "invalid_phone" }); return; }
    if (r.outcome === "link") { res.status(409).json({ error: "not_available", data: { url: r.url, ref: r.ref } }); return; }
    if (r.outcome !== "sent") { res.status(500).json({ error: "unavailable" }); return; }
    await recordVisitorText(conv, req.body?.text, PHONE_HANDOFF_SOURCE);
    res.json({ data: { sent: true } });
  } catch (err) {
    console.error("Embedded chat whatsapp-phone-handoff error:", (err as Error)?.message);
    res.status(500).json({ error: "unavailable" });
  }
});

/**
 * POST /whatsapp-handoff { sessionId, sessionToken, locale?, text? } -> { url, ref }
 * "Continue on WhatsApp": a short code tied to this visitor's conversation,
 * and the wa.me link with the message that carries it. The same conversation
 * gets the same code (a second click does not orphan the first). 404 when the
 * button should not be there (off, number unavailable) or the token is wrong.
 *
 * `text` is the WhatsApp look's "write here and we continue on WhatsApp": the
 * visitor's own words. They are kept in the website chat (the WhatsApp side
 * reads it as context) WITHOUT a website reply, since the answer comes on
 * WhatsApp, and they open WhatsApp pre-filled, followed by the code.
 */
router.post("/whatsapp-handoff", messageLimiter, async (req: Request, res: Response) => {
  try {
    const conv = await withCrossTenantAccess(() => visitorConversationOrCreate(String(req.body?.sessionId ?? ""), req.body?.sessionToken, req));
    if (!conv || !conv.channelAccountId) { res.status(404).json({ error: "unavailable" }); return; }
    const account = await withCrossTenantAccess(() => prisma.channelAccount.findFirst({
      where: { id: conv.channelAccountId!, tenantId: conv.tenantId, channel: "WEBCHAT" },
      select: { credentials: true },
    }));
    if (!account) { res.status(404).json({ error: "unavailable" }); return; }
    const config = normalizeWebchatConfig(account.credentials);
    const target = await withCrossTenantAccess(() => handoffTarget(conv.tenantId, config.ux));
    if (!target) { res.status(404).json({ error: "unavailable" }); return; }

    // A typed number (no channel behind it): the link only. A code would ask
    // the customer to carry something nobody will ever read.
    const ref = target.channelAccountId ? await conversationRef(conv, target.channelAccountId) : null;
    if (target.channelAccountId && !ref) { res.status(503).json({ error: "try_again" }); return; }
    const asked = req.body?.locale;
    const locale = asked === "he" || asked === "en" ? asked : await openingLanguage(conv.tenantId, config);
    // Recorded, not queued: no website answer to a question asked on WhatsApp.
    const text = await recordVisitorText(conv, req.body?.text, "whatsapp_handoff");
    const prefilled = ref ? (text ? `${text} (${ref})` : handoffMessage(ref, locale)) : (text || plainHandoffMessage(locale));
    res.json({ data: { url: waMeUrl(target.digits, prefilled), ref } });
  } catch (err) {
    console.error("Embedded chat whatsapp-handoff error:", (err as Error)?.message);
    res.status(500).json({ error: "unavailable" });
  }
});

/**
 * POST /whatsapp-start { widgetId, text?, locale?, context? } -> { url, ref }
 * The WhatsApp kind of widget (no on-site chat): the visitor's message opens
 * wa.me pre-filled to the business number, followed by a code. No website
 * conversation is created; the code carries the page they were on
 * (`context`: pageType, productHandle, path - a lookup key, re-resolved
 * before anything quotes it), and the WhatsApp side reads it as context.
 * 404 unless the widget is the WhatsApp kind and its number can take it.
 */
router.post("/whatsapp-start", messageLimiter, async (req: Request, res: Response) => {
  try {
    const widgetId = String(req.body?.widgetId ?? "").trim();
    if (!widgetId || widgetId.length > 128) { res.status(404).json({ error: "unavailable" }); return; }
    // Public: the widget id is the only identity, as in /bootstrap.
    const account = await withCrossTenantAccess(() => prisma.channelAccount.findFirst({
      where: { externalId: widgetId, channel: "WEBCHAT", connectionStatus: { in: ["CONNECTED", "PENDING"] } },
      select: { tenantId: true, credentials: true },
    }));
    if (!account) { res.status(404).json({ error: "unavailable" }); return; }
    const config = normalizeWebchatConfig(account.credentials);
    if (config.ux.kind !== "whatsapp") { res.status(404).json({ error: "unavailable" }); return; }
    const target = await withCrossTenantAccess(() => handoffTarget(account.tenantId, config.ux));
    if (!target) { res.status(404).json({ error: "unavailable" }); return; }

    const ctx = normalizeStorefrontContext(req.body?.context);
    const record: HandoffRecord = {
      tenantId: account.tenantId,
      conversationId: null,
      // Only minted for a connected number (below); a typed one has no channel.
      whatsappChannelAccountId: target.channelAccountId ?? "",
      createdAt: new Date().toISOString(),
      context: { pageType: ctx.pageType, productHandle: ctx.productHandle, productId: ctx.productId, path: ctx.path },
    };
    // A typed number: the link only, no code (nothing would read it).
    const ref = target.channelAccountId ? await mintHandoffRef(record, (n) => crypto.randomBytes(n)) : null;
    if (target.channelAccountId && !ref) { res.status(503).json({ error: "try_again" }); return; }
    const asked = req.body?.locale;
    const locale = asked === "he" || asked === "en" ? asked : await openingLanguage(account.tenantId, config);
    const text = typeof req.body?.text === "string" ? sanitizeUntrusted(req.body.text, { wrap: false, maxLength: 500 }).trim() : "";
    const prefilled = ref ? (text ? `${text} (${ref})` : handoffMessage(ref, locale)) : (text || plainHandoffMessage(locale));
    res.json({ data: { url: waMeUrl(target.digits, prefilled), ref } });
  } catch (err) {
    console.error("Embedded chat whatsapp-start error:", (err as Error)?.message);
    res.status(500).json({ error: "unavailable" });
  }
});

/**
 * POST /texts { widgetId, locale: "he" | "en" } -> { locale, texts: { key: text } }
 * The merchant's widget texts in the visitor's language (W10): only the ones
 * written in another language, translated once per text and language
 * (cached). Keys: welcome.title, welcome.subtitle,
 * welcome.suggestedQuestions.<i>, launcher.label, proactive.title,
 * proactive.message, proactive.actionLabel, offline.message. An unknown
 * widget answers empty, like /bootstrap.
 */
router.post("/texts", initLimiter, async (req: Request, res: Response) => {
  try {
    const widgetId = String(req.body?.widgetId ?? "").trim();
    const locale = req.body?.locale;
    if (!isWidgetLocale(locale)) { res.status(400).json({ error: "locale must be he or en" }); return; }
    if (!widgetId || widgetId.length > 128) { res.json({ data: { locale, texts: {} } }); return; }
    const account = await withCrossTenantAccess(() => prisma.channelAccount.findFirst({
      where: { externalId: widgetId, channel: "WEBCHAT", connectionStatus: { in: ["CONNECTED", "PENDING"] } },
      select: { tenantId: true, credentials: true },
    }));
    if (!account) { res.json({ data: { locale, texts: {} } }); return; }
    const config = normalizeWebchatConfig(account.credentials);
    const texts = await translateWidgetTexts(account.tenantId, widgetTextsOf(config.ux, config.offline.message), locale);
    res.json({ data: { locale, texts } });
  } catch (err) {
    console.error("Embedded chat texts error:", (err as Error)?.message);
    res.status(500).json({ error: "unavailable" });
  }
});

/**
 * POST /cart/validate { sessionId, sessionToken, productId, variantId?, quantity? }
 *   -> { cartUrl, productId, variantId, quantity }
 * Add to cart from a product card (W9 phase c). The line is checked against
 * the store's own answer (published, for sale, in stock, the variation is
 * this product's), never the browser's word, and answered as the store's own
 * `?add-to-cart=` link: following it adds the line to the visitor's cart on
 * the store. No order is created. Refusals: 404 (session / product),
 * 403 cart_disabled (switch off or store not connected), 422 with the reason.
 */
router.post("/cart/validate", messageLimiter, async (req: Request, res: Response) => {
  try {
    const conv = await withCrossTenantAccess(() => visitorConversation(String(req.body?.sessionId ?? ""), req.body?.sessionToken));
    if (!conv || !conv.channelAccountId) { res.status(404).json({ error: "unavailable" }); return; }
    const account = await withCrossTenantAccess(() => prisma.channelAccount.findFirst({
      where: { id: conv.channelAccountId!, tenantId: conv.tenantId, channel: "WEBCHAT" },
      select: { credentials: true },
    }));
    if (!account) { res.status(404).json({ error: "unavailable" }); return; }
    const config = normalizeWebchatConfig(account.credentials);
    const store = config.commerce.addToCartEnabled
      ? await withCrossTenantAccess(() => connectedWooStore(conv.tenantId)).catch(() => null)
      : null;
    if (!store) { res.status(403).json({ error: "cart_disabled" }); return; }

    const productId = String(req.body?.productId ?? "").trim();
    const variantId = req.body?.variantId == null || req.body.variantId === "" ? null : String(req.body.variantId).trim();
    if (!/^\d{1,12}$/.test(productId) || (variantId !== null && !/^\d{1,12}$/.test(variantId))) {
      res.status(400).json({ error: "productId and variantId are the store's numeric ids" });
      return;
    }
    const got = await withCrossTenantAccess(() => executeAdapterTool({ tenantId: conv.tenantId, toolFunctionName: "woocommerce.get_product", args: { product_id: productId }, accessScope: "internal" }));
    const cartCtx = { tenantId: conv.tenantId, conversationId: conv.id, channel: "WEBCHAT", storePlatform: "woocommerce" as const };
    if (!got.ok) { res.status(404).json({ error: "product_not_found" }); void withCrossTenantAccess(() => recordCartFailure(cartCtx, "product_not_found")); return; }
    const product: any = got.result;
    let variation: any = null;
    if (product?.type === "variable" && variantId) {
      const v = await withCrossTenantAccess(() => executeAdapterTool({ tenantId: conv.tenantId, toolFunctionName: "woocommerce.list_product_variations", args: { product_id: productId, per_page: 100 }, accessScope: "internal" }));
      variation = v.ok && Array.isArray(v.result) ? (v.result as any[]).find((x) => String(x?.id) === variantId) ?? null : null;
    }
    const line = wooCartLine({ storeUrl: store.storeUrl, product, variation, variantId, quantity: req.body?.quantity });
    if (!line.ok) { res.status(422).json({ error: line.reason }); void withCrossTenantAccess(() => recordCartFailure(cartCtx, line.reason)); return; }
    const { ok: _ok, ...data } = line;
    // The store link carries our tracking (commerce-measure); the add is the link handed out (cart.ts).
    data.cartUrl = await withCrossTenantAccess(() => tagLinkForConversation(conv.tenantId, conv.id, "WEBCHAT", data.cartUrl));
    res.json({ data });
    // The shopper chose this product: the store's add-ons, once (2a ii). After
    // the answer, never in its way.
    withCrossTenantAccess(() => offerCrossSellAfterCart({ tenantId: conv.tenantId, conversationId: conv.id, productId }))
      .then((r) => console.log(`[embedded-chat][cross-sell] add_to_cart anchor=${productId} ${r} conv=${conv.id}`))
      .catch((err) => console.error(`[embedded-chat][cross-sell] failed conv=${conv.id}:`, (err as Error)?.message));
    // The add is the store link handed out (commerce-measure/cart.ts), recorded off the response path.
    void withCrossTenantAccess(async () => {
      const c = await resolveWooCurrency(conv.tenantId).catch(() => ({ currency: undefined }));
      await recordCartAdd(cartCtx, { productId: data.productId, variantId: data.variantId, quantity: data.quantity, unitPrice: wooLinePrice(product, variation), currency: c.currency ?? null });
    }).catch(() => undefined);
  } catch (err) {
    console.error("Embedded chat cart validate error:", (err as Error)?.message);
    res.status(500).json({ error: "unavailable" });
  }
});

/**
 * POST /products/similar { sessionId, sessionToken, productId } (2026-12-03, async parity)
 *   -> { data: { message } } | { data: { message: null, products: [] } }
 * Up to 6 products like the card's, in stock now, appended to the conversation as the bot's carousel and pushed on
 * the socket (similar-items.service). 400 invalid_product, 401 session, 403 product messaging off or no store,
 * 404 product_not_found, 429 per visitor (10 a minute).
 */
router.post("/products/similar", similarLimiter, async (req: Request, res: Response) => {
  try {
    const conv = await withCrossTenantAccess(() => visitorConversation(String(req.body?.sessionId ?? ""), req.body?.sessionToken));
    if (!conv || !conv.channelAccountId) { res.status(401).json({ error: "session_expired" }); return; }
    const account = await withCrossTenantAccess(() => prisma.channelAccount.findFirst({
      where: { id: conv.channelAccountId!, tenantId: conv.tenantId, channel: "WEBCHAT" },
      select: { credentials: true },
    }));
    if (!account) { res.status(401).json({ error: "session_expired" }); return; }
    const config = normalizeWebchatConfig(account.credentials);
    if (!config.commerce.productMessagingEnabled) { res.status(403).json({ error: "product_messaging_disabled" }); return; }
    const lastInbound = await withCrossTenantAccess(() => prisma.message.findFirst({
      where: { tenantId: conv.tenantId, conversationId: conv.id, direction: "INBOUND" }, orderBy: { createdAt: "desc" }, select: { body: true },
    })).catch(() => null);
    const language = config.appearance.language;
    const lang = visitorLocaleOf(lastInbound?.body) ?? (language === "auto" ? null : language);
    const r = await withCrossTenantAccess(() => similarForWebchat({
      tenantId: conv.tenantId, conversationId: conv.id, channelAccountId: conv.channelAccountId!, productId: req.body?.productId,
      addToCartEnabled: config.commerce.addToCartEnabled, lang,
    }));
    const store = r.status === "sent" ? await withCrossTenantAccess(() => connectedWooStore(conv.tenantId)).catch(() => null) : null;
    const out = similarResponse(r, (m) => ({
      id: m.id, direction: m.direction, body: m.body, createdAt: m.createdAt, messageType: m.messageType,
      senderName: visitorSenderName(m.senderName),
      ...visitorAuthor({ direction: m.direction, senderName: m.senderName }, undefined),
      commerce: projectWooCommerce(m.metadata, { storeUrl: store?.storeUrl ?? null, channelAccountId: conv.channelAccountId ?? "" }),
    }));
    res.status(out.status).json(out.body);
  } catch (err) {
    console.error("Embedded chat similar error:", (err as Error)?.message);
    res.status(500).json({ error: "unavailable" });
  }
});

/**
 * A visitor id the client sent, when it is as strong as one /init mints
 * (128 bits: 32+ hex). The widget's own `v_<time><Math.random>` is not.
 */
function strongClientId(v: unknown): string | null {
  return typeof v === "string" && /^(?:visitor_)?[0-9a-f]{32,128}$/i.test(v) ? v : null;
}

router.post("/init", initLimiter, async (req: Request, res: Response) => {
  try {
    // `sessionToken` resumes a visitor's conversation (the token /init gave
    // them); `sessionId` is the older name for the same thing.
    const { widgetId, visitorId, visitorName, pageUrl } = req.body;
    const sessionId = req.body.sessionToken || req.body.sessionId;

    if (!widgetId || typeof widgetId !== "string") {
      res.status(400).json({ error: "widgetId is required" });
      return;
    }

    // Find the channel account for this widget. Widget init is public - the
    // anonymous caller has no tenant context yet, and widgetId is globally
    // unique by design, so this lookup MUST be cross-tenant. We then derive
    // tenantId from the channel account and scope everything downstream to it.
    const channelAccount = await withCrossTenantAccess(
      async () =>
        await prisma.channelAccount.findFirst({
          // PENDING = created in Settings but never seen on a real site yet.
          // The first successful widget init IS the installation verification:
          // we accept it and flip the account to CONNECTED below. ERROR /
          // DISCONNECTED widgets stay rejected.
          where: { externalId: widgetId, channel: "WEBCHAT", connectionStatus: { in: ["CONNECTED", "PENDING"] } },
        }),
    );

    if (!channelAccount) {
      res.status(404).json({ error: "Widget not found or not active" });
      return;
    }

    if (channelAccount.connectionStatus === "PENDING") {
      await withCrossTenantAccess(async () =>
        prisma.channelAccount.update({
          where: { id: channelAccount.id },
          data: { connectionStatus: "CONNECTED", connectedAt: new Date(), lastError: null },
        }),
      ).catch(() => { /* verification flip is best-effort; chat still works */ });
    }

    // Both ids are minted at 128 bits. The token IS the conversation's secret
    // (it was `sess_<ms>_<8 hex>`, 32 random bits), and a visitor id the client
    // chose is kept only when it is as strong as one we mint (2026-10-09).
    const finalVisitorId = strongClientId(visitorId) ?? `visitor_${crypto.randomBytes(16).toString("hex")}`;
    const clientToken = typeof sessionId === "string" && sessionId ? sessionId : null;

    // Find conversation for THIS session first (tab-level isolation)
    // The token is stored as customerExternalId so each tab gets its own conversation.
    // Resume only this widget's own conversation. A token a live visitor already
    // holds resumes whatever its shape.
    let conversation = clientToken
      ? await prisma.conversation.findFirst({
          where: {
            tenantId: channelAccount.tenantId,
            channelAccountId: channelAccount.id,
            channel: "WEBCHAT",
            customerExternalId: clientToken,
            status: { in: ["OPEN", "WAITING"] },
          },
          orderBy: { updatedAt: "desc" },
        })
      : null;

    // If no session-specific conversation, find by visitor (returning user in
    // new tab), on this widget only: it was workspace-wide, so another widget's
    // token sent as a visitor id resumed that widget's conversation.
    if (!conversation) {
      conversation = await prisma.conversation.findFirst({
        where: {
          tenantId: channelAccount.tenantId,
          channelAccountId: channelAccount.id,
          customerExternalId: finalVisitorId,
          channel: "WEBCHAT",
          status: { in: ["OPEN", "WAITING"] },
        },
        orderBy: { updatedAt: "desc" },
      });
    }

    // Nothing to resume: a draft, nothing written. The conversation is created
    // by the visitor's first message under this same id (webchat-draft).
    const draft = conversation ? null : mintWebchatDraft(channelAccount.id);
    if (draft) {
      await rememberDraftName(draft.id, sanitizeVisitorName(visitorName) || null);
      res.json({ data: { sessionId: draft.id, visitorId: finalVisitorId, sessionToken: draft.token, isHandedOver: false } });
      return;
    }

    if (!conversation) {
      // Generate a readable visitor name. Anonymous input - sanitize and
      // cap length so this string can never carry prompt-injection into
      // the bot turn that will later quote `conversation.customerName`.
      // A name only when the visitor gave one (sanitized, capped: it can be quoted into the bot turn). No English
      // placeholder: a nameless visitor is labelled by the screen, in the reader's language (2026-12-14).
      const displayName: string | null = sanitizeVisitorName(visitorName) || null;

      conversation = await prisma.conversation.create({
        data: {
          tenantId: channelAccount.tenantId,
          channelAccountId: channelAccount.id,
          channel: "WEBCHAT",
          // A new conversation's token is always ours, never the client's choice.
          customerExternalId: `sess_${crypto.randomBytes(16).toString("hex")}`,
          customerName: displayName,
          status: "OPEN",
        },
      });
    }

    res.json({
      data: {
        sessionId: conversation.id,
        visitorId: finalVisitorId,
        // The token for THIS conversation (what it was created or found with).
        sessionToken: conversation.customerExternalId,
        // Handed to a person (2026-11-28, Teva): a widget that resumes after the bot's hand-over shows no typing dots.
        isHandedOver: conversation.isHandedOver === true,
        // Whether the bot answers here (2026-12-02): false, the widget shows no typing dots after her message.
        aiReplies: await aiRepliesFor(conversation.tenantId, conversation as any),
        // tenantId used to be returned here. A visitor's browser has no
        // use for it and every reason not to hold it.
      },
    });
  } catch (err) {
    console.error("Embedded chat init error:", (err as Error)?.message);
    res.status(500).json({ error: "Failed to initialize chat" });
  }
});

// POST /api/embedded-chat/message - Send a message (public)
/**
 * POST /upload (multipart: file, sessionId, sessionToken) -> { url, mediaId, mimeType, byteSize } (2026-12-02)
 * A visitor's image: JPEG, PNG, WebP or GIF (read from the bytes), at most visitorImages.maxBytes, its metadata
 * removed and stored under a random name by the conversation service (visitor-image.service.ts). The url is then sent
 * with POST /message { mediaUrl, messageType: "image" }, and only this conversation may send it.
 * 413 too_large { max }, 415 unsupported_type, 404 session, 429 (the message limiter).
 */
router.post("/upload", messageLimiter, async (req: Request, res: Response) => {
  try {
    if (!String(req.headers["content-type"] ?? "").startsWith("multipart/form-data")) { res.status(400).json({ error: "multipart_required" }); return; }
    const { file, truncated, fields } = await readUpload(req);
    if (truncated) { res.status(413).json({ error: "too_large", max: visitorImagesFeature().maxBytes }); return; }
    const conversation = await visitorConversationOrCreate(String(fields.sessionId ?? ""), fields.sessionToken, req);
    if (!conversation) { res.status(404).json({ error: "session" }); return; }
    if (!file || !file.length) { res.status(400).json({ error: "no_file" }); return; }
    const stored = await storeVisitorImage(file);
    if (!stored.ok) { res.status(stored.status).json({ error: stored.error, ...(stored.max ? { max: stored.max } : {}) }); return; }
    await rememberVisitorImage(conversation.id, stored);
    res.json({ data: { url: stored.url, mediaId: stored.url.split("/").pop(), mimeType: stored.mimeType, byteSize: stored.byteSize } });
  } catch (err) {
    console.error("Embedded chat upload error:", (err as Error)?.message);
    res.status(500).json({ error: "unavailable" });
  }
});

router.post("/message", messageLimiter, async (req: Request, res: Response) => {
  try {
    const { sessionId, visitorId, sessionToken } = req.body;
    // An image (2026-12-02): { mediaUrl, messageType: "image" } from POST /upload, with an optional caption as body.
    const mediaUrl = req.body?.mediaUrl;
    const withImage = mediaUrl != null && mediaUrl !== "";
    const body = typeof req.body?.body === "string" ? req.body.body : withImage ? "" : req.body?.body;

    if (!sessionId || typeof sessionId !== "string" || typeof body !== "string" || (!body && !withImage)) {
      res.status(400).json({ error: "sessionId and body are required" });
      return;
    }
    if (withImage && req.body?.messageType !== "image") {
      res.status(400).json({ error: "messageType must be image" });
      return;
    }

    // Hard length cap before anything reaches the queue or the model.
    // The sanitizer further normalises (control chars, RTL, role markers).
    if (body.length > MAX_BODY_LENGTH * 4) {
      // Reject extremely oversized payloads outright (>16k chars). Don't
      // even sanitize - refuse to allocate the work.
      res.status(413).json({ error: "Message too large" });
      return;
    }
    const safeBody = body ? sanitizeUntrusted(body, { wrap: false, maxLength: MAX_BODY_LENGTH }) : "";
    if (!safeBody.trim() && !withImage) {
      res.status(400).json({ error: "body is empty after normalisation" });
      return;
    }

    const conversation = await visitorConversationOrCreate(sessionId, sessionToken, req);
    if (!conversation) {
      res.status(404).json({ error: "Session not found" });
      return;
    }
    // Only an image this same conversation uploaded: never an outside link or another chat's file.
    const image = withImage ? await visitorImageFor(conversation.id, mediaUrl) : null;
    if (withImage && !image) {
      res.status(400).json({ error: "media_not_yours" });
      return;
    }
    // Closed for silence by the bot-idle rule ("write again and we'll carry on
    // where we left off"): the visitor's next message reopens it. The widget
    // keeps polling this id; a fresh conversation would hold the reply where
    // the widget never looks. A conversation closed any other way is left as is.
    if (conversation.status === "CLOSED") await reopenAfterBotIdle(conversation.id, conversation.tenantId);

    const externalMessageId = `widget_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;

    // Enqueue to the incoming message pipeline so webchat goes through
    // the same routing rules, AI agent processing, and department assignment
    // as all other channels (WhatsApp, Instagram, Email, etc.)
    await incomingMessageQueue.add(
      "process",
      {
        tenantId: conversation.tenantId,
        channel: "WEBCHAT",
        channelAccountId: conversation.channelAccountId || "",
        normalizedMessage: {
          externalMessageId,
          senderId: conversation.customerExternalId || visitorId || "visitor",
          // No English placeholder: a nameless visitor stays nameless (the worker keeps null; 2026-12-14).
          senderDisplayName: conversation.customerName || undefined,
          timestamp: new Date().toISOString(),
          contentType: image ? "image" : "text",
          body: image ? safeBody.trim() || IMAGE_PLACEHOLDER : safeBody,
          messageType: image ? "image" : "text",
          ...(image ? { mediaUrl: String(mediaUrl), mimeType: image.mimeType } : {}),
          // The page the visitor wrote from (W9: the product they are looking
          // at on a store's site). Lookup keys only, re-resolved before use.
          ...(req.body?.context ? { metadata: { storefront: normalizeStorefrontContext(req.body.context) } } : {}),
        },
      },
      { attempts: 3, backoff: { type: "exponential", delay: 1000 } }
    );

    // The language the visitor wrote in (null when too short to tell): the
    // widget switches its strings to it and asks POST /texts for the
    // merchant's texts in it (W10).
    res.json({ data: { messageId: externalMessageId, locale: safeBody.trim() ? visitorLocaleOf(safeBody) : null } });
  } catch (err) {
    console.error("Embedded chat message error:", (err as Error)?.message);
    res.status(500).json({ error: "Failed to send message" });
  }
});

// GET /api/embedded-chat/messages/:sessionId - Get messages for a session (public)
router.get("/messages/:sessionId", pollLimiter, async (req: Request, res: Response) => {
  try {
    const sessionId = String(req.params.sessionId ?? "");
    const after = req.query.after as string | undefined;

    const conversation = await visitorConversation(sessionId, req.query.token);
    if (!conversation) {
      res.status(404).json({ error: "Session not found" });
      return;
    }

    // ⚠ A system row (a handoff divider, an assignment) is the team's, with no
    //   text for a shopper: the widget drew it as an empty bubble of theirs.
    //   The socket relay already skips them; the poll now does too.
    const where: any = { tenantId: conversation.tenantId, conversationId: sessionId, messageType: { not: "system" } };
    if (after) {
      where.createdAt = { gt: new Date(after) };
    }

    const messages = await prisma.message.findMany({
      where,
      orderBy: { createdAt: "asc" },
      take: 100,
      select: {
        id: true,
        direction: true,
        body: true,
        senderName: true,
        createdAt: true,
        metadata: true,
        messageType: true,
        mediaUrl: true,
      },
    });

    // Product cards (W9): projected for the visitor, only when they are this
    // widget's and the store they came from is still the connected one. The
    // stored metadata itself never leaves.
    const anyCards = messages.some((m) => (m.metadata as any)?.commerce);
    const store = anyCards
      ? await withCrossTenantAccess(() => connectedWooStore(conversation.tenantId)).catch(() => null)
      : null;
    // The people who replied from the inbox, by their own name (the rows carry
    // their email): the widget labels a person's reply and closes its
    // "connecting you" banner on it.
    const emails = [...new Set(messages.map((m) => m.senderName ?? "").filter((s) => s.includes("@")))];
    const staff = emails.length
      ? await prisma.user.findMany({
          where: { tenantId: conversation.tenantId, email: { in: emails } },
          select: { email: true, name: true },
        })
      : [];
    const staffName = new Map(staff.map((u) => [u.email, u.name]));
    res.json({
      data: messages.map(({ metadata, senderName, mediaUrl, ...m }) => ({
        ...m,
        // An image, both ways (2026-12-02): a short-lived signed path for this message, never the stored one.
        ...(mediaUrl ? { mediaUrl: visitorMediaUrl({ id: m.id, mediaUrl }, conversation.tenantId) ?? undefined, body: visitorBody(m.body, true) } : {}),
        // A person's first name only, never their email.
        senderName: visitorSenderName(senderName),
        ...visitorAuthor({ direction: m.direction, senderName }, staffName.get(senderName ?? "")),
        commerce: projectWooCommerce(metadata, { storeUrl: store?.storeUrl ?? null, channelAccountId: conversation.channelAccountId ?? "" }),
        // Options to tap after the bot's narrowing question (shared visitorQuickReplies): absent when none.
        ...visitorQuickReplies(m.direction, metadata),
      })),
      // The conversation's state beside the list (data stays the array older widgets read): handed to a person, the
      // widget stops its typing dots (2026-11-28, Teva: a bot hand-over left them on).
      // aiReplies (2026-12-02): whether the bot answers her messages here (shared visitorAiReplies); absent is true.
      conversation: { isHandedOver: (conversation as any).isHandedOver === true, aiReplies: await aiRepliesFor(conversation.tenantId, conversation as any) },
      // What the bot is doing now, for a widget whose socket is blocked (2026-12-15): { turnId, phase, seq, at }, or
      // null when no turn runs. Beside data (data stays the array older widgets read), like conversation.
      phase: await latestPhase(sessionId),
    });
  } catch (err) {
    console.error("Embedded chat messages error:", (err as Error)?.message);
    res.status(500).json({ error: "Failed to get messages" });
  }
});

export default router;
