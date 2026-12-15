/**
 * ★★ WHO A CONVERSATION IS WITH, AS ONE CHAIN FOR EVERY SURFACE.
 *
 * Prod, 2026-11-17: about 2,676 conversations have no `customerName` (mostly
 * ones the business started from its phone, and imports). The list and the
 * phone header said "Someone" on every one of them, while the alerts already
 * fell back to the handle. Two surfaces, two answers about the same person.
 *
 * The chain: the stored name → the handle the conversation arrived on, read
 * as a person reads it → nothing (the caller says "Someone" only then).
 *
 * ⚠ The list row carries `contactId` only, not a contact's name, so there is
 *   no "linked person" step yet. When the route sends one, it goes between
 *   the two.
 */

/** Channels whose handle is a phone number. Any other handle is shown as it came. */
const PHONE_CHANNELS = new Set(['WHATSAPP', 'VOICE', 'SMS']);

const PHONE = /^\+?\d{8,15}$/;

/**
 * Channels whose external id is OUR key for the visitor - a website chat's
 * widget session ("sess_…") - not a way to reach anyone. Never shown: a
 * nameless website visitor is unnamed, not their session id (Backend
 * a666f8f9e, 14.12: an anonymous visitor is now stored with no name).
 */
const SESSION_ID_CHANNELS = new Set(['WEBCHAT', 'SHOPIFY_LIVE_CHAT']);

/**
 * ★★ BACKEND'S OLD WORDS FOR NOBODY, STORED AS A NAME (Supervisor, 14.12).
 * Before a666f8f9e a nameless widget visitor was saved as "Visitor from
 * <host>" (and some rows as "Website Visitor"). Those rows stay - prod too,
 * and rewriting them is a data write - so the screen reads them as no name:
 * the contracts drop them (`customerNameSchema`), and the visitor word says it.
 */
const PLACEHOLDER_NAMES = [/^visitor from\s/i, /^website visitor$/i];

export function isPlaceholderName(name: string | null | undefined): boolean {
  const value = name?.trim() ?? '';
  return value !== '' && PLACEHOLDER_NAMES.some((pattern) => pattern.test(value));
}

/** The name as stored, or `null` for Backend's placeholder. Not trimmed: the stored text, as is. */
export function realName<T extends string | null | undefined>(name: T): T | null {
  return isPlaceholderName(name) ? null : name;
}

/** An external id to show, or `null`: a website or store chat's id is our session key, never shown. */
export function shownExternalId(
  channel: string | null | undefined,
  id: string | null | undefined,
): string | null {
  if (visitorChannel(channel)) return null;
  return id?.trim() ? id : null;
}

/** A website or store chat: a nameless person there is a visitor, said in the screen's words. */
export function visitorChannel(
  channel: string | null | undefined,
): 'WEBCHAT' | 'SHOPIFY_LIVE_CHAT' | null {
  const upper = channel?.toUpperCase();
  return upper === 'WEBCHAT' || upper === 'SHOPIFY_LIVE_CHAT' ? upper : null;
}

function isPhoneChannel(channel: string | null | undefined): boolean {
  return !!channel && PHONE_CHANNELS.has(channel.toUpperCase());
}

/**
 * A phone handle as an Israeli reads it: `972521234567` → `052-123-4567`,
 * `97231234567` → `03-123-4567`. Any other country: `+` and the digits as one
 * run, because without that country's plan a grouping is a guess.
 * Not a phone (or not a phone channel): returned as it came.
 */
export function phoneForReading(channel: string | null | undefined, handle: string): string {
  const value = handle.trim();
  if (!isPhoneChannel(channel) || !PHONE.test(value)) return value;
  // An Israeli number stored the local way, "0521234567", is the same number.
  const digits = value.replace(/^\+/, '').replace(/^0(?=\d{8,9}$)/, '972');
  const mobile = /^972(\d{2})(\d{3})(\d{4})$/.exec(digits);
  if (mobile) return `0${mobile[1]}-${mobile[2]}-${mobile[3]}`;
  const landline = /^972(\d)(\d{3})(\d{4})$/.exec(digits);
  if (landline) return `0${landline[1]}-${landline[2]}-${landline[3]}`;
  return `+${digits}`;
}

export type CustomerLabel =
  /** A stored name: the customer's own text (or a stored shopper, which PersonName words). */
  | { readonly kind: 'name'; readonly name: string }
  /** No name: the handle, formatted. Always left to right. */
  | { readonly kind: 'handle'; readonly handle: string };

interface Labelled {
  readonly customerName?: string | null;
  readonly customerExternalId?: string | null;
  readonly channel?: string | null;
}

/** The label to show, or `null` when there is neither a name nor a handle. */
export function customerLabel(row: Labelled): CustomerLabel | null {
  const name = row.customerName?.trim();
  /*
   * An unnamed WhatsApp contact's stored name is often just its digits: that
   * is a handle, and reads as one.
   */
  if (name && !(isPhoneChannel(row.channel) && PHONE.test(name))) {
    return { kind: 'name', name };
  }
  const sessionKey = !!row.channel && SESSION_ID_CHANNELS.has(row.channel.toUpperCase());
  const handle = (sessionKey ? '' : row.customerExternalId?.trim()) || name;
  return handle ? { kind: 'handle', handle: phoneForReading(row.channel, handle) } : null;
}

/** The same as one string, for a title or a notification. `null`: say "Someone". */
export function customerLabelText(row: Labelled): string | null {
  const label = customerLabel(row);
  if (label === null) return null;
  return label.kind === 'name' ? label.name : label.handle;
}

/**
 * The word for nobody named (14.12, Supervisor): a website or store-chat
 * visitor is "Website visitor" - the customer list's own approved word -
 * and anyone else is `someone`. Backend stores an anonymous visitor with no
 * name, so this is what most website chats read.
 */
export function unnamedFor(
  channel: string | null | undefined,
  someone: string,
  customers: (key: string) => string,
): string {
  const visitor = visitorChannel(channel);
  return visitor ? customers(`list.generic.${visitor}`) : someone;
}
