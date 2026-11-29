import { z } from 'zod';

/**
 * Daily learning (Omer, 29.11; Backend's 2b): each night GOTCHA learns from the
 * team's replies, knowledge and rules, and this screen shows what it learned,
 * day by day, with an undo for one item or a whole run.
 *
 *   GET  /api/learning/daily?date=YYYY-MM-DD   one day
 *   GET  /api/learning/days?limit=30           the days with something
 *   GET  /api/learning/settings                { enabled }; PUT, ADMIN only
 *   DELETE /api/learning/items/:id, /api/learning/runs/:runId → 200 { removed }
 *
 * Read forgivingly: one unreadable item drops that item, never the day.
 */

const eachOf = <T>(schema: z.ZodType<T>) =>
  z
    .array(z.unknown())
    .catch([])
    .default([])
    .transform((items) =>
      items.flatMap((item) => {
        const parsed = schema.safeParse(item);
        return parsed.success ? [parsed.data] : [];
      }),
    );
const optionalText = z.string().min(1).optional().catch(undefined);

export const LEARNING_RUN_STATES = ['running', 'done', 'failed'] as const;
export const LEARNED_KINDS = ['knowledge', 'rule'] as const;

export const learningRunSchema = z.object({
  runId: z.string().min(1),
  status: z.enum(LEARNING_RUN_STATES),
  startedAt: z.string().nullable().catch(null).default(null),
  finishedAt: z.string().nullable().catch(null).default(null),
  conversations: z.number().nullable().catch(null).default(null),
});
export type LearningRun = z.infer<typeof learningRunSchema>;

export const learnedItemSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(LEARNED_KINDS),
  title: z.string().catch(''),
  text: z.string().catch(''),
  question: optionalText,
  employeeId: optionalText,
  employeeName: optionalText,
  knowledgeBaseId: optionalText,
  conversationIds: z.array(z.string()).catch([]).default([]),
  learnedAt: z.string().nullable().catch(null).default(null),
  runId: z.string().catch(''),
});
export type LearnedItem = z.infer<typeof learnedItemSchema>;

export const learningConflictSchema = z.object({
  question: z.string(),
  newAnswer: z.string().catch(''),
  existingDocumentId: optionalText,
  existingTitle: optionalText,
  conversationIds: z.array(z.string()).catch([]).default([]),
});
export type LearningConflict = z.infer<typeof learningConflictSchema>;

export const learningDaySchema = z.object({
  date: z.string(),
  enabled: z.boolean().catch(false),
  runs: eachOf(learningRunSchema),
  items: eachOf(learnedItemSchema),
  conflicts: eachOf(learningConflictSchema),
  skipped: z
    .object({ duplicates: z.number().catch(0) })
    .catch({ duplicates: 0 })
    .default({ duplicates: 0 }),
});
export type LearningDay = z.infer<typeof learningDaySchema>;

export const learningDaysSchema = eachOf(
  z.object({ date: z.string(), items: z.number().catch(0), conflicts: z.number().catch(0) }),
);
export type LearningDayEntry = z.infer<typeof learningDaysSchema>[number];

export const learningSettingsSchema = z.object({ enabled: z.boolean() });
export const learningRemovedSchema = z.object({ removed: z.number().catch(0) });

/** `YYYY-MM-DD`, a real calendar day; anything else is not a day to ask for. */
export function isLearningDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const at = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(at.getTime()) && at.toISOString().slice(0, 10) === value;
}
