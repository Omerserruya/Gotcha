import { z } from 'zod';

/**
 * ★ A1 (Omer, 01.12; Backend c83c36b3): an Instagram or Messenger account's
 * posts, for the comment trigger's picker. GET /api/channels/:id/posts
 * (auth): `{ data: [...], nextCursor }`, Meta's own cursor; with `ids=` the
 * chosen ones, fresh (Meta's thumbnail links expire), a post gone at Meta
 * left out. The ids are the ones the comment webhook carries, so a saved
 * `postIds` matches them.
 *
 * Every field but the id is the post's own and may be missing: each is
 * caught on its own, so one odd post never empties the list.
 */
export const POST_PLATFORMS = ['INSTAGRAM', 'MESSENGER'] as const;

export const channelPostSchema = z.object({
  id: z.string().min(1),
  platform: z.enum(POST_PLATFORMS).nullable().default(null).catch(null),
  caption: z
    .string()
    .nullish()
    .catch(null)
    .transform((s) => (s && s.trim() !== '' ? s.trim() : null)),
  /** IMAGE | VIDEO | CAROUSEL_ALBUM | REEL (Instagram), TEXT | PHOTO | LINK (a page); others as sent. */
  mediaType: z.string().nullable().default(null).catch(null),
  thumbnailUrl: z.url().nullable().default(null).catch(null),
  permalink: z.url().nullable().default(null).catch(null),
  timestamp: z.string().nullable().default(null).catch(null),
  /** The route's older key for the same moment. */
  createdAt: z.string().nullable().default(null).catch(null),
});
export type ChannelPost = z.infer<typeof channelPostSchema>;

/** `data` beside `nextCursor`: read raw, or the client unwraps `data` and the cursor is lost. */
export const channelPostsSchema = z.object({
  data: z.array(z.unknown()).transform((rows) =>
    rows.flatMap((row) => {
      const parsed = channelPostSchema.safeParse(row);
      return parsed.success ? [parsed.data] : [];
    }),
  ),
  nextCursor: z.string().min(1).nullish().catch(null),
});

/** When the post went up: `timestamp`, else the older `createdAt`; `null` when neither reads. */
export function postedAt(post: ChannelPost): Date | null {
  const raw = post.timestamp ?? post.createdAt;
  if (!raw) return null;
  // Meta writes "+0000"; Date reads "+00:00".
  const at = new Date(raw.replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
  return Number.isNaN(at.getTime()) ? null : at;
}
