import { z } from 'zod';

/**
 * What GOTCHA knows - screen 08.
 *
 * Shapes read from `services/ai/src/routes/knowledge.ts` and
 * `services/ai/src/routes/unanswered-questions.ts`.
 *
 * ── THE SCREEN CAN SAY WHEN. IT CANNOT SAY WHETHER THAT IS GOOD. ──
 * The design labels each source *"Fresh"* and counts *"Out of date · 4"*.
 * `updatedAt` is real and drives *"last refreshed"*, but **there is no
 * staleness policy anywhere in the platform** - no threshold, no field, no
 * job. So the screen states the date and lets the reader judge it.
 *
 * *"Last refreshed 29 July"* is a fact. *"Fresh"* is a verdict that needs a
 * rule nobody wrote, and it would be wrong in exactly the case that matters:
 * a source last touched two months ago, which is this tenant's actual state.
 *
 * ── WHAT ELSE IS NOT MODELLED ──
 * **No topic strength**, so *"Answers confidently · 34 topics"* and *"Thin -
 * guesses sometimes · 6"* have no source at all.
 *
 * **Conflicts are `IntelligenceReview`** - the design's *"Contradicts
 * itself"* with two values and a resolve action. The mechanism is real; this
 * tenant has zero.
 *
 * **Unanswered questions are real** and carry `timesAsked` and
 * `distinctAskers`, which is better than the design's *"asked 23 times"*: the
 * same person asking twenty times and twenty people asking once are different
 * problems.
 */

export const knowledgeDocumentSchema = z.object({
  id: z.string().min(1),
  title: z.string().default(''),
  /** `pending` | `ready` | others. A document still processing answers nothing. */
  status: z.string().default('pending'),
  chunkCount: z.number().default(0),
  sourceType: z.string().default('text'),
  sourceUrl: z.string().nullable().default(null),
  updatedAt: z.string().nullable().default(null),
  /**
   * K10: one stored line on what the document contains (ai c3fadfba, B3),
   * made when it was processed - `null` until then, and absent from a route
   * that predates it. Never derived here from anything else. A value of
   * another shape blanks this line, never the list.
   */
  summary: z.string().nullable().optional().catch(null),
  /**
   * K1: the provenance the list route returns. One key is read - `origin`:
   * `unanswered_question` / `readiness_question` mark an answer someone typed
   * to a question (stored as `text`). Any other shape is `null`.
   */
  metadata: z
    .object({ origin: z.string().optional().catch(undefined) })
    .nullable()
    .optional()
    .catch(null),
});

export const knowledgeSourceSchema = z.object({
  id: z.string().min(1),
  name: z.string().default(''),
  description: z.string().nullable().default(null),
  isActive: z.boolean().default(true),
  /** `all` | `agent` | `department` - who this source is available to. */
  scope: z.string().default('all'),
  documents: z.array(knowledgeDocumentSchema).default([]),
});

export type KnowledgeSource = z.infer<typeof knowledgeSourceSchema>;
export const knowledgeListSchema = z.array(knowledgeSourceSchema);

/**
 * When this source was last refreshed, or `null` if it holds nothing.
 *
 * The newest document's `updatedAt` - the route's own comment says that field
 * *"drives last refreshed"*.
 */
export function lastRefreshed(source: KnowledgeSource): string | null {
  const stamps = source.documents
    .map((d) => d.updatedAt)
    .filter((d): d is string => d !== null)
    .sort();
  return stamps.length > 0 ? stamps[stamps.length - 1]! : null;
}

/**
 * One document's state, as its row says it. The writers' vocabulary
 * (`embedding.service.ts`): `pending` on create, `processing` while it is
 * read, then `ready`, or `error`. Anything else is not answering yet, so it
 * reads as being read - never as ready.
 */
export function documentState(document: {
  readonly status: string;
}): 'ready' | 'reading' | 'failed' {
  if (document.status === 'ready') return 'ready';
  if (document.status === 'error') return 'failed';
  return 'reading';
}

