import { z } from 'zod';

/**
 * Importing and learning from a number's history - screen 13e.
 *
 * `GET /api/historical-imports/:id`, polled.
 *
 * ════════════════════════════════════════════════════════════════════════════
 * THE DESIGN HAS FIVE STEPS AND THE PLATFORM REPORTS THREE
 * ════════════════════════════════════════════════════════════════════════════
 *   design    connected → history imported → learning language and tone →
 *             finding questions and answers → remembering customers
 *   platform  transferring | analyzing | ready   (+ failed, unavailable)
 *
 * `analyzing` covers the design's last three. A five-segment bar would show
 * three that never light independently - they flip together, and simultaneity
 * reads as *"those took no time"* rather than *"we cannot see inside this"*.
 * The merchant cannot tell the difference and will draw the flattering
 * conclusion, which is the wrong one.
 *
 * So: three states, and the design's five names kept as PROSE describing what
 * happens during the one that covers them. Same words, honest structure,
 * nothing implied about order or granularity.
 *
 * ════════════════════════════════════════════════════════════════════════════
 * AND THE "EARLY FINDINGS" ARE COUNTS, NOT FINDINGS
 * ════════════════════════════════════════════════════════════════════════════
 * `topTopics` is written by the analytics stage - **eight of nine**. By the
 * time there are topics, the work is done: they cannot fill the wait, they
 * end it, and presenting them as early findings would claim a progressive
 * discovery that never happened.
 *
 * What genuinely moves is counts, and the schema calls them *"counts of rows
 * the pipeline actually finished"* - which is the licence to say **read**
 * rather than "processed".
 */

export const FAILURE_CODES = ['units_exhausted', 'ai_access_denied'] as const;
export type FailureCode = (typeof FAILURE_CODES)[number];

export const IMPORT_STAGES = [
  'transferring',
  'analyzing',
  'ready',
  'failed',
  'unavailable',
] as const;
export type ImportStage = (typeof IMPORT_STAGES)[number];

/** A count the pipeline finished: absent or null is none yet, not a broken response. */
const count = z
  .number()
  .nullish()
  .transform((value) => value ?? 0);

export const importStatusSchema = z.object({
  id: z.string(),
  /**
   * Where the history came from: "GLASSIX" for a Glassix import (Backend fe80f343b); WhatsApp's
   * own rows send none or their own. Read as said, never guessed.
   */
  source: z.string().nullable().catch(null).default(null),
  stage: z.enum(IMPORT_STAGES),
  /*
   * ★★ NULL IS A STATE HERE, NOT A MISSING NUMBER (prod, 2026-11-10).
   * The platform (packages/shared historicalImportPercent /
   * historicalAnalysisPercent) sends `percent` only while transferring (and
   * 100 when ready), and `analysisPercent` only while analyzing with a band
   * to report: "null = show plain stage, not a number". These were
   * `z.number().default(0)`, and `default` covers `undefined`, not `null`,
   * so ONE finished or failed import in the list failed the whole parse
   * and the progress view showed nothing. Null renders as the stage alone,
   * never as a fake 0%.
   */
  percent: z.number().nullable().default(null),
  analysisPercent: z.number().nullable().default(null),
  /** Counts of rows the pipeline actually finished. Never null today; a null reads as none counted. */
  customersAnalyzed: count,
  customersTotal: count,
  conversationsExtracted: count,
  conversationsEligible: count,
  knowledgeCandidateCount: count,
  /** Which stage broke. Present only on a failure, and not always then. */
  failedStage: z.string().nullable().default(null),
  failureReason: z.string().nullable().default(null),
  /**
   * Why the ANALYSIS stopped when the AI could not run (backend af202e03):
   * the workspace ran out of AI units, or billing refused the calls for
   * another reason. The row is FAILED and the imported conversations stay.
   * Never parsed out of `failedStage` ("ai-units:<stage>"); an unknown code
   * reads as null, the ordinary failure.
   */
  failureCode: z.enum(FAILURE_CODES).nullable().catch(null).default(null),
  completedAt: z.string().nullable().default(null),
  /**
   * When the history finished arriving - set only once the transfer reached
   * 100% (incoming-worker maybeCompleteSourceSync). The rerun route refuses
   * anything else (409), so this is what makes "Run it again" offerable on
   * a failed import: the analysis can be redone, a missing history cannot.
   */
  sourceCompletedAt: z.string().nullable().default(null),
  topTopics: z.array(z.unknown()).default([]),
});

export type ImportStatus = z.infer<typeof importStatusSchema>;

/** Is anything still happening? Decides whether the screen keeps polling. */
export function isRunning(status: ImportStatus): boolean {
  return status.stage === 'transferring' || status.stage === 'analyzing';
}

/**
 * Work finished so far, as counts rather than as discoveries.
 *
 * Null for a figure whose denominator is still zero: "0 of 0 read" is not
 * progress, it is a pipeline that has not started counting, and rendering it
 * as a ratio invites a reader to conclude nothing is happening.
 */
export interface WorkDone {
  readonly conversationsRead: number;
  readonly conversationsTotal: number | null;
  readonly customersRead: number;
  readonly customersTotal: number | null;
  readonly answersFound: number;
}

export function workDone(status: ImportStatus): WorkDone {
  return {
    conversationsRead: status.conversationsExtracted,
    conversationsTotal: status.conversationsEligible > 0 ? status.conversationsEligible : null,
    customersRead: status.customersAnalyzed,
    customersTotal: status.customersTotal > 0 ? status.customersTotal : null,
    answersFound: status.knowledgeCandidateCount,
  };
}

/** Has anything at all been counted yet? */
export function hasMeasuredAnything(status: ImportStatus): boolean {
  const done = workDone(status);
  return done.conversationsRead > 0 || done.customersRead > 0 || done.answersFound > 0;
}

/**
 * `GET /api/historical-imports` → `{ imports }`, newest first, capped at 20.
 *
 * `imports` is the only key, but it is still a sibling rather than the
 * payload, so a reader must not let the envelope be unwrapped.
 */
export const importListSchema = z.object({
  imports: z.array(importStatusSchema),
});
