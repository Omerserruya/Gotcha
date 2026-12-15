/**
 * A machine code beside a connection's lastError, with no migration.
 *
 * lastError is free English, and the interface matched it by regex, so a
 * reworded sentence fell back silently to the generic line (2026-10-08). A
 * writer that knows WHY now stores "[CODE] text"; every read splits it into
 * { lastError: text, lastErrorCode: CODE }. The code rides inside the same
 * string on purpose: any writer that replaces lastError (a reconnect clears
 * it, a later failure overwrites it) drops the code with it, so a code can
 * never outlive its error. Rows written before the codes are recognised by
 * their exact old sentence.
 *
 * The twin of services/ai/src/lib/error-code.ts (the writers and the
 * integrations reads); keep the two in step.
 */
export const ERROR_CODES_KNOWN = {
  SHOPIFY_APP_UNINSTALLED: "The GOTCHA Shopify app was uninstalled from this store.",
  SHOPIFY_CHAT_UNINSTALLED: "Shopify Chat app was uninstalled from the store.",
  // Channel connect (2026-10-09): the token is good, but nothing will arrive.
  SUBSCRIBE_FAILED: "Connected, but the platform refused the webhook subscription, so messages cannot arrive.",
  WATCH_FAILED: "Connected, but Gmail push notifications could not be set up, so new mail will not arrive.",
  OUTLOOK_SUBSCRIPTION_FAILED: "Connected, but the Microsoft Graph mail subscription could not be created, so new mail will not arrive.",
  NOT_CONFIGURED: "This platform's app credentials are not set on this server.",
  // WhatsApp access lost (2026-11-22), written by the channel health worker (incoming-worker).
  WHATSAPP_ACCESS_REMOVED: "GOTCHA's access to this WhatsApp Business account was removed at Meta. Connect the number again.",
  WHATSAPP_NUMBER_UNREADABLE: "Meta refused two checks of this number in a row: it does not exist there or GOTCHA may not read it. Connect the number again.",
  // Another workspace connected this account (2026-12-14, auth lib/channel-claim): it passed
  // Meta's login for it, so it took the account over; this row keeps its history.
  CHANNEL_TAKEN_OVER: "This account was connected by another GOTCHA workspace, so it was disconnected here.",
} as const;
export type KnownErrorCode = keyof typeof ERROR_CODES_KNOWN;

const PREFIXED = /^\[([A-Z][A-Z0-9_]{2,63})\] ([\s\S]*)$/;

/**
 * What a writer stores: the code, then the sentence. A writer may pass its own
 * sentence (the provider's reason, for the logs); the interface reads the code
 * only, so the sentence never has to be stable (2026-10-09).
 */
export function withErrorCode(code: KnownErrorCode, sentence?: string): string {
  return `[${code}] ${sentence?.trim() || ERROR_CODES_KNOWN[code]}`;
}

/** What a read serves: the sentence alone, and its code when there is one. */
export function splitErrorCode(stored: string | null | undefined): { lastError: string | null; lastErrorCode: string | null } {
  if (typeof stored !== "string" || !stored) return { lastError: stored ?? null, lastErrorCode: null };
  const m = PREFIXED.exec(stored);
  if (m) return { lastError: m[2]!, lastErrorCode: m[1]! };
  const legacy = (Object.entries(ERROR_CODES_KNOWN) as Array<[string, string]>).find(([, text]) => text === stored.trim());
  return { lastError: stored, lastErrorCode: legacy ? legacy[0] : null };
}
