/**
 * Cross-identity verification: OTP to the STORED trusted destination only.
 *
 * The requester must prove control of a destination the business ALREADY has
 * on file for the target customer. A destination supplied in the same chat is
 * untrusted by definition and can never receive the code - that would let an
 * attacker "verify" against their own inbox (the exact prohibited pattern
 * from the 2026-07-20 incident review).
 *
 * Lifecycle: issue (code hashed, 10-minute expiry, previous pending codes for
 * the conversation invalidated) → deliver to the stored phone via the normal
 * outbound queue → confirm (attempt-limited; success converts the row into a
 * short-lived ACCESS GRANT consumed by customer-access-guard). Codes and
 * grants are tenant-, conversation- and target-customer-scoped: customer A's
 * grant can never authorize customer B, and another conversation's grant
 * never applies here.
 */
import { createHash, randomBytes, randomInt } from "node:crypto";
import { prisma } from "./prisma";
import { outgoingMessageQueue } from "./queue";

const CODE_TTL_MS = 10 * 60 * 1000;   // code must be used within 10 minutes
const GRANT_TTL_MS = 15 * 60 * 1000;  // verified access window
const MAX_ATTEMPTS = 5;

function hashCode(tenantId: string, code: string): string {
  return createHash("sha256").update(`${tenantId}:${code}`).digest("hex");
}

/** The tenant's name as customers know it, or null. Never throws. */
export async function tenantDisplayName(tenantId: string): Promise<string | null> {
  try {
    const t = await (prisma as any).tenant?.findUnique?.({ where: { id: tenantId }, select: { name: true } });
    const n = String(t?.name ?? "").trim();
    return n ? n.slice(0, 60) : null;
  } catch {
    return null;
  }
}

function maskPhone(v: string | null | undefined): string {
  const digits = String(v ?? "").replace(/\D/g, "");
  return `***${digits.slice(-4)}`;
}

export interface IssueVerificationInput {
  tenantId: string;
  conversationId: string;
  /** Target customer's identifiers AS STORED in the Source of Truth. */
  target: { customerId?: string | null; phone?: string | null; email?: string | null };
}

export interface IssueVerificationResult {
  ok: boolean;
  /** Masked destination safe to echo to the requester ("***0665"). */
  sentToMasked?: string;
  reason?: string;
}

/**
 * Issue a verification code and queue its delivery to the target's STORED
 * phone over the conversation's channel. Never accepts a destination from the
 * caller beyond the stored identifiers themselves.
 */
export async function issueCustomerVerification(
  input: IssueVerificationInput,
): Promise<IssueVerificationResult> {
  const storedPhone = String(input.target.phone ?? "").replace(/\D/g, "");
  if (!storedPhone || storedPhone.length < 7) {
    return { ok: false, reason: "no_stored_phone_for_target" };
  }
  const conv = await (prisma as any).conversation.findFirst({
    where: { id: input.conversationId, tenantId: input.tenantId },
    select: { id: true, channel: true, channelAccountId: true, customerExternalId: true },
  });
  if (!conv?.channelAccountId) return { ok: false, reason: "conversation_channel_unavailable" };

  // One live code per conversation: kill previous pending codes so a guessed
  // old code can't race a new one.
  await (prisma as any).customerVerification.updateMany({
    where: {
      tenantId: input.tenantId,
      conversationId: input.conversationId,
      verifiedAt: null,
      expiresAt: { gt: new Date() },
    },
    data: { expiresAt: new Date() },
  });

  const code = String(randomInt(100000, 1000000)); // 6 digits, crypto RNG
  await (prisma as any).customerVerification.create({
    data: {
      tenantId: input.tenantId,
      conversationId: input.conversationId,
      channelSenderId: conv.customerExternalId ?? null,
      targetCustomerId: input.target.customerId ? String(input.target.customerId) : null,
      targetPhone: storedPhone,
      targetEmail: input.target.email ? String(input.target.email).toLowerCase() : null,
      method: "otp_whatsapp_stored_phone",
      codeHash: hashCode(input.tenantId, code),
      expiresAt: new Date(Date.now() + CODE_TTL_MS),
      maxAttempts: MAX_ATTEMPTS,
    },
  });

  // The business's own name on the code (it said "Urban" for every tenant).
  const storeName = await tenantDisplayName(input.tenantId);

  // Audit-visible record in the conversation WITHOUT the code.
  const msg = await (prisma as any).message.create({
    data: {
      tenantId: input.tenantId,
      conversationId: input.conversationId,
      channel: conv.channel,
      direction: "OUTBOUND",
      body: `[verification code sent to ${maskPhone(storedPhone)}]`,
      messageType: "system",
      senderName: "System",
      status: "PENDING",
      metadata: { verification: true, destinationMasked: maskPhone(storedPhone) },
    },
  });
  // The CODE goes only to the STORED phone. NOTE: WhatsApp only delivers
  // freeform text inside an open 24h session; production tenants need an
  // approved OTP template for cold sends - documented limitation, the queue
  // will surface a delivery failure honestly if outside the window.
  await outgoingMessageQueue.add(
    "send",
    {
      tenantId: input.tenantId,
      conversationId: conv.id,
      channel: conv.channel,
      channelAccountId: conv.channelAccountId,
      recipientExternalId: storedPhone,
      body: `${storeName ? `Verification code from ${storeName}` : "Verification code"}: ${code}. Valid for 10 minutes. If you did not request this, ignore this message.`,
      messageType: "text",
      senderName: "System",
      messageId: msg.id,
    },
    { attempts: 3, backoff: { type: "exponential", delay: 1000 } },
  );
  return { ok: true, sentToMasked: maskPhone(storedPhone) };
}

