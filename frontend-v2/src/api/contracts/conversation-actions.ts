import { z } from 'zod';

/**
 * What happened after a conversation (Omer 13.12, via Supervisor): its
 * summary, then each action GOTCHA took or proposed - and the live ones,
 * marked live.
 *
 *   GET /api/identity/:contactId/conversation-actions?conversationIds=a,b,c
 *   → { data: { "<conversationId>": { summary, actions } } }
 *
 * Backend-Team 4eb7a1afd (feat/postconv-timeline-1213), 13.12. Actions
 * arrive newest first; the screen sorts. `lookups=1` is never asked for:
 * reads are not things that happened to the lead. Same scope as `/conversations`: an id outside
 * the viewer's scope is dropped, so a missing key is "nothing to show", never
 * an error. At most 50 ids.
 *
 * ★ ONE ODD ROW IS ONE QUIET LINE, NEVER A LOST TIMELINE. An unknown kind,
 * status or integration falls back (to `tool`, `null`, `null`); an action
 * that does not parse at all is dropped alone; a conversation whose entry does
 * not parse reads as empty. Backend may add values without breaking this.
 */

export const ACTION_KINDS = [
  'crm_update',
  'note',
  'task',
  'meeting_scheduled',
  'followup_scheduled',
  'status_change',
  'handover',
  'order_action',
  'lookup',
  'tool',
] as const;
export type ActionKind = (typeof ACTION_KINDS)[number];

export const ACTION_STATUSES = [
  'running',
  'done',
  'awaiting_approval',
  'failed',
  'denied',
  'skipped',
] as const;
export type ActionStatus = (typeof ACTION_STATUSES)[number];

export const SUMMARY_STATUSES = ['running', 'done', 'failed'] as const;
export type SummaryStatus = (typeof SUMMARY_STATUSES)[number];

const isoOrNull = z.string().min(1).nullable().catch(null).default(null);

const fieldSchema = z.object({
  key: z.string().min(1),
  label: z.string().min(1).nullable().catch(null).default(null),
});
export type ActionField = z.infer<typeof fieldSchema>;

export const conversationActionSchema = z.object({
  id: z.string().min(1),
  phase: z.enum(['after', 'live']),
  kind: z.enum(ACTION_KINDS).catch('tool'),
  /** `null`: a status this screen does not know - drawn without a state word. */
  status: z.enum(ACTION_STATUSES).nullable().catch(null),
  /** The icon's slug: `internal` for GOTCHA's own, else the vendor. */
  integration: z.string().nullable().catch(null).default(null),
  /** Backend's shared label map, as the live line uses (`ACTIVITY_LABELS`). */
  labelKey: z.string().nullable().catch(null).default(null),
  detail: z
    .object({
      /**
       * GOTCHA's field keys (snake_case), with the workspace's own label when
       * it has one. Names only - never values. One odd field is dropped alone.
       */
      fields: z
        .array(z.unknown())
        .catch([])
        .default([])
        .transform((rows) =>
          rows.flatMap((row) => {
            const parsed = fieldSchema.safeParse(row);
            return parsed.success ? [parsed.data] : [];
          }),
        ),
      title: z.string().nullable().catch(null).default(null),
      dueAt: isoOrNull,
      scheduledAt: isoOrNull,
      statusTo: z.string().nullable().catch(null).default(null),
    })
    .catch({ fields: [], title: null, dueAt: null, scheduledAt: null, statusTo: null })
    .default({ fields: [], title: null, dueAt: null, scheduledAt: null, statusTo: null }),
  /** A machine code for skipped, failed or awaiting rows. Rendered through a lookup, never verbatim. */
  reason: z.string().nullable().catch(null).default(null),
  /**
   * Opens the request in Approvals. Only on a live line with a pending
   * approval; an after-close "awaiting" line is Intelligence review's, and
   * carries none.
   */
  approvalId: z.string().min(1).nullable().catch(null).default(null),
  at: z.string().min(1),
});
export type ConversationAction = z.infer<typeof conversationActionSchema>;

export const conversationSummarySchema = z.object({
  status: z.enum(SUMMARY_STATUSES),
  text: z.string().nullable().catch(null).default(null),
  reason: z.string().nullable().catch(null).default(null),
  at: z.string().nullable().catch(null).default(null),
});
export type ConversationSummary = z.infer<typeof conversationSummarySchema>;

const EMPTY = { summary: null, actions: [] } as const;

export const conversationAfterSchema = z
  .object({
    summary: conversationSummarySchema.nullable().catch(null).default(null),
    actions: z
      .array(z.unknown())
      .catch([])
      .default([])
      .transform((rows) =>
        rows.flatMap((row) => {
          const parsed = conversationActionSchema.safeParse(row);
          return parsed.success ? [parsed.data] : [];
        }),
      ),
  })
  .catch({ ...EMPTY, actions: [] });
export type ConversationAfter = z.infer<typeof conversationAfterSchema>;

/** The payload inside `data` (the client unwraps the envelope). */
export const conversationActionsSchema = z.record(z.string(), conversationAfterSchema);
export type ConversationActions = z.infer<typeof conversationActionsSchema>;
