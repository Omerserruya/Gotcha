/**
 * An order opened by its number AND the phone or email used on it (2026-12-15, Omer's decision on Support's item 2).
 *
 * On a channel that proves no identity (website chat, Instagram, Messenger) with order verification OFF, the bot no
 * longer hands every order question to the team. The customer gives the order number and the phone or email used on
 * the order, in one message or two; the pair is checked in code, before the model, against the order as the store
 * keeps it (phone by its digits, email lowercased). A match opens that order only, for the same short window as a
 * verification code (scope "order:<provider>:<ref>", method "order_pair"); the guard then strips every personal detail
 * from it (customer-access-guard redactPairOrder): status, shipping and tracking, items.
 *
 * A wrong pair and an order that does not exist read the same (no oracle): one retry, then the honest "no order was
 * found with these details", never which detail was wrong. Attempts are capped per conversation and every one is
 * audited (masked). With verification ON nothing here runs: the order number, then a code (order-verify-gate).
 */
import { prisma } from "@chatcenter/shared";
import { orderGrantScope, phoneSuffix, phoneShapedOrderRef, ORDER_PAIR_METHOD } from "./connectors/customer-access-guard";
import { liveReadOrder, type OrderProvider } from "./order-verification.service";

/** The method on a pair row: a match is a grant (scope "order:..."), a miss a record (scope "pair:order:..."). */
export const PAIR_METHOD = ORDER_PAIR_METHOD;
/** Failed pairs a conversation may make in PAIR_WINDOW_MS: the first, and one retry. */
export const PAIR_MAX_FAILS = 2;
export const PAIR_WINDOW_MS = 24 * 60 * 60 * 1000;
/** The same window a verification code opens (shared customer-verification GRANT_TTL_MS). */
export const PAIR_GRANT_MS = 15 * 60 * 1000;

