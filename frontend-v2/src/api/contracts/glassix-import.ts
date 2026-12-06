import { z } from 'zod';

/**
 * History from Glassix (Backend, ai service, fe80f343b): a customer moving from Glassix brings their
 * conversations, notes, tags and contacts. The copy runs on our side, paced by Glassix's own rate
 * limits, then the ordinary analysis runs on the same import id.
 *
 * ★ `failure.reason` is a backend draft sentence: it is NOT read here, so no screen can show it. The
 *   screen words every state from `code`.
 * ★ An unknown phase or failure code is not guessed at: `phase` reads as null ("we could not tell"),
 *   a code we do not know as `unknown`.
 */

const text = z.string().nullable().catch(null).default(null);
const count = z.number().int().nonnegative().nullable().catch(null).default(null);

/** The route's own bounds; `/options` sends the live ones. */
export const GLASSIX_MONTHS_MIN = 1;

export const glassixOptionsSchema = z.object({
  defaultMonths: z.number().int().positive().catch(6).default(6),
  maxMonths: z.number().int().positive().catch(24).default(24),
  /** An import already running: its progress, instead of the form. */
  running: text,
});
export type GlassixOptions = z.infer<typeof glassixOptionsSchema>;

/** `POST /check` answers at the top level, `{ ok: true, users }`. */
export const glassixCheckSchema = z.object({
  ok: z.literal(true),
  users: count,
});

export const GLASSIX_PHASES = ['copying', 'analyzing', 'ready', 'failed'] as const;
export type GlassixPhase = (typeof GLASSIX_PHASES)[number];

export const GLASSIX_FAILURES = [
  'auth_failed',
  'no_api',
  'workspace_not_found',
  'copy_failed',
  'analysis_failed',
] as const;
export type GlassixFailure = (typeof GLASSIX_FAILURES)[number] | 'unknown';

/** The "set up by hand" list, in the order the screen draws it. */
export const GLASSIX_MANUAL = [
  'whatsapp_number',
  'whatsapp_templates',
  'business_hours',
  'away_message',
  'bot_flows',
  'integrations',
  'invite_users',
  'canned_replies',
] as const;
export type GlassixManual = (typeof GLASSIX_MANUAL)[number];

const countsShape = {
  tickets: count,
  ticketsSkipped: count,
  conversations: count,
  messages: count,
  duplicates: count,
  attachments: count,
  attachmentsFailed: count,
  notes: count,
  contactsCreated: count,
  contactsMatched: count,
  tags: count,
};
export const glassixCountsSchema = z.object(countsShape);
export type GlassixCounts = z.infer<typeof glassixCountsSchema>;
const noCounts = glassixCountsSchema.parse({});

/** A list read item by item: one unreadable entry is dropped, never the list. */
const listOf = <T extends z.ZodType>(item: T) =>
  z
    .array(z.unknown())
    .catch([])
    .default([])
    .transform((items) =>
      items.flatMap((each) => {
        const read = item.safeParse(each);
        return read.success ? [read.data as z.output<T>] : [];
      }),
    );

const summarySchema = z
  .object({
    /*
     * "The same counts as above": flat beside `users`, or under `counts` - read either way.
     */
    counts: glassixCountsSchema.optional().catch(undefined),
    ...countsShape,
    users: listOf(
      z.object({
        name: text,
        email: text,
        /** Null: not in GOTCHA yet - the screen offers an invite; nothing is sent by us. */
        gotchaUserId: text,
      }),
    ),
    cannedReplies: z.object({ count }).nullable().catch(null).default(null),
    manual: z
      .array(z.unknown())
      .catch([])
      .default([])
      .transform((keys) => GLASSIX_MANUAL.filter((key) => keys.includes(key))),
  })
  .transform(({ counts, users, cannedReplies, manual, ...flat }) => ({
    counts: counts ?? glassixCountsSchema.parse(flat),
    users,
    cannedReplies,
    manual,
  }));

export const glassixViewSchema = z.object({
  id: z.string().min(1),
  phase: z.enum(GLASSIX_PHASES).nullable().catch(null).default(null),
  /** 0-99 while copying, null while analyzing, 100 when ready. */
  percent: z.number().min(0).max(100).nullable().catch(null).default(null),
  workspace: text,
  monthsBack: z.number().int().positive().nullable().catch(null).default(null),
  since: text,
  until: text,
  windows: z.object({ total: count, done: count }).nullable().catch(null).default(null),
  counts: glassixCountsSchema.catch(noCounts).default(noCounts),
  /** Glassix's rate limit paused the copy until then. */
  waitingUntil: text,
  /** `reason` is deliberately NOT read: a backend draft, never shown. */
  failure: z
    .object({
      code: z
        .string()
        .catch('unknown')
        .transform((code): GlassixFailure =>
          (GLASSIX_FAILURES as readonly string[]).includes(code)
            ? (code as GlassixFailure)
            : 'unknown',
        ),
      resumable: z.boolean().catch(false).default(false),
    })
    .nullable()
    .catch(null)
    .default(null),
  summary: summarySchema.nullable().catch(null).default(null),
  startedAt: text,
  completedAt: text,
});
export type GlassixView = z.infer<typeof glassixViewSchema>;

/** While the screen polls: the copy or the analysis is still moving. */
export const isGlassixMoving = (view: GlassixView) =>
  view.phase === 'copying' || view.phase === 'analyzing';
