import { z } from 'zod';

import { plainDashes } from '@/lib/plain-dashes';

/**
 * Onboarding v2 (Omer, 2026-10-23): learn the site, connect systems,
 * channels, check and go live. Backend's routes on feat/onboarding-v2
 * (auth `routes/onboarding.ts:1867-1980`, `services/onboarding-discover/*`).
 *
 * Every shape here is READ for drawing, so it is lenient field by field: one
 * field this build does not know, or a value it has never seen, never throws
 * a whole poll or a whole review away. What the scan's model wrote is shown
 * with plain hyphens (Omer bans the em dash, model output included).
 */

const text = z.string().nullable().catch(null).default(null);
const modelText = z
  .string()
  .transform((s) => plainDashes(s))
  .nullable()
  .catch(null)
  .default(null);
const modelTexts = z
  .array(z.string().transform((s) => plainDashes(s)))
  .catch([])
  .default([]);
const count = z.number().int().nonnegative().catch(0).default(0);
const flag = z.boolean().catch(false).default(false);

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

// ─── 1. Learning the site: the job ───────────────────────────────────────────

/** STALLED is derived by the server: RUNNING with no heartbeat for 90s. */
/**
 * PARTIAL (Backend 208aa9de2, feat/onboarding-scan-sol-1215): finished, with
 * `gaps` it could not fill. Terminal: polling stops and the owner fills them.
 */
export const JOB_STATUSES = [
  'QUEUED',
  'RUNNING',
  'COMPLETE',
  'FAILED',
  'STALLED',
  'PARTIAL',
] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

/** The job's stages, in order (job-store.ts `STAGES`). */
export const JOB_STAGES = [
  'detect_platform',
  'harvest_platform',
  'sitemap',
  'read_pages',
  'extract',
  'write_knowledge',
  'suggest_integrations',
  'done',
] as const;
export type JobStage = (typeof JOB_STAGES)[number];

export const JOB_EVENT_KINDS = ['progress', 'found', 'warn', 'error'] as const;

/**
 * One feed line: a stable KEY plus params, never copy. The screen renders
 * the language; a key it does not know is dropped, never shown raw.
 */
export const jobEventSchema = z.object({
  seq: z.number().int(),
  at: z.string().catch(''),
  stage: z.enum(JOB_STAGES).nullable().catch(null),
  kind: z.enum(JOB_EVENT_KINDS).catch('progress'),
  key: z.string(),
  params: z
    .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))
    .catch({})
    .default({}),
});
export type JobEvent = z.infer<typeof jobEventSchema>;

/** What was found so far: CUMULATIVE, so one read after a reload redraws every chip. */
export const jobFoundSchema = z
  .object({
    platform: text,
    productCount: count,
    /** No store feed: N product pages read. "N sampled", never a catalogue size. 0: none. */
    productsSampled: count,
    policies: z.array(z.string()).catch([]).default([]),
    faqCount: count,
    contact: flag,
    hours: flag,
    brand: flag,
    tools: z.array(z.string()).catch([]).default([]),
    /** The site refuses automatic reading. */
    blocked: flag,
  })
  .catch({
    platform: null,
    productCount: 0,
    productsSampled: 0,
    policies: [],
    faqCount: 0,
    contact: false,
    hours: false,
    brand: false,
    tools: [],
    blocked: false,
  });
export type JobFound = z.infer<typeof jobFoundSchema>;

export const jobCountsSchema = z
  .object({
    pagesPlanned: count,
    pagesRead: count,
    pagesBlocked: count,
    products: count,
    policies: count,
    faqs: count,
    documents: count,
  })
  .catch({
    pagesPlanned: 0,
    pagesRead: 0,
    pagesBlocked: 0,
    products: 0,
    policies: 0,
    faqs: 0,
    documents: 0,
  });

/** What a PARTIAL job could not fill. */
export const GAP_FIELDS = ['policies', 'contact'] as const;
export type GapField = (typeof GAP_FIELDS)[number];
/** Why: the site refused us, or the site does not say. */
export const GAP_REASONS = ['site_blocked', 'not_found'] as const;

