/**
 * An order opened by its number and the phone or email used on it, in the v3 turn (2026-12-15, Omer's decision on
 * Support's item 2): on a channel that proves no identity (website chat, Instagram, Messenger) with order verification
 * OFF. Decided in code, before the model; the model is then told what happened (engine pairNote), never the order's
 * personal details (the guard strips them).
 *
 *  - the order number and a phone or email, in this message or across the customer's last few: checked against the
 *    order as the store keeps it (order-pair-check.service). Matched: the order is open; wrong (or no such order):
 *    one retry; again: locked, the honest "no order found with these details";
 *  - the order number alone, in an order conversation: the model asks for the phone or email used on it.
 *
 * Verification ON never reaches here: the order number, then a code (order-verify-gate).
 */
import { IDENTITY_PROVING_CHANNELS, orderGrantScope, stripPersonal } from "../../connectors/customer-access-guard";
import { pairIn, checkOrderPair, type PairOutcome } from "../../order-pair-check.service";
import type { OrderProvider } from "../../order-verification.service";
import { orderRefIn } from "./order-verify-gate";
import { ORDER_CUE } from "./cues";

export type PairGate =
  | { kind: "none"; why: string }
  /** The order number given, the phone or email not yet. */
  | { kind: "ask_contact"; ref: string }
  | { kind: Exclude<PairOutcome, "bad_ref">; ref: string; scope: string; order?: string };

export interface PairGateDeps {
  check: typeof checkOrderPair;
  granted: (tenantId: string, conversationId: string, scope: string) => Promise<boolean>;
  /** The orders open in this conversation now ("provider:ref"). */
  open: (tenantId: string, conversationId: string) => Promise<string[]>;
}

/** How many of the customer's earlier messages a pair may be gathered from (the number in one, the phone in the next). */
const EARLIER = 3;

export async function orderPairGate(i: {
  tenantId: string;
  conversationId: string;
  channel: string | null | undefined;
  enabled: boolean;
  storePlatform: OrderProvider | null;
  incoming: string;
  /** The customer's earlier messages, oldest first (this one excluded). */
  earlierInbound: string[];
  lastOut: string;
  channelSenderId?: string | null;
}, deps: PairGateDeps): Promise<PairGate> {
  if (i.enabled) return { kind: "none", why: "verification_on" };
  if (IDENTITY_PROVING_CHANNELS.has(String(i.channel ?? "").toUpperCase())) return { kind: "none", why: "channel_proves_identity" };
  if (!i.storePlatform) return { kind: "none", why: "no_store" };
  const earlier = i.earlierInbound.slice(-EARLIER);
  // An order conversation: the customer's words or the bot's last line (it asked for the order number).
  if (![i.incoming, ...earlier, i.lastOut].some((t) => ORDER_CUE.test(String(t ?? "")))) return { kind: "none", why: "no_order_talk" };
  const now = pairIn(i.incoming, orderRefIn);
  // This message must bring a part of the pair, or every later turn would check it again.
  if (!now.ref && !now.phone && !now.email) return { kind: "none", why: "no_pair_part" };
  let { ref, phone, email } = now;
  for (const t of [...earlier].reverse()) {
    if (ref && (phone || email)) break;
    const p = pairIn(t, orderRefIn);
    if (!ref && p.ref) ref = p.ref;
    if (!phone && !email && (p.phone || p.email)) { phone = p.phone; email = p.email; }
  }
  if (!ref) return { kind: "none", why: "no_order_ref" };
  const scope = orderGrantScope(i.storePlatform, ref);
  if (!scope) return { kind: "none", why: "bad_ref" };
  if (await deps.granted(i.tenantId, i.conversationId, scope)) return { kind: "none", why: "granted" };
  if (!phone && !email) return { kind: "ask_contact", ref };
  let order: string | undefined;
  const r = await deps.check({ tenantId: i.tenantId, conversationId: i.conversationId, channelSenderId: i.channelSenderId ?? null, provider: i.storePlatform, ref, phone, email,
    onMatched: (o) => { order = orderForModel(o); } });
  if (r === "bad_ref") return { kind: "none", why: "bad_ref" };
  return r === "matched" && order ? { kind: r, ref, scope, order } : { kind: r, ref, scope };
}