export interface ConfirmVerificationResult {
  ok: boolean;
  verified?: boolean;
  remainingAttempts?: number;
  reason?: string;
}

/** Confirm a code typed in THIS conversation. Attempt-limited, single-use. */
export async function confirmCustomerVerification(opts: {
  tenantId: string;
  conversationId: string;
  code: string;
}): Promise<ConfirmVerificationResult> {
  const row = await (prisma as any).customerVerification.findFirst({
    where: {
      tenantId: opts.tenantId,
      conversationId: opts.conversationId,
      verifiedAt: null,
      expiresAt: { gt: new Date() },
    },
    orderBy: { createdAt: "desc" },
  });
  if (!row) return { ok: false, reason: "no_active_verification" };
  if (row.attempts >= row.maxAttempts) {
    return { ok: false, reason: "too_many_attempts" };
  }

  const match = row.codeHash === hashCode(opts.tenantId, String(opts.code).trim());
  if (!match) {
    const updated = await (prisma as any).customerVerification.update({
      where: { id: row.id },
      data: {
        attempts: { increment: 1 },
        // burn the code once attempts run out
        ...(row.attempts + 1 >= row.maxAttempts ? { expiresAt: new Date() } : {}),
      },
    });
    return { ok: false, verified: false, remainingAttempts: Math.max(0, row.maxAttempts - updated.attempts) };
  }

  // Success: the row becomes a short-lived ACCESS GRANT (expiresAt reused as
  // the grant window; the guard requires verifiedAt + unexpired).
  await (prisma as any).customerVerification.update({
    where: { id: row.id },
    data: { verifiedAt: new Date(), expiresAt: new Date(Date.now() + GRANT_TTL_MS) },
  });
  return { ok: true, verified: true };
}

// ─── Order verification by code (2026-12-04) ──────────────────────────────
//
// For a channel that proves no identity (website chat, Instagram, Messenger,
// email): a customer asking about an order by its number gets nothing of it
// until a code sent to the destination STORED on that order is typed back here.
//
// Nothing here may tell the requester whether the order exists. Every request
// creates a challenge row at once, before anything is looked up: a real order
// later gets a code (armOrderVerification), a missing one keeps a hash that no
// code matches and nothing is ever sent. Wrong code, expiry and the issue cap
// then read the same either way. The grant is scoped to the ORDER ("order:
// provider:ref" in `scope`), never to the phone or email on it.

/** Codes a conversation may request in a rolling hour, sent or not (the cap counts requests). */
export const ORDER_CODE_REQUESTS_PER_HOUR = 3;
/** The authentication template the code goes in (conversation lib/required-templates, role order_code). */
export const ORDER_CODE_TEMPLATE_NAME = "gotcha_order_code";
const HOUR_MS = 60 * 60 * 1000;
export const ORDER_VERIFY_PENDING = "otp_order_pending";
export const ORDER_VERIFY_UNDELIVERABLE = "otp_order_undeliverable";

