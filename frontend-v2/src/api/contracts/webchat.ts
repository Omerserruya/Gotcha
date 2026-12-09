import { z } from 'zod';

/**
 * The web chat widget's settings - `GET/PUT /api/channels/webchat/:id/settings`,
 * Backend's `WebchatConfig` (packages/shared webchat-widget.ts), normalised
 * on the way in and out.
 *
 * Only what 13g-13j edit is named. A PUT may send part of an object: the
 * route merges it into what is stored (`normalizeWebchatConfig(incoming,
 * current)`), so a field this screen does not draw is never reset by it.
 */
/** 13g-13j, one page with a tab each (`?tab=`). */
/**
 * The opening questions the widget shows (Omer, 02.12: four for The Amazonas):
 * the server keeps at most this many, each cut at MAX_STARTER_CHARS
 * (packages/shared normalizeWelcome: `.slice(0, 4)`, `text(q, 80)`).
 */
export const MAX_STARTERS = 4;
export const MAX_STARTER_CHARS = 80;

export const WEBCHAT_TABS = ['appearance', 'conversation', 'behaviour', 'install'] as const;
export type WebchatTab = (typeof WEBCHAT_TABS)[number];

export const WEBCHAT_LANGUAGES = ['auto', 'he', 'en'] as const;

/** Stage B's two customer-side looks (website-widget-v1 §1). */
export const WIDGET_LOOKS = ['gotcha', 'whatsapp'] as const;
export type WidgetLook = (typeof WIDGET_LOOKS)[number];

/**
 * W1 (Omer, 2026-10-14; Backend 2a2ab2af): what the widget IS - a chat on the
 * site with an AI employee, or a WhatsApp widget that starts the
 * conversation on WhatsApp (no chat on the site). The look follows it.
 */
export const WIDGET_KINDS = ['chat', 'whatsapp'] as const;

/** How "Continue on WhatsApp" continues (Backend ecf1d715d). */
export const WHATSAPP_MODES = ['button', 'phone', 'both'] as const;
export type WhatsappMode = (typeof WHATSAPP_MODES)[number];
/** The server's range for the nudge (Backend 381551a32): 1 to 20 messages. */
export const MAX_NUDGE_TURNS = 20;
const NO_WHATSAPP = {
  enabled: false,
  channelAccountId: null,
  phone: null,
  phoneHandoff: false,
  mode: null,
  nudgeAfterTurns: null,
};
export type WidgetKind = (typeof WIDGET_KINDS)[number];
export type WebchatLanguage = (typeof WEBCHAT_LANGUAGES)[number];

/** 13i's "When to show": right away, 5s, 15s, 30s - a time-on-page delay. */
/** "Right away" is one second (design 7; Omer, 2026-10-14) - the page has drawn first. */
export const POPUP_DELAYS = [1, 5, 15, 30] as const;

/** 13g's six palette colours (design 6), then any hex. */
export const PALETTE = ['#121212', '#3A3833', '#C96A4B', '#4F7A2E', '#3E5C99', '#6B5BD2'] as const;

const url = z.string().nullable().catch(null).default(null);

/**
 * Where the launcher sits (Omer, 2026-11-24): px from the chosen side and from
 * the bottom, on a computer and on a phone. Unset is design 7's 22px; the
 * route clamps to 0-200.
 */
export const LAUNCHER_PLACE = { default: 22, max: 200 } as const;
export const LAUNCHER_PLACE_KEYS = [
  'offsetSide',
  'offsetBottom',
  'mobileOffsetSide',
  'mobileOffsetBottom',
] as const;
export type LauncherPlaceKey = (typeof LAUNCHER_PLACE_KEYS)[number];

/**
 * The launcher's size (Omer, 08.12): three choices, in px. Medium is the
 * design's own 56 and saves `null` (never chosen), so a later design change
 * reaches it. Unset is 56 - and so is a stored 48, the old default every save
 * used to write (Backend's prod count: no merchant chose it). Any other stored
 * number (the old editor's 44-96 slider) is drawn as stored.
 */
export const LAUNCHER_SIZES = [
  ['small', 50],
  ['medium', null],
  ['large', 64],
] as const;
export const LAUNCHER_SIZE = { default: 56, oldDefault: 48, min: 44, max: 96 } as const;

/** The px the widget draws: the same rule as gotcha-site.js `__gotchaLauncherSize`. */
export function launcherSize(launcher: { readonly size?: number | null }): number {
  const n = launcher.size;
  if (n == null || !Number.isFinite(n) || Math.round(n) === LAUNCHER_SIZE.oldDefault) {
    return LAUNCHER_SIZE.default;
  }
  return Math.max(LAUNCHER_SIZE.min, Math.min(LAUNCHER_SIZE.max, Math.round(n)));
}

const placePx = z
  .number()
  .int()
  .min(0)
  .max(LAUNCHER_PLACE.max)
  .catch(LAUNCHER_PLACE.default)
  .default(LAUNCHER_PLACE.default);

