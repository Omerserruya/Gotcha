/**
 * Meta's reason for a template it refused, in words (Supervisor, 04.12).
 *
 * The platform stores `rejectionReason` in four shapes (conversation sync and
 * the webhook):
 *
 *   `INCORRECT_CATEGORY`               Meta's `rejected_reason` code, bare
 *   `[PAUSED] …`, `[DISABLED]`, …      a Meta state our enum lacks, then its reason
 *   `Meta suggested category: X`       template_correct_category_detection
 *   anything else                      Meta's own text
 *
 * A known code or state is said in the catalogue's words. Anything else is
 * kept as Meta wrote it, marked `raw` so the screen isolates it left to right:
 * an English code in a Hebrew line otherwise lands at the line's start.
 */

/** Meta's `rejected_reason` values (Graph API, message templates). */
export const META_REJECTION_CODES = [
  'ABUSIVE_CONTENT',
  'INCORRECT_CATEGORY',
  'INVALID_FORMAT',
  'PROMOTIONAL',
  'SCAM',
  'TAG_CONTENT_MISMATCH',
  'NONE',
] as const;
export type MetaRejectionCode = (typeof META_REJECTION_CODES)[number];

/** The Meta states the webhook writes in brackets (PAUSED, DISABLED, FLAGGED). */
export const META_HELD_STATES = ['PAUSED', 'DISABLED', 'FLAGGED'] as const;
export type MetaHeldState = (typeof META_HELD_STATES)[number];

/** The categories Meta suggests. */
export const META_CATEGORIES = ['MARKETING', 'UTILITY', 'AUTHENTICATION'] as const;
export type MetaCategory = (typeof META_CATEGORIES)[number];

export type ReasonPart =
  | { readonly kind: 'code'; readonly code: MetaRejectionCode }
  | { readonly kind: 'state'; readonly state: MetaHeldState }
  | { readonly kind: 'suggested'; readonly category: MetaCategory }
  | { readonly kind: 'suggestedRaw'; readonly category: string }
  /** Meta's own words, or a code this list does not know: shown as written, isolated LTR. */
  | { readonly kind: 'raw'; readonly text: string };

const among = <T extends string>(list: readonly T[], value: string): value is T =>
  (list as readonly string[]).includes(value);

const SUGGESTED = /^Meta suggested category:\s*(.+)$/i;
const BRACKETED = /^\[([A-Z_]+)\]\s*(.*)$/;

/** One reason, or the empty list for none. */
function reasonParts(text: string): ReasonPart[] {
  const t = text.trim();
  if (!t) return [];
  const code = t.toUpperCase();
  if (among(META_REJECTION_CODES, code)) return [{ kind: 'code', code }];
  return [{ kind: 'raw', text: t }];
}

/** The stored reason as parts, in reading order; empty for none at all. */
export function parseMetaReason(raw: string | null | undefined): readonly ReasonPart[] {
  const text = (raw ?? '').trim();
  if (!text) return [];
  const suggested = SUGGESTED.exec(text);
  if (suggested) {
    const category = suggested[1]!.trim().toUpperCase();
    return [
      among(META_CATEGORIES, category)
        ? { kind: 'suggested', category }
        : { kind: 'suggestedRaw', category: suggested[1]!.trim() },
    ];
  }
  const bracketed = BRACKETED.exec(text);
  if (bracketed && among(META_HELD_STATES, bracketed[1]!)) {
    return [
      { kind: 'state', state: bracketed[1]! as MetaHeldState },
      ...reasonParts(bracketed[2]!),
    ];
  }
  return reasonParts(text);
}

/** Left-to-right isolate, for a string with no element to carry `dir`. */
export const isolateLtr = (text: string) => `⁦${text}⁩`;

type Say = (key: string, values?: Record<string, string>) => string;

/**
 * The reason as one sentence, for a place that takes a string (a catalogue
 * value): known parts in words, the rest isolated LTR. `say` reads the
 * `templates.metaReason` keys.
 */
export function metaReasonText(raw: string | null | undefined, say: Say): string {
  return parseMetaReason(raw)
    .map((part) => partText(part, say, isolateLtr))
    .join(' ');
}

/** One part's words; `wrapRaw` marks what is shown as Meta wrote it. */
export function partText(part: ReasonPart, say: Say, wrapRaw: (text: string) => string): string {
  switch (part.kind) {
    case 'code':
      return say(`code.${part.code}`);
    case 'state':
      return say(`state.${part.state}`);
    case 'suggested':
      return say('suggested', { category: say(`category.${part.category}`) });
    case 'suggestedRaw':
      return say('suggested', { category: wrapRaw(part.category) });
    case 'raw':
      return wrapRaw(part.text);
  }
}