const gapSchema = z.object({
  field: z.enum(GAP_FIELDS),
  /** A reason this build does not know reads as not found: never a claim the site blocked us. */
  reason: z.enum(GAP_REASONS).catch('not_found'),
});
export type JobGap = z.infer<typeof gapSchema>;

/** One gap per field, in the server's order; an unknown field is dropped alone. */
export const jobGapsSchema = z
  .array(z.unknown())
  .catch([])
  .default([])
  .transform((rows) => {
    const gaps: JobGap[] = [];
    for (const row of rows) {
      const parsed = gapSchema.safeParse(row);
      if (parsed.success && !gaps.some((g) => g.field === parsed.data.field))
        gaps.push(parsed.data);
    }
    return gaps;
  });

/** `GET /api/onboarding/discover/job?since=` → `{ data }`. 404 NO_JOB before any scan. */
export const discoverJobSchema = z.object({
  jobId: z.string(),
  domain: z.string().catch(''),
  /** A status this build does not know reads as RUNNING: keep polling, never a dead end. */
  status: z.enum(JOB_STATUSES).catch('RUNNING'),
  stage: z.enum(JOB_STAGES).nullable().catch(null),
  startedAt: text,
  heartbeatAt: text,
  finishedAt: text,
  /** Only events after `since`; the server keeps the newest 300. */
  events: listOf(jobEventSchema),
  counts: jobCountsSchema,
  found: jobFoundSchema,
  /** PARTIAL only: what is missing and why. */
  gaps: jobGapsSchema,
  error: z
    .object({ code: z.string(), stage: z.enum(JOB_STAGES).nullable().catch(null) })
    .nullable()
    .catch(null)
    .default(null),
});
export type DiscoverJob = z.infer<typeof discoverJobSchema>;

/** `POST /discover/job` and `/discover/retry` → 202 `{ data }`. */
export const jobStartSchema = z.object({
  jobId: z.string(),
  status: z.enum(JOB_STATUSES).catch('QUEUED'),
  resumed: flag,
});

/** Is the job still doing work? The screen keeps polling while it is. */
export const isLiveJob = (job: Pick<DiscoverJob, 'status'>) =>
  job.status === 'QUEUED' || job.status === 'RUNNING';

// ─── 2. What was learned (editable) ──────────────────────────────────────────

export const POLICY_KINDS = [
  'returns',
  'exchange',
  'shipping',
  'refund',
  'warranty',
  'terms',
  'privacy',
  'other',
] as const;

export const learnedPolicySchema = z.object({
  /** The policy's id is its kind. */
  id: z.string(),
  kind: z.enum(POLICY_KINDS).catch('other'),
  summary: modelText,
  terms: z
    .object({
      windowDays: z.number().nullable().catch(null).default(null),
      exchange: z
        .object({ allowed: z.boolean().nullable().catch(null).default(null), how: modelText })
        .nullable()
        .catch(null)
        .default(null),
      shipping: z
        .object({
          times: modelText,
          costs: modelText,
          // An order total, a NUMBER (Backend's extraction and the employee's guideline
          // read it as one); a string here was dropped to null and erased on save.
          freeOver: z.number().nonnegative().nullable().catch(null).default(null),
        })
        .nullable()
        .catch(null)
        .default(null),
      refund: z
        .object({ method: modelText, days: z.number().nullable().catch(null).default(null) })
        .nullable()
        .catch(null)
        .default(null),
      warranty: z
        .object({ months: z.number().nullable().catch(null).default(null) })
        .nullable()
        .catch(null)
        .default(null),
    })
    .nullable()
    .catch(null)
    .default(null),
  /** A web page (https), "pasted", or "upload:<file name>". */
  sourceUrl: text,
  /** A pasted policy's own words, kept whole. */
  text: text,
});
export type LearnedPolicy = z.infer<typeof learnedPolicySchema>;

