import { z } from 'zod';

import { replyTemplateSchema } from './inbox';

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
  displayName: text,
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
});
export type ReachOption = z.infer<typeof reachOptionSchema>;

/** `GET /api/contacts/:id/reach` → `{ data: ReachOption[] }`; the client unwraps `data`. */
export const reachSchema = listOf(reachOptionSchema);

/** `POST /api/contacts/initiate-conversation` → 201, or 200 with `replayed` beside `data`: read raw. */
export const outboundStartSchema = z.object({
  data: z.object({ conversation: z.object({ id: z.string().min(1) }) }),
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
  if (option.mode === 'free') return 'text';
  if (option.mode === 'template_only') return 'template';
  return null;
}
