/**
 * Order verification by code (2026-12-04, Omer via the Supervisor).
 *
 * On reply engine v3 only WhatsApp proves who the customer is (the sender's number). A customer on a
 * channel that proves nothing (website chat, Instagram, Messenger, email) who asks about an order by its
 * number gets none of it until they type back a code sent to the destination STORED on that order: its
 * billing/shipping phone over the business's own WhatsApp (the approved gotcha_order_code template), else
 * the order's email (from our sender, in the store's name). Never a destination typed in chat.
 *
 * Nothing may tell the requester whether the order exists (Omer chose the neutral line, B):
 *  - the reply is the same fixed line whatever happens (the engine picks it before anything is looked up);
 *  - startOrderVerification does only the DB work that is the same either way (the challenge row and the
 *    cap) before it returns; the store read and the send run after, off the reply's path;
 *  - a missing order keeps a challenge whose hash no code matches, so a wrong code, the expiry and the cap
 *    read exactly as for a real one;
 *  - a real order nothing can carry a code to: the team is told quietly (a notification and an audit row,
 *    no status change, nothing the widget shows); the customer sees the same line.
 *
 * The grant is scoped to the order (customer-access-guard orderGrantScope): it opens that order only.
 */
import {
  prisma, outgoingMessageQueue, requestOrderVerification, armOrderVerification, markOrderVerificationUndeliverable,
  confirmCustomerVerification, latestOrderChallenge, tenantDisplayName, NOTIFICATIONS_EMAIL_QUEUE_NAME,
  ORDER_CODE_TEMPLATE_NAME, type EmailJobData,
} from "@chatcenter/shared";
import { isOptedOutOn } from "@chatcenter/shared/src/lib/marketing-optout";
import { Queue } from "bullmq";
import { executeAdapterTool } from "./connectors/integration-framework";
import { orderGrantScope, phoneSuffix } from "./connectors/customer-access-guard";
import { emitEvent } from "./notifications-emit";

export type OrderProvider = "shopify" | "woocommerce" | "monday";

// ─── The setting ────────────────────────────────────────────────────────────

/** The AI employee's "verify orders by code" setting, kept in AIAgent.interactiveMessages.orderVerification. */
export interface OrderVerificationSetting { enabled: boolean }

export function readOrderVerification(interactiveMessages: unknown): OrderVerificationSetting {
  return { enabled: (interactiveMessages as any)?.orderVerification?.enabled === true };
}

export function parseOrderVerification(raw: unknown): { ok: true; value: OrderVerificationSetting } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "orderVerification must be an object" };
  if (typeof (raw as any).enabled !== "boolean") return { ok: false, error: "orderVerification.enabled must be true or false" };
  return { ok: true, value: { enabled: (raw as any).enabled } };
}

// ─── What can carry a code ──────────────────────────────────────────────────

export type TemplateState = "missing" | "draft" | "pending" | "approved" | "rejected";

function templateStateOf(row: { status?: string } | null): TemplateState {
  if (!row) return "missing";
  switch (row.status) {
    case "APPROVED": return "approved";
    case "PENDING_APPROVAL": return "pending";
    case "REJECTED": return "rejected";
    default: return "draft";
  }
}

async function workspaceLanguage(tenantId: string): Promise<"he" | "en"> {
  const t = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { defaultLocale: true } }).catch(() => null);
  return String(t?.defaultLocale ?? "").toLowerCase().startsWith("he") ? "he" : "en";
}

/** The workspace's WhatsApp number that sends codes: its oldest connected, active one. */
async function codeNumber(tenantId: string): Promise<{ id: string } | null> {
  return prisma.channelAccount.findFirst({
    where: { tenantId, channel: "WHATSAPP" as any, isActive: true, connectionStatus: "CONNECTED" as any },
    orderBy: { createdAt: "asc" },
    select: { id: true },
  }).catch(() => null);
}

/** The order_code template a number would send, and its language: this number's own row first, else an unbound one. */
async function codeTemplate(tenantId: string, channelAccountId: string): Promise<{ row: any | null; language: "he" | "en" }> {
  const language = await workspaceLanguage(tenantId);
  const rows = await prisma.messageTemplate.findMany({
    where: { tenantId, channel: "WHATSAPP" as any, name: ORDER_CODE_TEMPLATE_NAME, language, OR: [{ channelAccountId }, { channelAccountId: null }] },
  }).catch(() => [] as any[]);
  const row = (rows as any[]).find((r) => r.channelAccountId === channelAccountId) ?? (rows as any[])[0] ?? null;
  return { row, language };
}