export const learnedFaqSchema = z.object({
  id: z.string(),
  q: z.string().transform((s) => plainDashes(s)),
  a: z.string().transform((s) => plainDashes(s)),
  sourceUrl: text,
});
export type LearnedFaq = z.infer<typeof learnedFaqSchema>;

/** `GET /api/onboarding/learned` → `{ data }`; 404 NOT_LEARNED. PATCH answers the same shape. */
export const learnedSchema = z.object({
  domain: text,
  platform: text,
  profile: z
    .object({ name: modelText, industry: modelText, summary: modelText, valueProp: modelText })
    .nullable()
    .catch(null)
    .default(null),
  /** `null`: nothing about products was learned. Not "no products". */
  products: z
    .object({
      count: z.number().int().nonnegative().nullable().catch(null).default(null),
      /** More exist than were counted. */
      more: flag,
      categories: modelTexts,
      priceRange: z
        .object({
          min: z.number().nullable().catch(null).default(null),
          max: z.number().nullable().catch(null).default(null),
          currency: text,
        })
        .nullable()
        .catch(null)
        .default(null),
      highlights: listOf(
        z.object({
          title: z.string().transform((s) => plainDashes(s)),
          url: text,
          price: z.union([z.string(), z.number()]).nullable().catch(null).default(null),
        }),
      ),
      /** Always the store's own feed ("shopify_feed" | "woo_store_api"); a crawl sample is never written here. */
      source: text,
    })
    .nullable()
    .catch(null)
    .default(null),
  policies: listOf(learnedPolicySchema),
  faq: listOf(learnedFaqSchema),
  contact: z
    .object({
      emails: z.array(z.string()).catch([]).default([]),
      phones: z.array(z.string()).catch([]).default([]),
      whatsapp: z.array(z.string()).catch([]).default([]),
      address: modelText,
      hours: modelText,
    })
    .nullable()
    .catch(null)
    .default(null),
  brand: z
    .object({
      personality: modelText,
      voice: modelText,
      tone: modelText,
      style: modelText,
      audience: modelText,
      positioning: modelText,
      vocabulary: modelTexts,
      preferredTerminology: modelTexts,
      forbiddenWords: modelTexts,
      ctaStyle: modelText,
      greetingExample: modelText,
      languages: modelTexts,
    })
    .nullable()
    .catch(null)
    .default(null),
  tools: listOf(z.object({ slug: z.string(), name: z.string().catch('') })),
});
export type Learned = z.infer<typeof learnedSchema>;

/**
 * POST /learned/upload → `{ data: { ...learned, added, partial } }` (Backend
 * e2e8623f): what a file added, and whether only its start was read.
 */
/**
 * After a policy changes, Backend re-syncs the go-live employee's prompt lines
 * in the same request (e7a2b75b). Read as text, not an enum: the screen acts
 * on "customized" and "failed" only, and a new value must never fail the save.
 */
const employeeSyncFields = {
  employeeSync: text,
  warnings: z.array(z.string()).catch([]).default([]),
};

/** PATCH /learned's answer: the learned view, plus the sync for a policy change. */
export const learnedEditSchema = learnedSchema.extend(employeeSyncFields);
export type LearnedEdited = z.infer<typeof learnedEditSchema>;

export const learnedUploadSchema = learnedSchema.extend({
  ...employeeSyncFields,
  added: z
    .object({
      policies: z.array(z.string()).catch([]).default([]),
      faq: count,
      profile: flag,
    })
    .catch({ policies: [], faq: 0, profile: false }),
  /** Kinds the file also had but were already learned: left as they were (Backend 6d90cffb). */
  skipped: z
    .object({ policies: z.array(z.string()).catch([]).default([]) })
    .catch({ policies: [] })
    .default({ policies: [] }),
  partial: flag,
});
export type LearnedUpload = z.infer<typeof learnedUploadSchema>;