/**
 * ════════════════════════════════════════════════════════════════════════════
 * ★★ K6 - ONE DOCUMENT, FOR ITS DRAWER (ai 67d267f0)
 * ════════════════════════════════════════════════════════════════════════════
 * `GET /api/knowledge-bases/:id/documents/:docId` (`services/ai/src/routes/
 * knowledge.ts`), enveloped in `data`. Only what the drawer draws is required
 * to be well-formed; everything has a default so a field the route stops
 * sending blanks one line, not the drawer.
 *
 *   content          the stored text, 20 000 characters at most
 *   contentLength    the whole text's length; `truncated` when it is longer
 *   ai.sections      the stored sections the AI searches - 50 at most, each
 *                    240 characters of preview; `sectionsTruncated` past that
 *   ai.facts         `null`: no per-document facts are extracted. Never
 *                    drawn - not "0 facts", not "none found".
 */
export const knowledgeDocumentDetailSchema = z.object({
  id: z.string().min(1),
  knowledgeBaseId: z.string().default(''),
  title: z.string().default(''),
  /** The document's `sourceType`, under the route's name for it. */
  type: z.string().default('text'),
  sourceUrl: z.string().nullable().default(null),
  status: z.string().default('pending'),
  createdAt: z.string().nullable().default(null),
  updatedAt: z.string().nullable().default(null),
  content: z.string().nullable().default(''),
  contentLength: z.number().default(0),
  truncated: z.boolean().default(false),
  /**
   * K11: the provenance the route allowlists (`sanitizeDocMetadata`). One key
   * is read: `origin: 'onboarding'` - the website scan made this item and a
   * later scan reconciles it (and honours `manualEdit`, which every save from
   * the drawer stamps). Any other shape is `null`: it changes one line under
   * the editor, never the drawer.
   */
  metadata: z
    .object({ origin: z.string().optional().catch(undefined) })
    .nullable()
    .default(null)
    .catch(null),
  ai: z
    .object({
      sectionCount: z.number().default(0),
      sections: z
        .array(
          z.object({
            index: z.number(),
            length: z.number().default(0),
            preview: z.string().default(''),
          }),
        )
        .default([]),
      sectionsTruncated: z.boolean().default(false),
    })
    .default({ sectionCount: 0, sections: [], sectionsTruncated: false }),
});

export type KnowledgeDocumentDetail = z.infer<typeof knowledgeDocumentDetailSchema>;

/**
 * K11: `PUT /api/knowledge-bases/:id/documents/:docId` answers the updated
 * row with `reprocessing` - true when the content changed, so the item went
 * back to `pending`, its old sections were dropped and it is being read
 * again. Only that flag is read; the row itself comes back on the next read.
 */
export const knowledgeDocumentUpdateSchema = z.object({
  reprocessing: z.boolean().default(false),
});

/**
 * The document's summary as its row's subtitle, or `null` for no line at
 * all: absent, `null`, empty and only whitespace are all "nothing to say".
 */
export function documentSummary(document: { readonly summary?: string | null }): string | null {
  const text = document.summary?.trim() ?? '';
  return text === '' ? null : text;
}

/** Documents that are not yet answering anything. */
export function notReadyCount(source: KnowledgeSource): number {
  return source.documents.filter((d) => d.status !== 'ready').length;
}

/* ── The header counters, and the one that cannot be computed ────────────── */

/**
 * ════════════════════════════════════════════════════════════════════════════
 * ★★ "ANSWERS CONFIDENTLY · 34 TOPICS" CANNOT BE COMPUTED, AND NOT FOR WANT
 *    OF A THRESHOLD
 * ════════════════════════════════════════════════════════════════════════════
 * The design's header is four counters: confident, thin, contradictory, out
 * of date. Three of them read as slices of one thing - what GOTCHA knows.
 * They are not.
 *
 * `confidence` is a column on **`KnowledgeCandidate` and nowhere else in the
 * knowledge domain** - checked against every `confidence` field in the
 * schema; the others belong to conversation intelligence, identity linking
 * and discovery facts. `KnowledgeDocument` has none and `KnowledgeChunk` has
 * none.
 *
 * And a candidate is a **suggestion awaiting approval**. Approving one
 * creates a `KnowledgeDocument` - which has no confidence column - so **the
 * score exists only while the thing is not yet knowledge, and is discarded
 * at the moment it becomes knowledge.**
 *
 * So "how confidently does GOTCHA answer?" has no answer for the knowledge
 * base at all. Counting pending candidates instead would be counting the
 * inbox as the filing cabinet: a number that looks like what GOTCHA knows
 * and is made of what nobody has accepted yet.
 *
 * `thin` is the same column and fails the same way. Neither is rendered.
 */