/**
 * For the setting's screen: the number codes go from and its template's state. Until the template is approved
 * (or with no WhatsApp number) codes go by email only; email is always the fallback.
 */
export async function orderVerificationAvailability(tenantId: string): Promise<{
  whatsapp: { channelAccountId: string; template: TemplateState; templateReason: string | null; ready: boolean } | null;
  email: true;
}> {
  const number = await codeNumber(tenantId);
  if (!number) return { whatsapp: null, email: true };
  const { row } = await codeTemplate(tenantId, number.id);
  const template = templateStateOf(row);
  return { whatsapp: { channelAccountId: number.id, template, templateReason: row?.rejectionReason ?? null, ready: template === "approved" }, email: true };
}

// ─── The lines (fixed wording, Omer 2026-12-04) ─────────────────────────────

export const ORDER_VERIFY_LINES = {
  /** 1b: the same for an order that exists and one that does not. */
  sent: {
    he: "כדי לשמור על פרטי ההזמנה, אם מספר ההזמנה נכון, נשלח קוד אימות לטלפון או למייל ששמורים בה. אפשר לכתוב אותו כאן?",
    en: "To keep order details safe: if the order number is right, a verification code is on its way to the phone or email saved on the order. Could you type it here?",
  },
  /** 2 */
  wrong: { he: "הקוד לא תואם. אפשר לבדוק ולנסות שוב?", en: "That code doesn't match. Could you check it and try again?" },
  /** 3 */
  spent: { he: "הקוד כבר לא בתוקף. לשלוח קוד חדש?", en: "That code is no longer valid. Shall we send a new one?" },
  /** 4: hands over openly (the cap counts every request, so it tells nothing about the order). */
  capped: { he: "לא ניתן לשלוח קוד נוסף כרגע, ולכן הפנייה הועברה לנציג אנושי.", en: "We can't send another code right now, so your request has been passed to a human agent." },
  /** 4, first half: before the agent's own hand-over line, when the agent has one (Supervisor, 2026-12-04). */
  cappedLead: { he: "לא ניתן לשלוח קוד נוסף כרגע.", en: "We can't send another code right now." },
  /** 6: before the answer about the order. */
  verified: { he: "תודה, האימות הצליח.", en: "Thanks, you're verified." },
} as const;

function codeEmail(locale: "he" | "en", store: string, code: string): { subject: string; body: string } {
  if (locale === "he") {
    return {
      subject: `קוד האימות שלך מ-${store}`,
      body: `קוד האימות שלך: ${code}\nהקוד בתוקף ל-10 דקות.\nהקוד נשלח כי מישהו ביקש פרטים על הזמנה בצ'אט של ${store}. אם זה לא היית את/ה, אפשר להתעלם מההודעה הזו.\n${store}`,
    };
  }
  return {
    subject: `Your verification code from ${store}`,
    body: `Your verification code: ${code}\nIt is valid for 10 minutes.\nThis code was sent because someone asked about an order in the ${store} chat. If it wasn't you, you can ignore this message.\n${store}`,
  };
}

// ─── Start: the request, then the store read and the send off the reply's path ──

export interface OrderVerifyDeps {
  readOrder: (tenantId: string, provider: OrderProvider, ref: string) => Promise<Record<string, any> | null | "error">;
  sendWhatsapp: (a: { tenantId: string; channelAccountId: string; phone: string; code: string; language: "he" | "en"; challengeId: string }) => Promise<boolean>;
  sendEmail: (a: { tenantId: string; to: string; subject: string; body: string; fromName: string; challengeId: string }) => Promise<boolean>;
  quietHandover: (a: { tenantId: string; conversationId: string; challengeId: string; why: "undeliverable" | "store_unreadable" }) => Promise<void>;
  later: (fn: () => Promise<void>) => void;
}

