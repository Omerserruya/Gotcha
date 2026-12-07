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

export const productSchema = z.object({
  id: z.string(),
  title: z.string().catch(''),
  /** As the store wrote it ("129.90"); `null` none. */
  price: z.string().nullable().catch(null).default(null),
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