/**
 * How long without a refresh before a source is worth a second look.
 *
 * ★ OURS, NOT THE PLATFORM'S. No staleness policy exists anywhere - no
 * threshold, no field, no job. The design's *"Ageing"* on a folder whose
 * last change was five months ago and *"Fresh"* on a site rescanned
 * yesterday are the only guidance, so ninety days sits between them.
 *
 * It is a judgement and the screen treats it as one: **the date is printed
 * and the verdict sits under it**, so a reader who thinks three months is
 * perfectly fine for a returns policy can see the fact and disagree with us.
 */
export const STALE_AFTER_DAYS = 90;

/**
 * Sources not refreshed within `STALE_AFTER_DAYS`.
 *
 * ★ A SOURCE THAT HOLDS NOTHING IS NOT OUT OF DATE. `lastRefreshed` is null
 * both for an empty source and for one whose documents carry no timestamp,
 * and neither is a stale source - one is empty and the other is unknown.
 * Counting them would put a number against a state nobody can act on.
 */
export function staleSources(
  sources: readonly KnowledgeSource[],
  now: Date,
  afterDays: number = STALE_AFTER_DAYS,
): readonly KnowledgeSource[] {
  const cutoff = now.getTime() - afterDays * 24 * 60 * 60 * 1000;
  return sources.filter((source) => {
    const refreshed = lastRefreshed(source);
    if (!refreshed) return false;
    const at = Date.parse(refreshed);
    return Number.isFinite(at) && at < cutoff;
  });
}

/**
 * Sources we cannot date at all - no document carries an `updatedAt`.
 *
 * Reported separately rather than folded into either count, because "we do
 * not know when this was last read" is a different thing to tell somebody
 * than "this is old".
 */
export function undatedSources(sources: readonly KnowledgeSource[]): readonly KnowledgeSource[] {
  return sources.filter((s) => s.documents.length > 0 && lastRefreshed(s) === null);
}

/**
 * Two sources can share a name, and on this tenant two do.
 *
 * Both are called "Company Knowledge" and a list that prints the name twice
 * tells the reader nothing about which is which. So a name shared with
 * another source is shown with what actually distinguishes them - how much is
 * in each - rather than being silently ambiguous.
 */
export function hasAmbiguousName(
  source: KnowledgeSource,
  all: readonly KnowledgeSource[],
): boolean {
  return all.filter((s) => s.name.trim() === source.name.trim()).length > 1;
}

/**
 * A question GOTCHA could not answer.
 *
 * `timesAsked` and `distinctAskers` are separate on purpose, and the pair is
 * more useful than the design's single *"asked 23 times"*: one person asking
 * twenty times is a stuck customer, and twenty people asking once is a
 * missing page.
 */
/**
 * ★ Why GOTCHA did not know (Omer, 30.11; ai dev/ai-next-1201): where the
 * answer was, if anywhere. `null` on answered rows and when the evidence
 * could not be read; an unknown value is `null` too, so a newer backend
 * never draws a wrong action. `reason` above is a different thing: the
 * retrieval miss.
 */
export const GAP_REASONS = [
  'in_import_not_approved',
  'answered_by_person_not_learned',
  'on_site_not_scanned',
  'nowhere',
] as const;
export type GapReason = (typeof GAP_REASONS)[number];
/** The window Backend counts a team's answers in (`{count}`, last 90 days). */
export const GAP_PERSON_DAYS = 90;

export const unansweredQuestionSchema = z.object({
  id: z.string().min(1),
  question: z.string().default(''),
  timesAsked: z.number().default(0),
  distinctAskers: z.number().default(0),
  /** Why it went unanswered - a bounded vocabulary the route validates. */
  reason: z.string().nullable().default(null),
  lastAskedAt: z.string().nullable().default(null),
  resolvedAt: z.string().nullable().default(null),
  gapReason: z.enum(GAP_REASONS).nullish().catch(null),
  /** Per reason: `{candidateId, topic}`, `{count}`, `{url}`; each field read on its own. */
  gapReasonDetail: z
    .object({
      candidateId: z.string().nullish().catch(null),
      topic: z.string().nullish().catch(null),
      count: z.number().nullish().catch(null),
      url: z.string().nullish().catch(null),
    })
    .nullish()
    .catch(null),
});