/** What the model is told after the gate (null: nothing). On a match, the order itself with its personal details out. */
export function pairNote(g: PairGate): string | null {
  switch (g.kind) {
    case "matched":
      // The order as the check read it, every personal field already out (live test 2026-12-15: told only to "read it
      // with the tools", the model handed over for a missing fact instead).
      if (g.order) return `## The customer gave order ${g.ref} with the phone number or email used on it, and they match\n` +
        "The order is the source PO1 (as the store holds it now, with its personal details removed). Answer what they asked about it from PO1 and cite PO1: its status, payment, shipping and tracking, and its items; say plainly what it does not show. " +
        "Do not look it up again. Never write an address, a name, a phone or an email for it unless the customer wrote it in this chat. Do not say anything about the check itself.";
      return `## The customer gave order ${g.ref} with the phone number or email used on it, and they match\n` +
        "Read that order with the store's order tools and answer what they asked about it: its status, payment, shipping and tracking, and its items. " +
        "Never write its address, the name, phone or email on it, or any other personal detail of it, unless the customer wrote it in this chat. " +
        "Do not say anything about the check itself.";
    case "mismatch":
      return "## The order number and the phone or email the customer gave do not match an order\n" +
        "Ask once more, in one question, for the order number and the phone number or email the order was placed with. " +
        "Do not say which detail did not match, and do not say whether the order exists. Do not look the order up with the tools. Do not hand over unless the customer asks for a person.";
    case "locked":
      return "## No order was found with the details the customer gave\n" +
        "Say honestly that no order was found with these details, as you would when an order cannot be found. Do not say which detail did not match, do not ask for them again, and do not look the order up with the tools. " +
        "Do not hand over unless the customer asks for a person.";
    case "store_error":
      return "## The store could not be checked right now\nSay the order could not be checked right now and ask them to try again in a few minutes. Do not look the order up with the tools.";
    case "ask_contact":
      return `## The customer gave order number ${g.ref}\nTo open it, ask in one question for the phone number or email the order was placed with. Do not look the order up with the tools yet. Do not hand over for this.`;
    default:
      return null;
  }
}

/** An order opened earlier in this chat, on a later turn: read it, never its personal details. */
export function openOrderNote(keys: string[]): string | null {
  if (!keys.length) return null;
  const refs = keys.map((k) => k.split(":").slice(1).join(":")).join(", ");
  return `## Open in this chat: order ${refs} (checked earlier in this conversation)
An order question about it: read it with the store's order tools and answer. Never write its address, the name, phone or email on it, or any other personal detail of it, unless the customer wrote it in this chat.`;
}

/** Whether the turn is part of this flow (the hand-over stays only when the customer asks for a person). */
/** The order for the model: personal fields out (the guard's own rule), at most ORDER_FOR_MODEL_MAX characters. */
export const ORDER_FOR_MODEL_MAX = 4000;
export function orderForModel(o: Record<string, any>): string {
  const text = JSON.stringify(stripPersonal(o));
  return text.length > ORDER_FOR_MODEL_MAX ? `${text.slice(0, ORDER_FOR_MODEL_MAX)}...` : text;
}

/** A store tool that reads or acts on an order: hidden from the model while the pair is asked for or failed. */
export const PAIR_ORDER_TOOL = /(^|[._])(?:get|list|search|find|lookup|track|check)_?[a-z_]*(?:order|shipment|tracking|fulfil?lment|refund|invoice)/i;

export function pairFlow(g: PairGate): boolean {
  return g.kind !== "none" && g.kind !== "matched";
}

/**
 * A sentence that asks for the order number together with the phone or email it was placed with (the pair ask). On a
 * turn that must ask for it, no rule cut may remove it (2026-12-15, demo2 c57ef0ba audit cmxp0leg: the rule judge read
 * the owner's own "ask for the number and the phone or email" rule as broken by that very ask, the cut sent only
 * "זה נדרש לשמירה על הפרטיות."). Words of the ask only, any business.
 */
const PAIR_ASK_ORDER = /(?:הזמנה|order)/iu;
const PAIR_ASK_CONTACT = /(?:טלפון|נייד|מייל|דוא"?ל|e-?mail|phone)/iu;
export function isPairAskSentence(sentence: string): boolean {
  const t = String(sentence ?? "");
  return PAIR_ASK_ORDER.test(t) && PAIR_ASK_CONTACT.test(t);
}
export function hasPairAsk(reply: string): boolean {
  return (String(reply ?? "").match(/[^.!?\n]+[.!?]?/g) ?? []).some(isPairAskSentence);
}
/** The rule verdict without the pair-ask sentences; a rule left with nothing to cut (and no person) drops out. */
export function sparePairAsk<B extends { sentences: string[]; needsPerson: boolean }>(broken: B[]): { broken: B[]; spared: number } {
  let spared = 0;
  const out: B[] = [];
  for (const b of broken) {
    const keep = b.sentences.filter((x) => { const ask = isPairAskSentence(x); if (ask) spared++; return !ask; });
    if (keep.length || b.needsPerson) out.push({ ...b, sentences: keep });
  }
  return { broken: out, spared };
}
