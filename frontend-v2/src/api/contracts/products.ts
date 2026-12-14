import { z } from 'zod';

/**
 * Studio · Products (Omer 07.12): the store's product copy GOTCHA keeps
 * (`product_index` in ai). Backend 2779a61dd:
 *
 *   GET  /api/products/index?q=&cursor=   ai:knowledge:read or ADMIN
 *        → { total, lastSyncedAt, store: { slug } | null,
 *            sync: { state: idle|running|failed, startedAt, finishedAt, error? },
 *            items: [{ id, title, price, currency, inStock, categories, updatedAt }],
 *            nextCursor }
 *        `q`: plain words, each in the title, a category or a tag. 50 a page,
 *        title order; `total` counts the matches. No image in the copy.
 *   POST /api/products/index/sync          ai:knowledge:write or ADMIN, no body
 *        → 202 { started: true }; 409 { error: no_store };
 *          429 { error: rate_limited, reason: running|too_soon, retryAfter }
 *
 * Top level, no `data` envelope: read `raw`.
 */
/** The longest search sent: plain words, never a paragraph. */
export const SEARCH_MAX = 80;

const isoOrNull = z.string().nullable().catch(null).default(null);

/** At most this many variants come with a product (Backend's SCREEN_VARIANTS_MAX). */
export const VARIANTS_MAX = 50;

/**
 * One variant (Backend 4d42a76f2). No id: keyed by position. `price` is the
 * regular price; `salePrice` only while a sale is on.
 */
export const productVariantSchema = z.object({
  title: z.string().nullable().catch(null).default(null),
  price: z.string().nullable().catch(null).default(null),
  salePrice: z.string().nullable().catch(null).default(null),
  inStock: z.boolean().nullable().catch(null).default(null),
  qty: z.number().nullable().catch(null).default(null),
});
export type ProductVariant = z.infer<typeof productVariantSchema>;

export const productSchema = z.object({
  id: z.string(),
  title: z.string().catch(''),
  /** As the store wrote it ("129.90"); `null` none. */
  price: z.string().nullable().catch(null).default(null),
  /**
   * The copy's fields (Backend 4d42a76f2). Before the copy migration, or a
   * store's next sync, these are null and `variants` is empty: the row then
   * reads as before.
   */
  regularPrice: z.string().nullable().catch(null).default(null),
  /** Only while a sale is on, by its dates; `null` otherwise. */
  salePrice: z.string().nullable().catch(null).default(null),
  /** When the sale on now ends; `null` open-ended or none. */
  saleTo: isoOrNull,
  imageUrl: z.string().nullable().catch(null).default(null),
  /** Up to 50. A Shopify product with no options has one, "Default Title". */
  variants: z.array(productVariantSchema).catch([]).default([]),
  /** `null`: no symbol is shown, never a guessed one. */
  currency: z.string().nullable().catch(null).default(null),
  /** `null`: unknown, never said to be in stock. */
  inStock: z.boolean().nullable().catch(null).default(null),
  categories: z.array(z.string()).catch([]).default([]),
  updatedAt: isoOrNull,
});
export type Product = z.infer<typeof productSchema>;

export const SYNC_STATES = ['idle', 'running', 'failed'] as const;

export const productIndexSchema = z.object({
  total: z.number().int().nonnegative().catch(0),
  lastSyncedAt: isoOrNull,
  store: z.object({ slug: z.string() }).nullable().catch(null).default(null),
  sync: z
    .object({
      state: z.enum(SYNC_STATES).catch('idle'),
      startedAt: isoOrNull,
      finishedAt: isoOrNull,
    })
    .catch({ state: 'idle', startedAt: null, finishedAt: null }),
  items: z.array(productSchema).catch([]).default([]),
  nextCursor: z.string().nullable().catch(null).default(null),
});
export type ProductIndex = z.infer<typeof productIndexSchema>;

export const syncStartedSchema = z.looseObject({ started: z.boolean().catch(true) });

/**
 * ★★ INSTAGRAM CONTENT MATCHED TO PRODUCTS (Instagram plan F2.1, 14.12).
 * Instagram-Team's route, services/ai/src/routes/instagram-content.ts on
 * dev/1211 11aac2b43:
 *
 *   GET  /api/products/instagram-content?kind=&cursor=&limit= -> { items, nextCursor }
 *   POST /api/products/instagram-content/:id/matches/:productId { action } -> the item
 *        OWNER and ADMIN only (403 otherwise); 404 not the tenant's;
 *        409 { error: "not_proposed", status } when already decided.
 *
 * Only the content customers wrote about is kept, newest arrival first;
 * `publishedAt` is usually null. `thumbnailUrl` is always our own uploads
 * link, or null when the file could not be kept (a placeholder, then).
 *
 * ⚠ Strings, not enums, for kind, mediaType and status: one value the UI
 *   never named would reject the whole page. The screen acts only on the
 *   values it knows - buttons only on `proposed`.
 */
export const IG_CONTENT_KINDS = ['story', 'post', 'reel', 'mention'] as const;
export type IgContentKind = (typeof IG_CONTENT_KINDS)[number];

export const igContentMatchSchema = z.object({
  productId: z.string(),
  title: z.string().nullable().catch(null).default(null),
  imageUrl: z.string().nullable().catch(null).default(null),
  confidence: z.string().nullable().catch(null).default(null),
  status: z.string().catch('').default(''),
});
export type IgContentMatch = z.infer<typeof igContentMatchSchema>;

export const igContentItemSchema = z.object({
  id: z.string(),
  kind: z.string().catch('').default(''),
  mediaType: z.string().nullable().catch(null).default(null),
  thumbnailUrl: z.string().nullable().catch(null).default(null),
  permalink: z.string().nullable().catch(null).default(null),
  caption: z.string().nullable().catch(null).default(null),
  matches: z.array(igContentMatchSchema).catch([]).default([]),
});
export type IgContentItem = z.infer<typeof igContentItemSchema>;

export const igContentPageSchema = z.object({
  items: z.array(igContentItemSchema),
  nextCursor: z.string().nullable().catch(null).default(null),
});
export type IgContentPage = z.infer<typeof igContentPageSchema>;

/**
 * ★★ F4.1 BOUGHT TOGETHER (Instagram-Team, dc2fd6e7a; live on dev 14.12).
 * `GET /api/products/:productId/bought-together`, NOT wrapped in `data`. At
 * most 5 partners, best first. Empty: not enough orders, or no store - the
 * screen draws nothing then. Every field is caught: one odd partner is
 * dropped, never the read.
 */
export const boughtTogetherPartnerSchema = z.object({
  productId: z.union([z.string(), z.number()]).transform(String),
  title: z.string().catch(''),
  imageUrl: z.string().nullish().catch(null).default(null),
  confidencePct: z.number().nullish().catch(null).default(null),
  orderCount: z.number().nullish().catch(null).default(null),
});
export type BoughtTogetherPartner = z.infer<typeof boughtTogetherPartnerSchema>;

export const boughtTogetherSchema = z.object({
  windowDays: z.number().nullish().catch(null).default(null),
  partners: z
    .array(z.unknown())
    .catch([])
    .default([])
    .transform((rows) =>
      rows.flatMap((row) => {
        const parsed = boughtTogetherPartnerSchema.safeParse(row);
        return parsed.success && parsed.data.title.trim() ? [parsed.data] : [];
      }),
    ),
});