/** Where a learned item came from, for the screen to say. */
export type LearnedSource =
  | { readonly kind: 'web'; readonly url: string }
  | { readonly kind: 'pasted' }
  | { readonly kind: 'file'; readonly name: string }
  | null;
export function sourceOf(sourceUrl: string | null): LearnedSource {
  if (!sourceUrl) return null;
  if (sourceUrl === 'pasted') return { kind: 'pasted' };
  if (sourceUrl.startsWith('upload:'))
    return { kind: 'file', name: sourceUrl.slice('upload:'.length) };
  return /^https?:\/\//i.test(sourceUrl) ? { kind: 'web', url: sourceUrl } : null;
}

/** The sections PATCH /learned edits. */
export const LEARNED_SECTIONS = ['policies', 'faq', 'profile', 'contact', 'brand'] as const;
export type LearnedSection = (typeof LEARNED_SECTIONS)[number];

// ─── 3. Systems to connect ───────────────────────────────────────────────────

/** `GET /api/onboarding/integration-suggestions` → `{ data: [...] }`. */
export const integrationSuggestionSchema = z.object({
  slug: z.string(),
  name: z.string().catch(''),
  /** Why it is suggested. Unknown: no why line, never a guessed one. */
  reason: z.enum(['platform', 'detected_on_site']).nullable().catch(null),
  /** Where the tool was seen on the site, when the server knows. */
  evidenceUrl: text,
  connected: flag,
});
export type IntegrationSuggestion = z.infer<typeof integrationSuggestionSchema>;
export const integrationSuggestionsSchema = listOf(integrationSuggestionSchema);

// ─── 4. Go live, and the test ────────────────────────────────────────────────

/** `POST /api/onboarding/go-live { employeeName?, confirm: true }` → `{ data }`. Idempotent. */
export const goLiveSchema = z.object({
  employee: z.object({ id: z.string(), name: z.string(), status: z.string().catch('') }),
  channels: listOf(
    z.object({
      id: z.string(),
      type: z.string(),
      displayName: text,
      routed: flag,
      /**
       * Can a customer write there NOW (Backend be07d3b2)? A website widget
       * whose code was never seen, or a shop whose theme embed is off, waits
       * for install. Unknown reads as waiting: never claimed live.
       */
      reach: z.enum(['live', 'waiting_for_install']).catch('waiting_for_install'),
    }),
  ),
  knowledgeBases: count,
  policiesApplied: count,
  tools: z
    .object({
      platform: text,
      /** READ tools only at go-live (Backend's decision): looking up orders, never changing them. */
      granted: z.array(z.string()).catch([]).default([]),
    })
    .catch({ platform: null, granted: [] }),
  warnings: z.array(z.string()).catch([]).default([]),
  /**
   * A paid plan not paid yet (Backend 5c073c64): everything is set up, and
   * the employee answers no one until payment clears. Unknown reads as not.
   */
  paymentRequired: flag,
  test: z
    .object({ suggestedQuestion: text, suggestedOrderQuestion: text })
    .catch({ suggestedQuestion: null, suggestedOrderQuestion: null })
    .default({ suggestedQuestion: null, suggestedOrderQuestion: null }),
});
export type GoLive = z.infer<typeof goLiveSchema>;

// ─── Step 4's questions: what was learned, one fact at a time ─────────────────

/**
 * Onboarding A (Omer via the Supervisor, 2026-12-06): up to 8 facts GOTCHA
 * will say to customers, each confirmed, rejected or corrected by the owner.
 * The contract is Frontend's proposal (plans message, 06.12); Backend has not
 * built it yet. 404 on the GET: a server without it - the old review stays.
 */
export const FACT_CATEGORIES = [
  'shipping',
  'returns',
  'exchange',
  'hours',
  'payments',
  'warranty',
  'sizes',
  'contact',
  'other',
] as const;
export type FactCategory = (typeof FACT_CATEGORIES)[number];

export const FACT_VERDICTS = ['confirmed', 'rejected', 'corrected'] as const;
export type FactVerdict = (typeof FACT_VERDICTS)[number];