export type OrderVerificationRequest =
  | { outcome: "requested"; challengeId: string }
  | { outcome: "capped" };

/**
 * Open a challenge for an order. DB only, the same work whether or not the
 * order exists (nothing is looked up here). Capped past
 * ORDER_CODE_REQUESTS_PER_HOUR requests in this conversation.
 */
export async function requestOrderVerification(input: {
  tenantId: string;
  conversationId: string;
  /** "order:<provider>:<ref>" (customer-access-guard orderGrantScope). */
  scope: string;
  channelSenderId?: string | null;
  now?: Date;
}): Promise<OrderVerificationRequest> {
  const now = input.now ?? new Date();
  const recent = await (prisma as any).customerVerification.count({
    where: { tenantId: input.tenantId, conversationId: input.conversationId, scope: { startsWith: "order:" }, createdAt: { gt: new Date(now.getTime() - HOUR_MS) } },
  });
  if (recent >= ORDER_CODE_REQUESTS_PER_HOUR) return { outcome: "capped" };
  // One live code per conversation.
  await (prisma as any).customerVerification.updateMany({
    where: { tenantId: input.tenantId, conversationId: input.conversationId, verifiedAt: null, expiresAt: { gt: now } },
    data: { expiresAt: now },
  });
  const row = await (prisma as any).customerVerification.create({
    data: {
      tenantId: input.tenantId,
      conversationId: input.conversationId,
      channelSenderId: input.channelSenderId ?? null,
      method: ORDER_VERIFY_PENDING,
      // A hash no code can produce until the order is found and a code is armed.
      codeHash: randomBytes(32).toString("hex"),
      expiresAt: new Date(now.getTime() + CODE_TTL_MS),
      maxAttempts: MAX_ATTEMPTS,
      scope: input.scope,
    },
  });
  return { outcome: "requested", challengeId: row.id };
}

/**
 * The order was found: put a real code on its challenge and record the STORED
 * destinations it may go to. Returns the code for delivery (never stored), or
 * null when the challenge is no longer live (superseded, used up, expired).
 */
export async function armOrderVerification(input: {
  tenantId: string;
  challengeId: string;
  target: { phone?: string | null; email?: string | null };
  method: "otp_order_whatsapp" | "otp_order_email";
}): Promise<string | null> {
  const code = String(randomInt(100000, 1000000));
  const phone = String(input.target.phone ?? "").replace(/\D/g, "") || null;
  const r = await (prisma as any).customerVerification.updateMany({
    where: { id: input.challengeId, tenantId: input.tenantId, verifiedAt: null, expiresAt: { gt: new Date() } },
    data: {
      codeHash: hashCode(input.tenantId, code),
      targetPhone: phone,
      targetEmail: input.target.email ? String(input.target.email).toLowerCase() : null,
      method: input.method,
    },
  });
  return r.count > 0 ? code : null;
}

/** The order was found but nothing can carry a code to it. The row keeps its unmatched hash. */
export async function markOrderVerificationUndeliverable(tenantId: string, challengeId: string): Promise<void> {
  await (prisma as any).customerVerification.updateMany({ where: { id: challengeId, tenantId }, data: { method: ORDER_VERIFY_UNDELIVERABLE } });
}

export type OrderChallengeState = { state: "live" | "spent" | "verified"; scope: string; createdAt: Date; id: string } | null;

/**
 * The conversation's latest order challenge of the last hour: live (a code may
 * be typed), spent (expired or out of attempts) or verified. Says nothing about
 * whether the order exists: a phantom reads exactly like a real one.
 */
export async function latestOrderChallenge(tenantId: string, conversationId: string, now = new Date()): Promise<OrderChallengeState> {
  const row = await (prisma as any).customerVerification.findFirst({
    where: { tenantId, conversationId, scope: { startsWith: "order:" }, createdAt: { gt: new Date(now.getTime() - HOUR_MS) } },
    orderBy: { createdAt: "desc" },
    select: { id: true, scope: true, createdAt: true, verifiedAt: true, expiresAt: true, attempts: true, maxAttempts: true },
  });
  if (!row) return null;
  const state = row.verifiedAt ? "verified" : row.expiresAt > now && row.attempts < row.maxAttempts ? "live" : "spent";
  return { state, scope: String(row.scope), createdAt: row.createdAt, id: row.id };
}
