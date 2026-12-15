/**
 * Order verification in the v3 turn (2026-12-04): decided in code, before the model, on a channel that proves
 * no identity (website chat, Instagram, Messenger, email) when the employee's setting is on.
 *
 *  - a 6-digit code typed while this conversation's order challenge is live: checked. Verified, the model
 *    answers (the grant now opens that order) after line 6; wrong, line 2; used up or expired, line 3;
 *  - "yes" to line 3: a new code for the same order (line 1b, or the cap's line 4 and a hand-over);
 *  - an order number not yet verified in this conversation: a challenge is opened and line 1b goes, the
 *    same line whether the order exists or not. Nothing about the order reaches the model or the reply.
 *
 * The lines are fixed wording (order-verification.service ORDER_VERIFY_LINES).
 */
import { IDENTITY_PROVING_CHANNELS, orderGrantScope } from "../../connectors/customer-access-guard";
import { ORDER_VERIFY_LINES, startOrderVerification, confirmOrderCode, latestOrderChallengeFor, type OrderProvider } from "../../order-verification.service";
import { orderNumberIn } from "./engine-order-ref";

export type OrderGate =
  | { kind: "none"; why?: string }
  | { kind: "reply"; line: "sent" | "wrong" | "spent"; why: string }
  | { kind: "handoff"; line: "capped"; why: string }
  /** `again`: the code was confirmed on an earlier turn and typed again; the order stays open, nothing is said about it. */
  | { kind: "verified"; scope: string; again?: boolean };

export interface OrderGateDeps {
  latest: typeof latestOrderChallengeFor;
  confirm: typeof confirmOrderCode;
  start: typeof startOrderVerification;
  granted: (tenantId: string, conversationId: string, scope: string) => Promise<boolean>;
}

const CODE = /(?<![\d#])(\d{6})(?!\d)/;
const YES = /^[\s"']*(?:כן|כן\s+בבקשה|כן\s+תשלחו|בטח|אשמח|יאללה|שלחו|תשלחו|תשלח|תשלחי|אוקי|אוקיי|סבבה|yes|yeah|yep|sure|please|ok(?:ay)?|send\s+(?:it|a\s+new\s+one))[\s!.,🙏👍]*$/iu;

/** The order ref in a message: a 5-12 digit number (engine orderNumberIn), or "#1001" (a Shopify order name). */
export function orderRefIn(text: string): string | null {
  const n = orderNumberIn(text);
  if (n) return n;
  const m = /(?<![\w#])#\s?(\d{3,12})(?!\d)/.exec(String(text ?? ""));
  return m ? m[1] : null;
}

function scopeParts(scope: string): { provider: OrderProvider; ref: string } | null {
  const m = /^order:(shopify|woocommerce|monday):(.+)$/.exec(scope);
  return m ? { provider: m[1] as OrderProvider, ref: m[2] } : null;
}

export async function orderVerifyGate(i: {
  tenantId: string;
  conversationId: string;
  channel: string | null | undefined;
  enabled: boolean;
  storePlatform: OrderProvider | null;
  incoming: string;
  lastOut: string;
  locale: "he" | "en";
  channelSenderId?: string | null;
}, deps: OrderGateDeps): Promise<OrderGate> {
  if (!i.enabled) return { kind: "none", why: "off" };
  // WhatsApp and email prove who the customer is (email since 2026-12-15): no code needed there.
  if (IDENTITY_PROVING_CHANNELS.has(String(i.channel ?? "").toUpperCase())) return { kind: "none", why: "channel_proves_identity" };
  const text = String(i.incoming ?? "");
  const challenge = await deps.latest(i.tenantId, i.conversationId);
  const part = challenge ? scopeParts(challenge.scope) : null;

  // A code, against the challenge of the last hour (the order's own number is not a code).
  const code = CODE.exec(text)?.[1] ?? null;
  if (challenge && code && code !== part?.ref) {
    if (challenge.state === "live") {
      const r = await deps.confirm(i.tenantId, i.conversationId, code);
      if (r === "verified") return { kind: "verified", scope: challenge.scope };
      return { kind: "reply", line: r, why: `code_${r}` };
    }
    if (challenge.state === "spent") return { kind: "reply", line: "spent", why: "code_spent" };
    // Already verified (2026-12-14, AMITTA c814e46b: the customer typed the code again after it was confirmed, the
    // gate read it as an order number, opened a challenge for "order 111148" and looped on "a code was sent"). A
    // code against this hour's challenge is a code in every state, never an order number.
    if (challenge.state === "verified") return { kind: "verified", scope: challenge.scope, again: true };
  }

  // "Yes" to "send a new code?": the same order again.
  const askedNew = i.lastOut.trim() === ORDER_VERIFY_LINES.spent.he || i.lastOut.trim() === ORDER_VERIFY_LINES.spent.en;
  if (askedNew && part && YES.test(text)) return open(i, part, deps);

  // An order number, not yet verified here: a challenge, and the neutral line. Only for a store: an order on
  // the business's own boards (Monday order status) is challenged by its tool, which knows the boards. The code
  // and "yes" checks above serve those challenges too.
  if (!i.storePlatform) return { kind: "none", why: "no_store" };
  const ref = orderRefIn(text);
  if (!ref) return { kind: "none", why: "no_order_ref" };
  const want = { provider: i.storePlatform, ref };
  const scope = orderGrantScope(want.provider, ref);
  if (!scope) return { kind: "none", why: "bad_ref" };
  if (await deps.granted(i.tenantId, i.conversationId, scope)) return { kind: "none", why: "granted" };
  return open(i, want, deps);
}

async function open(i: Parameters<typeof orderVerifyGate>[0], p: { provider: OrderProvider; ref: string }, deps: OrderGateDeps): Promise<OrderGate> {
  const r = await deps.start({ tenantId: i.tenantId, conversationId: i.conversationId, provider: p.provider, ref: p.ref, locale: i.locale, channelSenderId: i.channelSenderId ?? null });
  if (r === "capped") return { kind: "handoff", line: "capped", why: "order_verification_capped" };
  if (r === "bad_ref") return { kind: "none", why: "bad_ref" };
  return { kind: "reply", line: "sent", why: "order_verification_requested" };
}