export type UnansweredQuestion = z.infer<typeof unansweredQuestionSchema>;

/** One gap's why, checked whole: a reason whose detail does not hold is no line. */
export type Gap =
  | { readonly kind: 'in_import_not_approved'; readonly topic: string | null }
  | { readonly kind: 'answered_by_person_not_learned'; readonly count: number }
  | { readonly kind: 'on_site_not_scanned'; readonly url: string }
  | { readonly kind: 'nowhere' };

export function gapOf(
  question: Pick<UnansweredQuestion, 'gapReason' | 'gapReasonDetail'>,
): Gap | null {
  const detail = question.gapReasonDetail ?? null;
  switch (question.gapReason) {
    case 'in_import_not_approved':
      return { kind: 'in_import_not_approved', topic: detail?.topic?.trim() || null };
    case 'answered_by_person_not_learned': {
      const count = detail?.count;
      return typeof count === 'number' && Number.isInteger(count) && count >= 1
        ? { kind: 'answered_by_person_not_learned', count }
        : null;
    }
    case 'on_site_not_scanned': {
      const url = webAddress(detail?.url);
      return url ? { kind: 'on_site_not_scanned', url } : null;
    }
    case 'nowhere':
      return { kind: 'nowhere' };
    default:
      return null;
  }
}

/** An http(s) address, normalised; anything else is `null` (never a `javascript:` link). */
export function webAddress(raw: string | null | undefined): string | null {
  if (!raw?.trim()) return null;
  try {
    const url = new URL(raw.trim());
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : null;
  } catch {
    return null;
  }
}

/** A page as a reader names it: host and path, no scheme, no trailing slash, at most 60 characters. */
export function pageName(url: string): string {
  const { host, pathname } = new URL(url);
  let path = pathname;
  try {
    path = decodeURI(pathname);
  } catch {
    // A malformed escape stays as written.
  }
  const name = `${host.replace(/^www\./, '')}${path === '/' ? '' : path.replace(/\/$/, '')}`;
  return name.length > 60 ? `${name.slice(0, 59)}…` : name;
}

export const unansweredListSchema = z.object({
  data: z.array(unansweredQuestionSchema).default([]),
  nextCursor: z.string().nullable().default(null),
});

/** An answer to a gap is kept up to this many characters (the answer route's limit). */
export const GAP_ANSWER_MAX = 20000;

/** Still open - nobody has added an answer. */
export function isOpen(question: UnansweredQuestion): boolean {
  return question.resolvedAt === null;
}

/**
 * ════════════════════════════════════════════════════════════════════════════
 * ★★ K1 - SEARCH (ai, live 2026-10-14)
 * ════════════════════════════════════════════════════════════════════════════
 * `GET /api/knowledge-bases/search?q=&limit=` (q 2-200 characters, limit at
 * most 50, default 20): `{ data: hits[], q, hasMore }` - `data` beside
 * siblings, so it is read `raw`. Title matches first, then by recency. A hit
 * that does not parse is left out rather than failing the search.
 */
export const KNOWLEDGE_SEARCH_MIN = 2;
export const KNOWLEDGE_SEARCH_MAX = 200;

export const knowledgeSearchHitSchema = z.object({
  id: z.string().min(1),
  knowledgeBaseId: z.string().default(''),
  knowledgeBaseName: z.string().nullable().catch(null).default(null),
  title: z.string().default(''),
  matchIn: z.enum(['title', 'content']).catch('content'),
  snippet: z.string().nullable().catch(null).default(null),
  updatedAt: z.string().nullable().catch(null).default(null),
});
export type KnowledgeSearchHit = z.infer<typeof knowledgeSearchHitSchema>;

export const knowledgeSearchSchema = z.object({
  data: z.array(z.unknown()).transform((rows) =>
    rows.flatMap((row) => {
      const hit = knowledgeSearchHitSchema.safeParse(row);
      return hit.success ? [hit.data] : [];
    }),
  ),
  hasMore: z.boolean().catch(false).default(false),
});
