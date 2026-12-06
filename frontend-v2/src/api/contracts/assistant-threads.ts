import { z } from 'zod';

import { safeInternalPath } from '@/lib/safe-url';

/**
 * Home's conversations - `/api/assistant/threads` (assistant-threads-v1,
 * Backend aef95f69 + 6a4fd095).
 *
 * Read strictly where a wrong reading would mislead (a status, an event's
 * order key) and forgivingly where a field is decoration (a step's duration,
 * the suggestions): one malformed suggestion must not reject a whole thread.
 */

/** Fired when a thread is created, titled, renamed or deleted - Recent in the rail reads again. */
export const THREADS_CHANGED = 'gotcha:threads-changed';

/**
 * The event's detail when Recent changed one - so Home follows a rename, or
 * a delete of the thread it is showing (back to the live Home). Home's own
 * changes send none: it already knows.
 */
export interface ThreadsChange {
  readonly id: string;
  readonly title?: string;
  readonly deleted?: true;
}

export const SCOPE_RANGES = ['this_week', 'last_7', 'last_30'] as const;
export type ScopeRange = (typeof SCOPE_RANGES)[number];

const rangeSchema = z.union([
  z.enum(SCOPE_RANGES),
  z.object({ custom: z.object({ from: z.string(), to: z.string() }) }),
]);

export const scopeSchema = z.object({
  range: rangeSchema,
  channels: z.union([z.literal('all'), z.array(z.string())]),
});
export type ThreadScope = z.infer<typeof scopeSchema>;

/** The route's own default (§1). */
export const DEFAULT_SCOPE: ThreadScope = { range: 'last_7', channels: 'all' };

export const threadSchema = z.object({
  id: z.string(),
  /** `null` until the first answer titles it. */
  title: z.string().nullable(),
  scope: scopeSchema.catch(DEFAULT_SCOPE),
  /**
   * The scope as the dates the assistant uses today (Backend b7f5faaf): UTC
   * days, `YYYY-MM-DD`. Absent from an older service - then the chip says
   * the range in words only.
   */
  scopeDates: z.object({ from: z.string(), to: z.string() }).nullable().catch(null).default(null),
  /**
   * A thread about one approval request (design 03, ai 9a86bfac): on create,
   * GET and the list, and kept by a scope PATCH. The assistant there can
   * only explain the request - no tool decides it.
   */
  context: z
    .object({ approvalId: z.string().min(1) })
    .nullable()
    .catch(null)
    .default(null),
});
export type Thread = z.infer<typeof threadSchema>;

export const STEP_STATES = ['running', 'done', 'failed', 'waiting_approval'] as const;

export const threadStepSchema = z.object({
  id: z.string(),
  text: z.string(),
  status: z.enum(STEP_STATES),
  durationMs: z.number().nonnegative().nullable().catch(null).default(null),
  approvalRequestId: z.string().nullable().catch(null).default(null),
});
export type ThreadStep = z.infer<typeof threadStepSchema>;

/* ── Stage 2 (§9): answers that come back as work. Numbers from the server, never the model. ── */

const partialSchema = z
  .union([
    z.object({ reason: z.literal('capped'), cap: z.number() }),
    z.object({ reason: z.literal('store_limit') }),
  ])
  .nullable()
  .catch(null)
  .default(null);
const unitSchema = z.enum(['count', 'currency', 'percent']).catch('count').default('count');
const link = z.string().nullable().catch(null).default(null);

const blockBase = {
  id: z.string(),
  title: z.string(),
  sourceId: z.string().nullable().catch(null).default(null),
  deepLink: link,
  partial: partialSchema,
};

export const chartBlockSchema = z.object({
  ...blockBase,
  type: z.literal('chart'),
  kind: z.enum(['bar', 'line']).catch('bar'),
  x: z.object({ kind: z.enum(['day', 'category']), values: z.array(z.string()) }),
  series: z.array(z.object({ key: z.string(), label: z.string(), values: z.array(z.number()) })),
  unit: unitSchema,
  currency: z.string().nullable().catch(null).default(null),
  highlight: z.array(z.string()).catch([]).default([]),
});