/** The order's STORED destinations: billing/shipping phone and the order email (Shopify: its customer's). */
export function storedDestinations(provider: OrderProvider, o: Record<string, any>): { phone: string | null; email: string | null } {
  // A Monday order row: the board's owner phone column (monday-order-status ownerPhoneColumnId). No email.
  if (provider === "monday") {
    const phone = String(o.ownerPhone ?? "").split(/[,;\/]/).map((p) => p.trim()).find((p) => !!phoneSuffix(p)) ?? null;
    return { phone, email: null };
  }
  const phones = provider === "woocommerce"
    ? [o.billing?.phone, o.shipping?.phone]
    : [o.shipping_address?.phone, o.billing_address?.phone, o.phone, o.customer?.phone];
  const emails = provider === "woocommerce" ? [o.billing?.email, o.email] : [o.email, o.contact_email, o.customer?.email];
  const phone = phones.map((p) => String(p ?? "").trim()).find((p) => !!phoneSuffix(p)) ?? null;
  const email = emails.map((e) => String(e ?? "").trim().toLowerCase()).find((e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) ?? null;
  return { phone, email };
}

/** An Israeli local number as WhatsApp wants it (972...), else its digits. */
function waDigits(phone: string): string {
  const d = phone.replace(/\D/g, "");
  return /^0\d{8,9}$/.test(d) ? `972${d.slice(1)}` : d;
}

/**
 * Deliver one challenge's code: read the order (internal scope), then WhatsApp, else email, else the quiet
 * hand-over. A missing order sends nothing. Never throws.
 */
export async function deliverOrderCode(a: {
  tenantId: string; conversationId: string; challengeId: string; provider: OrderProvider; ref: string; locale: "he" | "en";
}, deps: OrderVerifyDeps): Promise<"sent_whatsapp" | "sent_email" | "not_found" | "undeliverable" | "superseded" | "store_unreadable"> {
  try {
    const order = await deps.readOrder(a.tenantId, a.provider, a.ref);
    if (order === "error") {
      await deps.quietHandover({ tenantId: a.tenantId, conversationId: a.conversationId, challengeId: a.challengeId, why: "store_unreadable" });
      return "store_unreadable";
    }
    if (!order) return "not_found";
    const dest = storedDestinations(a.provider, order);
    const number = dest.phone ? await codeNumber(a.tenantId) : null;
    const tmpl = number ? await codeTemplate(a.tenantId, number.id) : null;
    const optedOut = dest.phone && number ? await phoneOptedOut(a.tenantId, waDigits(dest.phone)) : false;
    if (dest.phone && number && tmpl?.row?.status === "APPROVED" && !optedOut) {
      const code = await armOrderVerification({ tenantId: a.tenantId, challengeId: a.challengeId, target: { phone: dest.phone, email: dest.email }, method: "otp_order_whatsapp" });
      if (!code) return "superseded";
      if (await deps.sendWhatsapp({ tenantId: a.tenantId, channelAccountId: number.id, phone: waDigits(dest.phone), code, language: tmpl.language, challengeId: a.challengeId })) return "sent_whatsapp";
    }
    if (dest.email) {
      const code = await armOrderVerification({ tenantId: a.tenantId, challengeId: a.challengeId, target: { phone: dest.phone, email: dest.email }, method: "otp_order_email" });
      if (!code) return "superseded";
      const store = (await tenantDisplayName(a.tenantId)) ?? "";
      const mail = codeEmail(a.locale, store || (a.locale === "he" ? "החנות" : "the store"), code);
      if (await deps.sendEmail({ tenantId: a.tenantId, to: dest.email, subject: mail.subject, body: mail.body, fromName: store, challengeId: a.challengeId })) return "sent_email";
    }
    await markOrderVerificationUndeliverable(a.tenantId, a.challengeId);
    await deps.quietHandover({ tenantId: a.tenantId, conversationId: a.conversationId, challengeId: a.challengeId, why: "undeliverable" });
    return "undeliverable";
  } catch (err: any) {
    console.warn(`[order-verify] delivery failed conv=${a.conversationId} challenge=${a.challengeId}: ${String(err?.message ?? err).slice(0, 160)}`);
    return "undeliverable";
  }
}

async function phoneOptedOut(tenantId: string, digits: string): Promise<boolean> {
  const c = await prisma.contact.findFirst({
    where: { tenantId, channel: "WHATSAPP" as any, externalId: { in: [digits, `+${digits}`] } },
    select: { optOutChannels: true },
  }).catch(() => null);
  return !!c && isOptedOutOn(c.optOutChannels, "WHATSAPP");
}

/**
 * Open a challenge for an order and send its code after the reply. Awaits only the DB work that is the same
 * whether or not the order exists. "capped": past the hourly cap, nothing is opened.
 */
export async function startOrderVerification(a: {
  tenantId: string; conversationId: string; provider: OrderProvider; ref: string; locale: "he" | "en"; channelSenderId?: string | null;
}, deps: OrderVerifyDeps = liveDeps): Promise<"requested" | "capped" | "bad_ref"> {
  const scope = orderGrantScope(a.provider, a.ref);
  if (!scope) return "bad_ref";
  const r = await requestOrderVerification({ tenantId: a.tenantId, conversationId: a.conversationId, scope, channelSenderId: a.channelSenderId ?? null });
  if (r.outcome === "capped") return "capped";
  deps.later(async () => { await deliverOrderCode({ ...a, challengeId: r.challengeId }, deps); });
  return "requested";
}

export type CodeOutcome = "verified" | "wrong" | "spent";

/** A code typed in this conversation against its live order challenge. */
export async function confirmOrderCode(tenantId: string, conversationId: string, code: string): Promise<CodeOutcome> {
  const r = await confirmCustomerVerification({ tenantId, conversationId, code });
  if (r.ok && r.verified) return "verified";
  return r.verified === false && (r.remainingAttempts ?? 0) > 0 ? "wrong" : "spent";
}

/** The conversation's order challenge of the last hour (shared). A call, not a re-export: a module that mocks
 *  @chatcenter/shared without it still loads this one. */
export function latestOrderChallengeFor(...a: Parameters<typeof latestOrderChallenge>): ReturnType<typeof latestOrderChallenge> {
  return latestOrderChallenge(...a);
}

/** This conversation holds a live grant for exactly this order (scope "order:provider:ref"). */
export async function orderGranted(tenantId: string, conversationId: string, scope: string): Promise<boolean> {
  const row = await (prisma as any).customerVerification.findFirst({
    where: { tenantId, conversationId, scope, verifiedAt: { not: null }, expiresAt: { gt: new Date() } },
    select: { id: true },
  }).catch(() => null);
  return !!row;
}

// ─── The live effects ───────────────────────────────────────────────────────

/** Whether a lookup error means "no such order" (nothing to send) rather than "the store could not be read". */
function notFoundReason(reason: string): boolean {
  return /not[_\s-]?found|404|invalid.*order|no such|does not exist/i.test(reason);
}

export async function liveReadOrder(tenantId: string, provider: OrderProvider, ref: string): Promise<Record<string, any> | null | "error"> {
  const clean = String(ref).replace(/^#/, "").trim();
  if (provider === "monday") return readMondayOrderOwner(tenantId, clean);
  const tries: Array<{ tool: string; args: Record<string, unknown> }> = provider === "woocommerce"
    ? [{ tool: "woocommerce.get_order", args: { order_id: clean } }]
    : [{ tool: "shopify.order_lookup", args: { order_name: `#${clean}` } }, ...(/^\d{10,}$/.test(clean) ? [{ tool: "shopify.order_lookup", args: { order_id: clean } }] : [])];
  let errored = false;
  for (const t of tries) {
    const r: any = await executeAdapterTool({ tenantId, toolFunctionName: t.tool, args: t.args, accessScope: "internal" } as any).catch((e: any) => ({ ok: false, reason: String(e?.message ?? "error") }));
    if (r?.ok && r.result && typeof r.result === "object" && !Array.isArray(r.result)) return r.result;
    if (!r?.ok && !notFoundReason(String(r?.reason ?? ""))) errored = true;
  }
  return errored ? "error" : null;
}

/**
 * A Monday order's owner phone: the first order-number board with an owner phone column whose lookup column
 * holds exactly this number (the business's order status setup). Internal read, never shown to anyone.
 */
async function readMondayOrderOwner(tenantId: string, ref: string): Promise<Record<string, any> | null | "error"> {
  const ti = await (prisma as any).tenantIntegration.findFirst({
    where: { tenantId, status: "CONNECTED", integration: { slug: "monday" } },
    select: { config: true },
  }).catch(() => null);
  const boards: any[] = Array.isArray((ti?.config as any)?.orderStatus?.boards) ? (ti!.config as any).orderStatus.boards : [];
  let errored = false;
  for (const b of boards) {
    if (b?.match === "phone" || !b?.ownerPhoneColumnId || !b?.lookupColumnId) continue;
    const r: any = await executeAdapterTool({
      tenantId, toolFunctionName: "monday.find_items", accessScope: "internal",
      args: { board_id: String(b.boardId), column_id: String(b.lookupColumnId), value: ref, match: "exact", columns: [String(b.ownerPhoneColumnId), String(b.lookupColumnId)], limit: 5 },
    } as any).catch((e: any) => ({ ok: false, reason: String(e?.message ?? "error") }));
    if (!r?.ok) { errored = true; continue; }
    const items: any[] = Array.isArray(r.result?.items) ? r.result.items : [];
    const cell = (row: any, id: string) => String(row?.columns?.find((c: any) => c.id === id)?.text ?? "").trim();
    const row = items.find((it) => cell(it, String(b.lookupColumnId)).toLowerCase() === ref.toLowerCase());
    if (row) return { ownerPhone: cell(row, String(b.ownerPhoneColumnId)) };
  }
  return errored ? "error" : null;
}

async function liveSendWhatsapp(a: { tenantId: string; channelAccountId: string; phone: string; code: string; language: "he" | "en"; challengeId: string }): Promise<boolean> {
  // The row never holds the code: the template carries it to Meta, the body says only what was sent.
  const message = await prisma.message.create({
    data: {
      tenantId: a.tenantId, conversationId: null, channel: "WHATSAPP" as any, direction: "OUTBOUND",
      body: "[order verification code]", messageType: "template", status: "PENDING", senderName: "System",
      metadata: { source: "order_verification", challengeId: a.challengeId, template: { name: ORDER_CODE_TEMPLATE_NAME, language: a.language } },
    },
  });
  await outgoingMessageQueue.add("send", {
    tenantId: a.tenantId, conversationId: null, channel: "WHATSAPP", channelAccountId: a.channelAccountId,
    recipientExternalId: a.phone, body: "[order verification code]", messageType: "template", senderName: "System", messageId: message.id,
    templateName: ORDER_CODE_TEMPLATE_NAME, templateLanguage: a.language,
    // Meta's authentication template: the code in the body and in the copy-code button.
    templateComponents: [
      { type: "body", parameters: [{ type: "text", text: a.code }] },
      { type: "button", sub_type: "url", index: "0", parameters: [{ type: "text", text: a.code }] },
    ],
  } as any, { attempts: 3, backoff: { type: "exponential", delay: 1000 } });
  console.log(`[order-verify] code sent by WhatsApp challenge=${a.challengeId} number=${a.channelAccountId} message=${message.id}`);
  return true;
}

const REDIS_URL = process.env.REDIS_URL || "redis://localhost:6379";
let _emailQueue: Queue | null = null;
function emailQueue(): Queue {
  if (!_emailQueue) _emailQueue = new Queue(NOTIFICATIONS_EMAIL_QUEUE_NAME, { connection: { url: REDIS_URL } });
  return _emailQueue;
}

async function liveSendEmail(a: { tenantId: string; to: string; subject: string; body: string; fromName: string; challengeId: string }): Promise<boolean> {
  const job: EmailJobData = {
    tenantId: a.tenantId, userId: "", to: a.to, eventType: "order_verification_code", eventId: a.challengeId, priority: "HIGH",
    subject: a.subject, body: a.body, fromName: a.fromName || undefined,
    // The send log keeps this, never the code.
    logBody: "[order verification code withheld]",
    // A code the customer is waiting for is not held back by the per-user limit (no user here anyway).
    bypassRateLimit: true,
  };
  await emailQueue().add("send-email", job, { removeOnComplete: 1000, removeOnFail: 100, attempts: 5, backoff: { type: "exponential", delay: 2_000 }, jobId: `order-code-${a.challengeId}` });
  console.log(`[order-verify] code sent by email challenge=${a.challengeId}`);
  return true;
}

async function liveQuietHandover(a: { tenantId: string; conversationId: string; challengeId: string; why: "undeliverable" | "store_unreadable" }): Promise<void> {
  // No status change, no publish: the customer's widget shows nothing until a person writes.
  await emitEvent({
    type: "conversation.escalated", tenantId: a.tenantId,
    data: { reason: "order_verification_undeliverable", conversationId: a.conversationId, source: "order_verification" },
    metadata: { conversationId: a.conversationId },
  });
  await prisma.auditLog.create({
    data: {
      tenantId: a.tenantId, actorType: "ai", action: "ai.order_verification_undeliverable", targetType: "conversation", targetId: a.conversationId,
      metadata: { challengeId: a.challengeId, why: a.why } as any,
    },
  }).catch((err: any) => console.warn(`[order-verify] audit failed: ${err?.message}`));
}

export const liveDeps: OrderVerifyDeps = {
  readOrder: liveReadOrder,
  sendWhatsapp: liveSendWhatsapp,
  sendEmail: liveSendEmail,
  quietHandover: liveQuietHandover,
  later: (fn) => { setImmediate(() => { void fn().catch((err) => console.warn(`[order-verify] ${String(err?.message ?? err).slice(0, 160)}`)); }); },
};