/** At most this many coupons show on the widget (the server keeps the first five). */
export const MAX_PROMOTION_COUPONS = 5;

/**
 * No commerce block (or one that is not an object): what the server resolves
 * for a widget that never set it. Product cards are on by default (Omer,
 * 2026-11-24; shared defaultWebchatConfig); add to cart and add-ons stay off.
 */
const NO_COMMERCE = {
  productMessagingEnabled: true,
  addToCartEnabled: false,
  suggestComplementary: false,
  promotions: { couponIds: [] as string[] },
};

export const webchatConfigSchema = z.object({
  displayName: z.string().catch(''),
  /**
   * Backend 330b0461: where the widget's header name comes from - the AI
   * employee that answers the web chat, or `ux.welcome.assistantName`. Absent
   * or unknown reads as `custom`: an existing widget keeps its typed name.
   */
  nameSource: z.enum(['employee', 'custom']).catch('custom').default('custom'),
  appearance: z.object({
    primaryColor: z.string().catch('#121212'),
    logoUrl: url,
    language: z.enum(WEBCHAT_LANGUAGES).catch('auto'),
    showPoweredBy: z.boolean().catch(true),
  }),
  ux: z.object({
    welcome: z.object({
      /** The welcome's first line; the WhatsApp widget's greeting bubble (W1). */
      title: z.string().catch('').default(''),
      assistantName: z.string().catch(''),
      suggestedQuestions: z.array(z.string()).catch([]),
    }),
    launcher: z.object({
      position: z.enum(['left', 'right']).catch('right'),
      /**
       * The side on a phone (08.12), kept as stored: a widget placed by hand
       * (Alea's) must not be moved by a save. Absent: the computer's side, as
       * the save used to force. Read it through `phoneSide`.
       */
      mobilePosition: z.enum(['left', 'right']).optional().catch(undefined),
      /**
       * As stored: `null` never chosen, absent an older server. Optional and
       * not defaulted, so a save sends it back only when there is one to send
       * (an omitted size keeps the stored value). Read it through `launcherSize`.
       */
      size: z.number().nullable().optional().catch(undefined),
      offsetSide: placePx,
      offsetBottom: placePx,
      mobileOffsetSide: placePx,
      mobileOffsetBottom: placePx,
    }),
    hero: z.object({
      mediaType: z.string().catch('none'),
      mediaUrl: url,
    }),
    proactive: z.object({
      enabled: z.boolean().catch(false),
      trigger: z.string().catch('time_on_page'),
      delaySeconds: z.number().nonnegative().catch(15),
      message: z.string().catch(''),
    }),
    /** Stage B: the customer-side panel style. Absent (stage A) or unknown: GOTCHA's. */
    look: z.enum(WIDGET_LOOKS).catch('gotcha').default('gotcha'),
    /** W1: chat (the default, and anything unknown) or WhatsApp. */
    kind: z.enum(WIDGET_KINDS).catch('chat').default('chat'),
    /**
     * Stage B: "Continue on WhatsApp" - on, and the number it continues on: a
     * connected one (`channelAccountId`), else one typed in (`phone`, Omer
     * 2026-11-02 - a workspace with no WhatsApp channel can still use the
     * WhatsApp widget). Both may be stored: a connected one wins, the typed
     * one is the fallback (Backend). `phone` as the route keeps it, "+<digits>".
     */
    whatsapp: z
      .object({
        enabled: z.boolean().catch(false),
        channelAccountId: z.string().nullable().catch(null),
        phone: z.string().nullable().catch(null).default(null),
        /**
         * "Continue on WhatsApp? Leave your number" (Backend W2, 2026-11-22):
         * counts only with `enabled` and a CONNECTED `channelAccountId` - a
         * typed phone can never send in the business's name.
         */
        phoneHandoff: z.boolean().catch(false).default(false),
        /**
         * How the visitor continues (Backend ecf1d715d, Omer 02.12): the
         * button that opens WhatsApp, the leave-your-number box, or both.
         * `null`: never chosen - `phoneHandoff` decides, as before. The
         * server serves "phone"/"both" only when the number is ready at
         * Meta, and the button until then.
         */
        mode: z.enum(WHATSAPP_MODES).nullable().catch(null).default(null),
        /**
         * "Offer to continue on WhatsApp after N messages" (Backend
         * 381551a32): 1 to 20, `null` (absent) is off. The server reads
         * anything else as off, and so does this.
         */
        nudgeAfterTurns: z
          .number()
          .int()
          .min(1)
          .max(MAX_NUDGE_TURNS)
          .nullable()
          .catch(null)
          .default(null),
      })
      .catch(NO_WHATSAPP)
      .default(NO_WHATSAPP),
    /**
     * Night item 5 (Backend 9f8cea75e): a short message from the widget when a visitor adds a
     * product to the cart, once per product. Shopify and WooCommerce stores only. Off by default;
     * absent (an older server) is off.
     */
    cartNudge: z
      .object({ enabled: z.boolean().catch(false) })
      .catch({ enabled: false })
      .default({ enabled: false }),
  }),
  /**
   * ★ W9 (Backend 7eb3810a, 2db313bb): products from the connected WooCommerce
   * store, add to cart, and the coupons chosen to show (at most 5). Product
   * cards are on unless the widget turned them off (Omer, 2026-11-24); add to
   * cart is off by default, and the server keeps it off while cards are off.
   */
  commerce: z
    .object({
      productMessagingEnabled: z.boolean().catch(true),
      addToCartEnabled: z.boolean().catch(false),
      /**
       * Backend f7c36959: after the customer chose a product, the AI may show
       * add-ons as ordinary product cards (the store's cross-sells and upsells,
       * else in-stock items of the same category). Needs product cards: the
       * server keeps it off while they are off. Absent: off.
       */
      suggestComplementary: z.boolean().catch(false).default(false),
      promotions: z
        .object({ couponIds: z.array(z.string()).catch([]) })
        .catch({ couponIds: [] })
        .default({ couponIds: [] }),
    })
    .catch(NO_COMMERCE)
    .default(NO_COMMERCE),
  /**
   * The widget's "Talk to a person" link (Omer, 2026-10-26): opt-in. Kept
   * as read - absent or unreadable is `undefined`, never filled in - and
   * shown on only when `=== true` (legacy's `!== false` showed it on and
   * saved true on the first save).
   */
  handoff: z
    .object({ allowHumanHandoff: z.boolean().optional().catch(undefined) })
    .catch({})
    .default({}),
});
export type WebchatConfig = z.infer<typeof webchatConfigSchema>;