export const breakdownBlockSchema = z.object({
  ...blockBase,
  type: z.literal('breakdown'),
  items: z.array(
    z.object({ key: z.string(), label: z.string(), value: z.number(), share: z.number() }),
  ),
  total: z.number().nullable().catch(null).default(null),
  unit: unitSchema,
  currency: z.string().nullable().catch(null).default(null),
  other: z.object({ label: z.string(), value: z.number() }).nullable().catch(null).default(null),
  /** Intent / sentiment: recorded for `covered` of `of` - never a distribution over all. */
  coverage: z.object({ covered: z.number(), of: z.number() }).nullable().catch(null).default(null),
});

export const recordItemSchema = z.object({
  id: z.string(),
  title: z.string(),
  subtitle: z.string().nullable().catch(null).default(null),
  meta: z.string().nullable().catch(null).default(null),
  /** A conversation row's last message (Backend §9.2) - the customer's words. */
  preview: z.string().nullable().catch(null).default(null),
  deepLink: link,
});
export type RecordItem = z.infer<typeof recordItemSchema>;

export const recordListBlockSchema = z.object({
  ...blockBase,
  type: z.literal('record_list'),
  kind: z.string(),
  items: z.array(recordItemSchema),
  total: z.number().nullable().catch(null).default(null),
  hasMore: z.boolean().catch(false).default(false),
});

export const recordBlockSchema = z.object({
  ...blockBase,
  type: z.literal('record'),
  kind: z.string(),
  fields: z.array(z.object({ key: z.string(), label: z.string(), value: z.string() })),
});

/**
 * ★ A READ result (Backend, 29.11; the Command Center's card d): a compact
 * table of what was read, each row to its screen, and "more" to the whole
 * list. It has no id or source of its own: it is named by its kind and title,
 * and its "more" is the block's link, as every block's is.
 */
export const READ_COLUMN_TYPES = ['text', 'number', 'date'] as const;
export const readResultBlockSchema = z
  .object({
    type: z.literal('read_result'),
    kind: z.string().catch(''),
    title: z.string().catch(''),
    columns: z.array(
      z.object({
        key: z.string(),
        label: z.string().catch(''),
        type: z.enum(READ_COLUMN_TYPES).catch('text'),
      }),
    ),
    rows: z
      .array(
        z.object({
          cells: z.record(z.string(), z.union([z.string(), z.number(), z.null()]).catch(null)),
          linkPath: link,
        }),
      )
      .catch([]),
    moreLinkPath: link,
  })
  .transform((block) => ({
    ...block,
    id: `read:${block.kind}:${block.title}`,
    sourceId: null,
    deepLink: block.moreLinkPath,
    partial: null,
  }));

export const blockSchema = z.union([
  chartBlockSchema,
  breakdownBlockSchema,
  recordListBlockSchema,
  recordBlockSchema,
  readResultBlockSchema,
]);
export type AnswerBlock = z.infer<typeof blockSchema>;

/**
 * ★ A plan this answer proposed (Backend 26b04e52, G5): one approval request,
 * as a block - `{ type: "proposal", approvalRequestId, summary, steps, state }`.
 * No id, title or sourceId: the request's id names it. `summary` and each
 * step's are the plan's own stored words, said to the thread's owner, in the
 * turn's language; `target` is ids only, or null.
 *
 * `state` streams and saves as `pending`; a thread READ returns the approval's
 * state at that moment, since the decision and the expiry happen elsewhere and
 * never call back. Read apart from the answer's other blocks (it has no `id`,
 * and it is decided, not looked at), so it is its own list on the message.
 */
export const PROPOSAL_STATES = ['pending', 'approved', 'rejected', 'expired', 'executed'] as const;
export type ProposalState = (typeof PROPOSAL_STATES)[number];

