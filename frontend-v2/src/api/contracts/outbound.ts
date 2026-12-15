import { z } from 'zod';

import { replyTemplateSchema } from './inbox';
import { realName } from '@/lib/customer-label';

/**
 * Writing to one customer from the inbox (Backend 8a8adeefc, on dev from 91c19c4dd): find the person,
 * read where they can be written to NOW, send. The conversation service, `/api/contacts/*`.
 *
 * ★ The server decides what may be sent: the window (B7), opt-out, a connected account, the number's
 *   approved templates. This screen draws its answer and never second-guesses it; a send it refuses
 *   is re-read, not retried.
 */

const text = z.string().nullable().catch(null).default(null);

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

/** The route answers nothing under two characters. */
export const SEARCH_MIN = 2;
/** The route's own caps (`BODY_MAX`, `SUBJECT_MAX`). */
export const OUTBOUND_BODY_MAX = 4096;
export const OUTBOUND_SUBJECT_MAX = 200;

/**
 * One person: their contact rows folded by `personId` (`id` is the person's, or the one row's).
 * Each channel row has its own `contactId`; reach takes any of them and reads the person's rows.
 */
export const personHitSchema = z.object({
  id: z.string().min(1),
  displayName: text.transform(realName),
  phone: text,
  email: text,
  avatarUrl: text,
  channels: listOf(
    z.object({ contactId: z.string().min(1), channel: z.string().min(1), address: z.string() }),
  ).refine((rows) => rows.length > 0),
});
export type PersonHit = z.infer<typeof personHitSchema>;

/** `GET /api/contacts/search` - `data` sits BESIDE `nextCursor`: read raw. */
export const personSearchSchema = z.object({
  data: listOf(personHitSchema),
  nextCursor: text,
});

export const REACH_MODES = ['free', 'template_only', 'closed'] as const;
export type ReachMode = (typeof REACH_MODES)[number];

/** A template of one number. `body` null: the route did not send its text, so it cannot be shown. */
export const reachTemplateSchema = replyTemplateSchema.extend({
  body: z.string().min(1).nullable().catch(null).default(null),
});
export type ReachTemplate = z.infer<typeof reachTemplateSchema>;

/**
 * A WhatsApp number's health (Backend 71bd424af, night item 1): Meta's state of the number, cached
 * ten minutes, and the payment block (a send failed with 131042 in the last 24 hours). Meta exposes
 * no credit level. Absent on every other channel, and on a server before it: nothing is said.
 */
export const NUMBER_HEALTH_STATES = ['available', 'limited', 'blocked', 'unknown'] as const;
export const numberHealthSchema = z.object({
  state: z.enum(NUMBER_HEALTH_STATES).catch('unknown'),
  /** Templates are refused (409 PAYMENT_ISSUE); a free reply inside the window still goes. */
  noCredit: z.boolean().catch(false),
  /** Meta limited the number: a send goes, with a warning. */
  metaWarning: z.boolean().catch(false),
  /** Meta blocked the number: nothing goes (409 NUMBER_BLOCKED). */
  metaBlocked: z.boolean().catch(false),
});
export type NumberHealth = z.infer<typeof numberHealthSchema>;

/**
 * One (channel row × connected number/page/mailbox). `mode` null with a `refusal`: nothing may be
 * sent there. An unknown mode reads as null - never a guess that text may go.
 */
export const reachOptionSchema = z.object({
  /** Null only for a typed address that is no contact yet (`reach-for-address`). */
  contactId: z.string().min(1).nullable(),
  channel: z.string().min(1),
  address: z.string().catch(''),
  channelAccountId: text,
  accountName: text,
  mode: z.enum(REACH_MODES).nullable().catch(null).default(null),
  window: z
    .object({
      closesAt: text,
      humanAgent: z.boolean().catch(false).default(false),
    })
    .nullable()
    .catch(null)
    .default(null),
  /** OPTED_OUT | BROWSER_ONLY | NO_CONNECTED_ACCOUNT, or one we do not know yet. */
  refusal: text,
  templates: listOf(reachTemplateSchema),
  needsSubject: z.boolean().catch(false).default(false),
  /** The open conversation a send here continues (asked of Backend 06.12); null when none or not sent. */
  openConversationId: text,
  health: numberHealthSchema.nullable().catch(null).default(null),
});
export type ReachOption = z.infer<typeof reachOptionSchema>;

/** `GET /api/contacts/:id/reach` → `{ data: ReachOption[] }`; the client unwraps `data`. */
export const reachSchema = listOf(reachOptionSchema);

/** `POST /api/contacts/initiate-conversation` → 201, or 200 with `replayed` beside `data`: read raw. */
export const outboundStartSchema = z.object({
  data: z.object({
    conversation: z.object({ id: z.string().min(1) }),
    /** It went, and the number has a problem: PAYMENT_ISSUE or NUMBER_LIMITED (Backend 71bd424af). */
    warning: z.string().optional().catch(undefined),
  }),
});

/** The channels an address can be TYPED for: an Instagram or Messenger id comes only from the customer. */
export const EMAIL_CHANNELS = ['GMAIL', 'OUTLOOK', 'EMAIL'] as const;

/**
 * What a typed line could be written to: a phone (WhatsApp, which wants E.164 - the server says so if
 * it is not) or an email address. `null`: a name to search for, nothing more. Pure.
 */
export function typedAddress(line: string): 'phone' | 'email' | null {
  const v = line.trim();
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) return 'email';
  if (/^\+?\d[\d\s().-]{6,}$/.test(v) && v.replace(/\D/g, '').length >= 7) return 'phone';
  return null;
}

/** May something be sent on this option now - and what. */
export function sendableAs(option: ReachOption): 'text' | 'template' | null {
  if (option.refusal !== null || option.channelAccountId === null) return null;
  // ★ A number Meta blocked sends nothing; one with no credit sends no template (night item 1).
  if (option.health?.metaBlocked) return null;
  if (option.mode === 'free') return 'text';
  if (option.mode === 'template_only') return option.health?.noCredit ? null : 'template';
  return null;
}

/**
 * What the screen says about the number before anything is pressed. `null`: nothing to say.
 * - blocked: Meta blocked it, nothing goes.
 * - noCredit: a template is needed and the number cannot pay for one.
 * - paymentWarning: inside the window an ordinary message still goes; templates would not.
 * - metaWarning: Meta limited it; it still sends.
 */
export type HealthNote = 'blocked' | 'noCredit' | 'paymentWarning' | 'metaWarning';

export function healthNoteOf(option: ReachOption): HealthNote | null {
  const h = option.health;
  if (!h) return null;
  if (h.metaBlocked) return 'blocked';
  if (h.noCredit) return option.mode === 'free' ? 'paymentWarning' : 'noCredit';
  if (h.metaWarning) return 'metaWarning';
  return null;
}