const EMAIL = /[^\s@<>()"',;:]+@[^\s@<>()"',;:]+\.[a-z]{2,}/i;

/**
 * A phone as typed ("050-1234567", "050 123 4567", "+972 50 123 4567", "טלפון:0501234567"): the longest run of up to
 * four neighbouring number pieces that is phone-shaped. Pieces, not one greedy match, so an order number beside it
 * ("12345 0501234567") stays the order number.
 */
export function phoneIn(text: string): string | null {
  const pieces = String(text ?? "").replace(/[^\d+\-()\s]/g, " ").split(/\s+/).filter((x) => /\d/.test(x));
  for (let size = 4; size >= 1; size--) {
    for (let at = 0; at + size <= pieces.length; at++) {
      const cand = pieces.slice(at, at + size).join(" ");
      if (phoneShapedOrderRef(cand)) return cand;
    }
  }
  return null;
}

export interface PairInText { ref: string | null; phone: string | null; email: string | null }

/**
 * The order number and the phone or email in a customer's text. A phone-shaped number is the phone, never the order
 * number (2026-12-15: a 10-digit mobile was passed as order_id); the order number is what is left.
 */
export function pairIn(text: string, orderRefIn: (t: string) => string | null): PairInText {
  let rest = String(text ?? "");
  const email = EMAIL.exec(rest)?.[0]?.toLowerCase() ?? null;
  if (email) rest = rest.replace(EMAIL, " ");
  const phone = phoneIn(rest);
  // The phone's pieces leave the text, so none of them is read as the order number.
  if (phone) for (const piece of phone.split(" ")) rest = rest.replace(new RegExp(`(?<![\\d])${piece.replace(/[+()\-]/g, (c) => `\\${c}`)}(?![\\d])`), " ");
  return { ref: orderRefIn(rest) ?? pairRefIn(rest), phone, email };
}

/** An order word, then its number: "הזמנה 5001", "order no. 5001". */
const CUED_REF = /(?:הזמנה|order)[^\d\n]{0,16}?(?<![\d₪$])(\d{3,12})(?![\d.,%₪$])(?!\s*(?:ש"ח|ש״ח|₪|שקל|nis|ils))/iu;
/** A number standing alone, never a price, a date or a part of one. */
const LONE_NUMBER = /(?<![\d.,:/\-+₪$])\d{3,12}(?![\d.,:/\-%₪$])(?!\s*(?:ש"ח|ש״ח|₪|שקל|nis|ils))/giu;

/**
 * A short order number (Woo's are often 4 digits) that orderRefIn reads only with a "#". The pair is read only on
 * an order question, so here a number after an order word, or the one number left once the phone and email are out,
 * is the order number. Two numbers and no order word: none (never a guess).
 */
export function pairRefIn(rest: string): string | null {
  const cued = CUED_REF.exec(rest)?.[1];
  if (cued) return cued;
  // Only in a short message ("5001", "5001 050..."): in a sentence a lone number is as likely a model or a size.
  if (rest.trim().split(/\s+/).filter(Boolean).length > 4) return null;
  const lone = rest.match(LONE_NUMBER) ?? [];
  return lone.length === 1 ? lone[0] : null;
}

/** Every phone (as its last 9 digits) and email the store keeps on the order. */
export function storedContacts(provider: OrderProvider, o: Record<string, any>): { phones: Set<string>; emails: Set<string> } {
  const phones = provider === "woocommerce"
    ? [o.billing?.phone, o.shipping?.phone, o.phone]
    : [o.phone, o.customer?.phone, o.shipping_address?.phone, o.billing_address?.phone, o.customer?.default_address?.phone];
  const emails = provider === "woocommerce" ? [o.billing?.email, o.email] : [o.email, o.contact_email, o.customer?.email];
  return {
    phones: new Set(phones.map((p) => phoneSuffix(p)).filter((s): s is string => !!s)),
    emails: new Set(emails.map((e) => String(e ?? "").trim().toLowerCase()).filter((e) => e.includes("@"))),
  };
}

/** The typed phone or email is one the order keeps. */
export function pairMatches(provider: OrderProvider, order: Record<string, any>, given: { phone?: string | null; email?: string | null }): boolean {
  const kept = storedContacts(provider, order);
  const s = given.phone ? phoneSuffix(given.phone) : null;
  const e = given.email ? String(given.email).trim().toLowerCase() : "";
  return (!!s && kept.phones.has(s)) || (!!e && kept.emails.has(e));
}

export type PairOutcome = "matched" | "mismatch" | "locked" | "store_error" | "bad_ref";

export interface PairDeps {
  readOrder: (tenantId: string, provider: OrderProvider, ref: string) => Promise<Record<string, any> | null | "error">;
  failures: (tenantId: string, conversationId: string, since: Date) => Promise<number>;
  record: (row: { tenantId: string; conversationId: string; channelSenderId: string | null; scope: string; matched: boolean; now: Date }) => Promise<void>;
  audit: (a: { tenantId: string; conversationId: string; provider: OrderProvider; ref: string; outcome: PairOutcome; given: "phone" | "email" | "both"; attempt: number }) => Promise<void>;
  granted: (tenantId: string, conversationId: string, scope: string) => Promise<boolean>;
}

/**
 * Check one pair. Locked before anything is read once the conversation spent its attempts; a store that cannot be
 * read costs no attempt. Never throws (a failure is "store_error").
 */
export async function checkOrderPair(a: {
  tenantId: string; conversationId: string; channelSenderId?: string | null; provider: OrderProvider; ref: string;
  phone?: string | null; email?: string | null; now?: Date;
  /** The order as read, on a match (the gate hands it to the model, stripped of personal details). */
  onMatched?: (order: Record<string, any>) => void;
}, deps: PairDeps = livePairDeps): Promise<PairOutcome> {
  const now = a.now ?? new Date();
  const scope = orderGrantScope(a.provider, a.ref);
  const given: "phone" | "email" | "both" = a.phone && a.email ? "both" : a.phone ? "phone" : "email";
  if (!scope || (!a.phone && !a.email)) return "bad_ref";
  try {
    const failed = await deps.failures(a.tenantId, a.conversationId, new Date(now.getTime() - PAIR_WINDOW_MS));
    if (failed >= PAIR_MAX_FAILS) {
      await deps.audit({ tenantId: a.tenantId, conversationId: a.conversationId, provider: a.provider, ref: a.ref, outcome: "locked", given, attempt: failed + 1 });
      return "locked";
    }
    const order = await deps.readOrder(a.tenantId, a.provider, a.ref);
    if (order === "error") {
      await deps.audit({ tenantId: a.tenantId, conversationId: a.conversationId, provider: a.provider, ref: a.ref, outcome: "store_error", given, attempt: failed + 1 });
      return "store_error";
    }
    const matched = !!order && pairMatches(a.provider, order, a);
    await deps.record({ tenantId: a.tenantId, conversationId: a.conversationId, channelSenderId: a.channelSenderId ?? null, scope: matched ? scope : `pair:${scope}`, matched, now });
    const outcome: PairOutcome = matched ? "matched" : failed + 1 >= PAIR_MAX_FAILS ? "locked" : "mismatch";
    if (matched && order) try { a.onMatched?.(order); } catch { /* the check stands */ }
    await deps.audit({ tenantId: a.tenantId, conversationId: a.conversationId, provider: a.provider, ref: a.ref, outcome: matched ? "matched" : "mismatch", given, attempt: failed + 1 });
    return outcome;
  } catch (err: any) {
    console.warn(`[order-pair] check failed conv=${a.conversationId}: ${String(err?.message ?? err).slice(0, 160)}`);
    return "store_error";
  }
}

// ─── The live effects ───────────────────────────────────────────────────────

async function liveFailures(tenantId: string, conversationId: string, since: Date): Promise<number> {
  return (prisma as any).customerVerification.count({
    where: { tenantId, conversationId, method: PAIR_METHOD, verifiedAt: null, createdAt: { gt: since } },
  });
}

async function liveRecord(r: { tenantId: string; conversationId: string; channelSenderId: string | null; scope: string; matched: boolean; now: Date }): Promise<void> {
  // No code and nothing typed is kept: the row is the grant (a match) or the count of misses.
  await (prisma as any).customerVerification.create({
    data: {
      tenantId: r.tenantId, conversationId: r.conversationId, channelSenderId: r.channelSenderId, method: PAIR_METHOD, codeHash: "-",
      scope: r.scope, attempts: 1, maxAttempts: 1,
      verifiedAt: r.matched ? r.now : null,
      expiresAt: r.matched ? new Date(r.now.getTime() + PAIR_GRANT_MS) : r.now,
    },
  });
}

async function liveAudit(a: { tenantId: string; conversationId: string; provider: OrderProvider; ref: string; outcome: PairOutcome; given: string; attempt: number }): Promise<void> {
  console.log(`[order-pair] ${a.outcome} conv=${a.conversationId} provider=${a.provider} given=${a.given} attempt=${a.attempt}`);
  await prisma.auditLog.create({
    data: {
      tenantId: a.tenantId, actorType: "ai", action: "ai.order_pair_check", targetType: "conversation", targetId: a.conversationId,
      // The order number and which kind of detail was given; never the phone or email itself.
      metadata: { provider: a.provider, order: a.ref, outcome: a.outcome, given: a.given, attempt: a.attempt } as any,
    },
  }).catch((err: any) => console.warn(`[order-pair] audit failed: ${err?.message}`));
}

async function liveGranted(tenantId: string, conversationId: string, scope: string): Promise<boolean> {
  const row = await (prisma as any).customerVerification.findFirst({
    where: { tenantId, conversationId, scope, verifiedAt: { not: null }, expiresAt: { gt: new Date() } },
    select: { id: true },
  }).catch(() => null);
  return !!row;
}

/** The orders this conversation holds open now (a code or a pair grant), as "provider:ref" keys. */
export async function openOrderGrants(tenantId: string, conversationId: string): Promise<string[]> {
  const rows = await (prisma as any).customerVerification.findMany({
    where: { tenantId, conversationId, scope: { startsWith: "order:" }, verifiedAt: { not: null }, expiresAt: { gt: new Date() } },
    select: { scope: true }, take: 5,
  }).catch(() => [] as any[]);
  return [...new Set((rows as any[]).map((r) => String(r.scope).slice("order:".length)))];
}

export const livePairDeps: PairDeps = { readOrder: liveReadOrder, failures: liveFailures, record: liveRecord, audit: liveAudit, granted: liveGranted };