const proposalTargetSchema = z.object({
  conversationId: z.string().min(1).optional().catch(undefined),
  customerId: z.string().min(1).optional().catch(undefined),
  assigneeId: z.string().min(1).optional().catch(undefined),
  questionId: z.string().min(1).optional().catch(undefined),
});
export type ProposalTarget = z.infer<typeof proposalTargetSchema>;

export const proposalBlockSchema = z.object({
  type: z.literal('proposal'),
  approvalRequestId: z.string().min(1),
  summary: z.string().catch(''),
  steps: z
    .array(
      z.object({
        summary: z.string().catch(''),
        target: proposalTargetSchema.nullable().catch(null).default(null),
      }),
    )
    .catch([])
    .default([]),
  // One this screen has no words for reads as the safe one: still waiting.
  state: z.enum(PROPOSAL_STATES).catch('pending'),
});
export type ProposalBlock = z.infer<typeof proposalBlockSchema>;

/**
 * A request's state as the block names it - the same rule as Backend's
 * `proposalStateOf`, so a re-read here and a thread read there agree. `null`
 * for a status it does not map (CANCELLED): keep what was shown.
 */
export function proposalStateOf(
  approval: {
    readonly status: string;
    readonly executionState: string;
    readonly expiresAt: string;
  },
  now: Date = new Date(),
): ProposalState | null {
  switch (approval.status) {
    case 'PENDING':
      return Date.parse(approval.expiresAt) <= now.getTime() ? 'expired' : 'pending';
    case 'APPROVED':
      return approval.executionState === 'SUCCEEDED' ? 'executed' : 'approved';
    case 'REJECTED':
      return 'rejected';
    case 'EXPIRED':
      return 'expired';
    default:
      return null;
  }
}

/* ── The Command Center (Omer, 29.11): what the assistant does, decided in the conversation. ── */

/**
 * ★★ An ACTION block (Backend, 29.11): one thing the assistant will do once
 * the thread's owner says yes. Nothing goes to Approvals; it is decided here,
 * through `POST …/messages/:messageId/actions/:actionId` `{ decision }`.
 *
 * `presentation` comes from the server on every block, so this screen never
 * maps kinds to faces:
 *   write        add_rule, add_knowledge, set_business_hours, ...: what will
 *                change, `before` (null for a new item) and `after`
 *   reply        reply_to_customer: the exact words, to whom, the conversation
 *   connect      connect_channel, connect_integration: the app's own connect
 *                screen; no decision is posted, the block stays `proposed`
 *   destructive  `confirmWord`, typed exactly (case-sensitive) to confirm
 *
 * Read forgivingly, every field but the id and the state's domain: one this
 * screen cannot read is a card with fewer words, never a lost answer. A state
 * it has no words for is `unknown`, drawn with no buttons. A presentation it
 * has no face for is `write`, the plain one: the server still holds every rule
 * (a destructive confirm without its word is a 422, not a run).
 */
export const ACTION_STATES = [
  'proposed',
  'running',
  'done',
  'failed',
  'declined',
  'expired',
] as const;
export type ActionState = (typeof ACTION_STATES)[number] | 'unknown';

export const ACTION_PRESENTATIONS = ['write', 'reply', 'connect', 'destructive'] as const;
export type ActionPresentation = (typeof ACTION_PRESENTATIONS)[number];

/** Present and not empty, or absent. */
const someText = z.string().min(1).optional().catch(undefined);
/** A path inside this app ("/channels?connect=whatsapp"), never a URL elsewhere. */
const inAppPath = z
  .string()
  .optional()
  .catch(undefined)
  .transform((p) => safeInternalPath(p) ?? undefined);

export const actionFieldSchema = z.object({
  key: z.string(),
  label: z.string().catch(''),
  value: z.string().catch(''),
});
export type ActionField = z.infer<typeof actionFieldSchema>;

const fieldsOf = z.array(z.unknown()).transform((items) =>
  items.flatMap((item) => {
    const parsed = actionFieldSchema.safeParse(item);
    return parsed.success ? [parsed.data] : [];
  }),
);