/* Strict envelope: an unreadable answer is "couldn't read", never a default widget. */
export const webchatSettingsSchema = z.object({ data: webchatConfigSchema });

/** The launcher's side on a phone: its own when set, else the computer's. */
export function phoneSide(launcher: {
  readonly position: 'left' | 'right';
  readonly mobilePosition?: 'left' | 'right' | undefined;
}): 'left' | 'right' {
  return launcher.mobilePosition ?? launcher.position;
}

/** The body a change sends - every edited field, merged server-side into the rest. */
export function bodyOfConfig(config: WebchatConfig) {
  const color = config.appearance.primaryColor;
  const cover = config.ux.hero.mediaUrl?.trim() || null;
  return {
    displayName: config.displayName,
    appearance: {
      primaryColor: color,
      logoUrl: config.appearance.logoUrl?.trim() || null,
      language: config.appearance.language,
      // No showPoweredBy (W8): always on; the route refuses false (403 POWERED_BY_LOCKED).
    },
    ux: {
      welcome: {
        title: config.ux.welcome.title,
        assistantName: config.ux.welcome.assistantName,
        suggestedQuestions: config.ux.welcome.suggestedQuestions
          .map((q) => q.trim())
          .filter(Boolean),
      },
      // The launcher wears the main colour too. On a phone, its own side, else the computer's.
      launcher: {
        position: config.ux.launcher.position,
        mobilePosition: phoneSide(config.ux.launcher),
        offsetSide: config.ux.launcher.offsetSide,
        offsetBottom: config.ux.launcher.offsetBottom,
        mobileOffsetSide: config.ux.launcher.mobileOffsetSide,
        mobileOffsetBottom: config.ux.launcher.mobileOffsetBottom,
        // As stored or as chosen; never invented (an absent one keeps the server's).
        ...(config.ux.launcher.size === undefined ? {} : { size: config.ux.launcher.size }),
        backgroundColor: color,
      },
      hero: { mediaType: cover ? 'image' : 'none', mediaUrl: cover },
      // 13i's delay is time on the page, once per visit.
      proactive: {
        enabled: config.ux.proactive.enabled,
        trigger: 'time_on_page',
        delaySeconds: config.ux.proactive.delaySeconds,
        mobileDelaySeconds: config.ux.proactive.delaySeconds,
        maxPerSession: 1,
        message: config.ux.proactive.message,
      },
      cartNudge: { enabled: config.ux.cartNudge.enabled },
    },
  };
}

/** A hex colour typed: #RGB or #RRGGBB. */
export function isHex(value: string): boolean {
  return /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(value.trim());
}

/**
 * The colour as the route keeps it: #RRGGBB, upper case - #RGB written out
 * (W5: the route keeps only six digits, and dropped a three-digit code
 * without a word). `null` for anything that is not a colour.
 */
export function fullHex(value: string): string | null {
  const v = value.trim();
  if (!isHex(v)) return null;
  const digits = v.length === 4 ? [...v.slice(1)].map((d) => d + d).join('') : v.slice(1);
  return `#${digits.toUpperCase()}`;
}

/** An image address the route will keep: https only (it drops anything else). */
export function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value.trim()).protocol === 'https:';
  } catch {
    return false;
  }
}