/** The longest correction the owner may write (the route's limit). */
export const FACT_TEXT_MAX = 2000;

/** Where a card's fact came from. `history`: the imported WhatsApp/Instagram chats (ai, 06.12). */
export const FACT_SOURCES = ['website', 'shopify', 'woocommerce', 'upload', 'history'] as const;
/**
 * Kinds whose `title` is the owner's own words (a page of their site, a file they named). The
 * others carry the platform's or our label, in English whatever the workspace speaks: not drawn.
 */
export const TITLED_FACT_SOURCES: readonly (typeof FACT_SOURCES)[number][] = ['website', 'upload'];

export const factCardSchema = z.object({
  id: z.string().min(1),
  category: z.enum(FACT_CATEGORIES).catch('other'),
  order: z.number().catch(0).default(0),
  /** The fact as GOTCHA will say it, one sentence in the workspace's language. Empty on a missing card. */
  statement: modelText.transform((s) => s ?? ''),
  details: listOf(z.object({ label: z.string().min(1), value: z.string().min(1) })).transform(
    (rows) => rows.slice(0, 4),
  ),
  source: z
    .object({
      /** An unknown kind drops the line: never a wrong "From your website". */
      kind: z.enum(FACT_SOURCES),
      url: text,
      title: text,
    })
    .nullable()
    .catch(null)
    .default(null),
  /** Nothing was found for this category: the owner can only tell it, or skip it. */
  missing: flag,
  answer: z
    .object({ verdict: z.enum(FACT_VERDICTS), text, at: text })
    .nullable()
    .catch(null)
    .default(null),
});
export type FactCard = z.infer<typeof factCardSchema>;

export const factCardsSchema = z.object({
  /** `preparing`: the scan or the store import is still running - asked again with backoff. */
  status: z.enum(['preparing', 'ready', 'none']).catch('ready'),
  cards: listOf(factCardSchema).transform((cards) => [...cards].sort((a, b) => a.order - b.order)),
});
export type FactCards = z.infer<typeof factCardsSchema>;

export const factAnswerSchema = z.object({
  card: factCardSchema,
  effect: z
    .object({
      knowledge: z.enum(['written', 'removed', 'unchanged']).catch('unchanged'),
      rule: z.enum(['created', 'updated', 'none', 'pending']).catch('none'),
    })
    .catch({ knowledge: 'unchanged', rule: 'none' })
    .default({ knowledge: 'unchanged', rule: 'none' }),
});
export type FactAnswer = z.infer<typeof factAnswerSchema>;

// ─── The step reached ────────────────────────────────────────────────────────

/** The four steps the column shows (Omer, 2026-10-23); website and reading are both "learn". */
export const SHELL_STEPS = ['learn', 'systems', 'channels', 'live'] as const;
export type ShellStep = (typeof SHELL_STEPS)[number];

/** The step saved on the server (Backend's enum); `done` is past the last screen. */
export const SAVED_STEPS = ['website', 'reading', 'systems', 'channels', 'live', 'done'] as const;
export type SavedStep = (typeof SAVED_STEPS)[number];
/** `GET /api/onboarding/step` → `{ data: { step } }`; one this build does not know is none. */
export const savedStepSchema = z.object({
  step: z.enum(SAVED_STEPS).nullable().catch(null).default(null),
});

/**
 * GET /api/onboarding/step (Backend 92196d5d): the step, and the employee
 * go-live made - `null` before go-live, or once it was deleted.
 */
export const stepReadSchema = savedStepSchema.extend({
  employee: z
    .object({ id: z.string(), name: z.string(), status: z.string().catch('') })
    .nullable()
    .catch(null)
    .default(null),
});
export type StepRead = z.infer<typeof stepReadSchema>;

/** The four steps, as routes (website and reading are both step 1). */
export const ONBOARDING_V2_STEPS = ['website', 'reading', 'systems', 'channels', 'live'] as const;
export type OnboardingV2Step = (typeof ONBOARDING_V2_STEPS)[number];