/** A block whose details cannot be read: no target, no fields, no paths. */
const NO_DETAILS = {
  target: null,
  before: null,
  after: [],
  conversationPath: undefined,
  connectPath: undefined,
};

export const actionBlockSchema = z.object({
  type: z.literal('action'),
  actionId: z.string().min(1),
  kind: z.string().catch(''),
  presentation: z.enum(ACTION_PRESENTATIONS).catch('write'),
  summary: z.string().catch(''),
  details: z
    .object({
      /* write and connect */
      target: z
        .object({
          type: z.string().catch(''),
          id: z.string().nullable().catch(null).default(null),
          slug: someText,
          label: z.string().catch(''),
        })
        .nullable()
        .catch(null)
        .default(null),
      /* write: `null` before is a new item */
      before: fieldsOf.nullable().catch(null).default(null),
      after: fieldsOf.catch([]).default([]),
      /* reply */
      conversationId: someText,
      customerName: someText,
      channel: someText,
      text: z.string().optional().catch(undefined),
      conversationPath: inAppPath,
      /* connect */
      connectPath: inAppPath,
      /* learn_from_replies (item 6) */
      dateFrom: someText,
      dateTo: someText,
    })
    .catch(NO_DETAILS)
    .default(NO_DETAILS),
  state: z
    .string()
    .catch('')
    .transform((s): ActionState =>
      (ACTION_STATES as readonly string[]).includes(s) ? (s as ActionState) : 'unknown',
    ),
  result: z
    .union([
      z.object({
        targetType: z.string(),
        targetId: z.string(),
        label: z.string().catch(''),
        /** Where the result lives, an app path (Backend, 29.11); preferred over our map. */
        linkPath: inAppPath,
      }),
      z.object({ reason: z.string() }),
    ])
    .nullable()
    .catch(null)
    .default(null),
  decidedAt: z.string().nullable().catch(null).default(null),
  confirmWord: someText,
});
export type ActionBlock = z.infer<typeof actionBlockSchema>;

/** `POST …/actions/:actionId` → `{ block }` (200, 202). */
export const actionDecisionSchema = z.object({ block: actionBlockSchema });

export const sourceSchema = z.object({
  id: z.string(),
  label: z.string(),
  kind: z.string(),
  count: z.number().nullable().catch(null).default(null),
  deepLink: link,
});
export type AnswerSource = z.infer<typeof sourceSchema>;

/**
 * Each block read on its own: one this screen does not know (a type added
 * later) or cannot read is left out - never the whole message rejected.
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

/** `GET …/sources/:sourceId/records?cursor=` - 25 a page, the caller's current visibility. */
export const sourceRecordsSchema = z.object({
  data: z.array(recordItemSchema),
  nextCursor: z.string().nullable().catch(null).default(null),
});

export const MESSAGE_STATES = ['done', 'streaming', 'cancelled', 'failed'] as const;

/**
 * The language a turn was written in (Backend d43ba57c): the question's, or
 * the request's when the question had none. Its own chrome follows it - the
 * page's stays the interface's. One this screen has no words for is read as
 * absent: the interface's language, as before.
 */
export const TURN_LANGS = ['he', 'en'] as const;
export type TurnLang = (typeof TURN_LANGS)[number];
const turnLang = z.enum(TURN_LANGS).optional().catch(undefined);

/*
 * `blocks` is read three times: the answer's blocks, its proposals, and its
 * actions (the Command Center). Each list keeps what it can read and drops
 * the rest, so none rejects another.
 */
export const threadMessageSchema = z.preprocess(
  (raw) =>
    raw !== null && typeof raw === 'object'
      ? {
          ...raw,
          proposals: (raw as { blocks?: unknown }).blocks,
          actions: (raw as { blocks?: unknown }).blocks,
        }
      : raw,
  z.object({
    id: z.string(),
    role: z.enum(['user', 'assistant']),
    text: z.string(),
    status: z.enum(MESSAGE_STATES),
    steps: z.array(threadStepSchema).catch([]).default([]),
    suggestions: z.array(z.string()).catch([]).default([]),
    runId: z.string().nullable().catch(null).default(null),
    blocks: eachOf(blockSchema),
    proposals: eachOf(proposalBlockSchema),
    actions: eachOf(actionBlockSchema),
    sources: eachOf(sourceSchema),
    /** On an assistant message; absent when its question had no clear language. */
    lang: turnLang,
  }),
);
export type ThreadMessage = z.infer<typeof threadMessageSchema>;

/** `GET /threads` - `data` beside `nextCursor`, so read raw. */
export const threadListSchema = z.object({
  data: z.array(z.object({ id: z.string(), title: z.string().nullable() })),
  nextCursor: z.string().nullable().catch(null).default(null),
});
export type ThreadListItem = z.infer<typeof threadListSchema>['data'][number];

/** `GET /threads/:id` - everything needed to rebuild the screen. */
export const threadDetailSchema = z.object({
  thread: threadSchema,
  messages: z.array(threadMessageSchema),
  activeRun: z
    .object({ runId: z.string(), messageId: z.string(), lastEventId: z.string().nullable() })
    .nullable(),
});
export type ThreadDetail = z.infer<typeof threadDetailSchema>;

/* ── The stream (§3): the event's NAME says what it is; `data` has no type field. ── */

const EVENT_SCHEMAS = {
  'run.start': z.object({
    runId: z.string(),
    userMessageId: z.string(),
    messageId: z.string(),
    lang: turnLang,
  }),
  'step.start': z.object({ stepId: z.string(), text: z.string() }),
  'step.done': z.object({
    stepId: z.string(),
    status: z.enum(['done', 'failed', 'waiting_approval']),
    durationMs: z.number().nonnegative().nullable().catch(null).default(null),
    approvalRequestId: z.string().nullable().catch(null).default(null),
  }),
  'text.delta': z.object({ text: z.string() }),
  suggestions: z.object({ items: z.array(z.string()) }),
  'thread.title': z.object({ title: z.string() }),
  error: z.object({ code: z.string(), message: z.string().optional() }),
  block: z.object({ block: blockSchema }),
  /*
   * A proposal made during an answer: an approval request's plan, or (Backend,
   * 29.11) a Command Center action block on the same event, kept by its actionId.
   */
  proposal: z.object({ block: z.union([proposalBlockSchema, actionBlockSchema]) }),
  /** An action proposed, and (a long one, learning) its final block later on the same stream. */
  action: z.object({ block: actionBlockSchema }),
  sources: z.object({ items: eachOf(sourceSchema) }),
  'message.done': z.object({
    messageId: z.string(),
    status: z.enum(['done', 'cancelled', 'failed']),
  }),
} as const;

type EventName = keyof typeof EVENT_SCHEMAS;
export type ThreadEvent = {
  [K in EventName]: { readonly name: K; readonly data: z.infer<(typeof EVENT_SCHEMAS)[K]> };
}[EventName];

/** One frame as an event, or `null` for one this screen does not know (the backend may add some). */
export function parseThreadEvent(name: string | undefined, raw: string): ThreadEvent | null {
  if (!name || !(name in EVENT_SCHEMAS)) return null;
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return null;
  }
  const parsed = EVENT_SCHEMAS[name as EventName].safeParse(json);
  return parsed.success ? ({ name, data: parsed.data } as ThreadEvent) : null;
}

/**
 * An event id is `<runId>:<seq>`, seq from 1 and gapless (§3). The sequence
 * is what makes a resume safe: anything at or below the last one seen is a
 * replay, and is not applied twice.
 */
export function eventSeq(id: string | undefined): number | null {
  if (!id) return null;
  const seq = Number(id.slice(id.lastIndexOf(':') + 1));
  return Number.isInteger(seq) && seq > 0 ? seq : null;
}
