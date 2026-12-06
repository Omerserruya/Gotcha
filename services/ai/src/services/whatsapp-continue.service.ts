/**
 * "Continue on WhatsApp" (W2 2026-11-22, item E 2026-11-27): ONE send for the three ways in:
 *   - the website widget's "enter your phone" (routes/embedded-chat.ts /whatsapp-phone-handoff);
 *   - an automation's continue_on_whatsapp step (the worker, through /api/internal/whatsapp-continue);
 *   - the AI employee's continue_on_whatsapp tool (reply engine v3).
 *
 * The business's own connected WhatsApp number sends the visitor its approved website_chat_handoff template from
 * its own WABA, carrying the website conversation's code in the quick-reply button, so the visitor's reply joins the
 * same thread (the merge link the inbox and the model read). Never GOTCHA's number. Mode "code" (no phone send
 * possible) is the wa.me link with the code: the visitor writes first, no template, no charge.
 */
import crypto from "crypto";
import {
  prisma, withCrossTenantAccess, getRedis, normalizeWebchatConfig, outgoingMessageQueue, normalizeWhatsappPhone, waMeDigits,
  HANDOFF_TTL_SECONDS, handoffRefKey, handoffConversationKey, newHandoffRef, handoffMessage, waMeUrl,
  PHONE_HANDOFF_SOURCE, handoffButtonPayload, handoffPendingKey, phoneHandoffLimitKeys,
  type HandoffRecord, type HandoffPending, type WebchatConfig,
} from "@chatcenter/shared";
import { isOptedOutOn } from "@chatcenter/shared/src/lib/marketing-optout";
import { waHandoffModeFor, phoneHandoffTemplate } from "./website-widget.service";

export type ContinueOutcome = "sent" | "link" | "no_number" | "invalid_phone" | "rate_limited" | "try_again" | "unavailable";
export interface ContinueResult { outcome: ContinueOutcome; url?: string; ref?: string; digits?: string; channelAccountId?: string; messageId?: string }
export interface ContinueConsent { text: string; source: "widget" | "automation" | "ai_employee"; flowId?: string | null }

/**
 * The website conversation's one handoff code (the link and the phone send share it): the stored one, else a new one
 * tied to this conversation and number, kept as long as the code. Null when five random codes in a row were taken.
 */
export async function conversationRef(conv: { id: string; tenantId: string }, whatsappChannelAccountId: string): Promise<string | null> {
  const redis = getRedis();
  let ref: string | null = await redis.get(handoffConversationKey(conv.id));
  if (ref) return ref;
  const record: HandoffRecord = { tenantId: conv.tenantId, conversationId: conv.id, whatsappChannelAccountId, createdAt: new Date().toISOString() };
  for (let i = 0; i < 5 && !ref; i++) {
    const candidate = newHandoffRef((n) => crypto.randomBytes(n));
    if (await redis.set(handoffRefKey(candidate), JSON.stringify(record), "EX", HANDOFF_TTL_SECONDS, "NX")) ref = candidate;
  }
  if (!ref) return null;
  await redis.set(handoffConversationKey(conv.id), ref, "EX", HANDOFF_TTL_SECONDS);
  return ref;
}

/** One counter per limit; the first one over its maximum refuses. Counts the attempt either way. */
export async function overLimit(keys: Array<{ key: string; max: number; ttl: number }>): Promise<boolean> {
  const redis = getRedis();
  let over = false;
  for (const k of keys) {
    const n = Number(await redis.incr(k.key));
    if (n === 1) await redis.expire(k.key, k.ttl);
    if (n > k.max) over = true;
  }
  return over;
}

/** A website conversation's widget settings, by its own WEBCHAT channel account (same tenant only). */
export async function websiteChatConfig(conv: { tenantId: string; channelAccountId?: string | null }): Promise<WebchatConfig | null> {
  if (!conv.channelAccountId) return null;
  const account = await withCrossTenantAccess(() => prisma.channelAccount.findFirst({
    where: { id: conv.channelAccountId!, tenantId: conv.tenantId, channel: "WEBCHAT" },
    select: { credentials: true },
  }));
  return account ? normalizeWebchatConfig(account.credentials) : null;
}

/**
 * Continue this website conversation on WhatsApp. With a phone and mode "phone" available: the template send (opt-out,
 * the limits and the approved template checked first). Otherwise, or when asked for "code": the wa.me link. Never
 * throws for a business reason; the outcome says what happened.
 */
export async function continueOnWhatsapp(args: {
  conv: { id: string; tenantId: string; channelAccountId?: string | null };
  config: WebchatConfig;
  mode: "phone" | "code";
  phone?: string | null;
  consent?: ContinueConsent | null;
  locale: "he" | "en";
  ip?: string | null;
}): Promise<ContinueResult> {
  const { conv, config, locale } = args;
  const { mode, target } = await withCrossTenantAccess(() => waHandoffModeFor(conv.tenantId, config.ux));
  if (!target || !target.channelAccountId) return { outcome: "no_number" };
  const ref = await conversationRef(conv, target.channelAccountId);
  if (!ref) return { outcome: "try_again" };
  const link: ContinueResult = { outcome: "link", url: waMeUrl(target.digits, handoffMessage(ref, locale)), ref };
  // "both" offers the number form beside the link: a number sent there is a phone hand-over too.
  if (args.mode === "code" || (mode !== "phone" && mode !== "both")) return link;

  const digits = waMeDigits(normalizeWhatsappPhone(args.phone ?? ""));
  if (!digits) return { outcome: "invalid_phone" };
  const consent = args.consent;
  if (!consent?.text) return link;

  // A number that opted out of this business's WhatsApp messages gets none, not even this one.
  const contact = await withCrossTenantAccess(() => prisma.contact.findFirst({
    where: { tenantId: conv.tenantId, channel: "WHATSAPP" as any, externalId: { in: [digits, `+${digits}`] } },
    select: { optOutChannels: true },
  }));
  if (contact && isOptedOutOn(contact.optOutChannels, "WHATSAPP")) return link;

  const now = new Date();
  const limited = await overLimit(phoneHandoffLimitKeys({
    channelAccountId: target.channelAccountId, digits, websiteConversationId: conv.id, ip: String(args.ip ?? "-"),
    tenantId: conv.tenantId, day: now.toISOString().slice(0, 10), hour: now.toISOString().slice(0, 13),
  }));
  if (limited) return { outcome: "rate_limited" };

  const { row: template, language } = await withCrossTenantAccess(() => phoneHandoffTemplate(conv.tenantId, target.channelAccountId!));
  if (!template || template.status !== "APPROVED") return link;

  const message = await withCrossTenantAccess(() => prisma.message.create({
    data: {
      tenantId: conv.tenantId, conversationId: null, channel: "WHATSAPP" as any, direction: "OUTBOUND",
      body: template.body, messageType: "template", status: "PENDING", senderName: "System",
      metadata: {
        source: PHONE_HANDOFF_SOURCE,
        template: { name: template.name, language },
        handoff: {
          websiteConversationId: conv.id, ref, channelAccountId: target.channelAccountId,
          consent: { text: consent.text.slice(0, 300), source: consent.source, ...(consent.flowId ? { flowId: consent.flowId } : {}), at: now.toISOString() },
        },
      },
    },
  }));
  const pending: HandoffPending = { ref, messageId: message.id, websiteConversationId: conv.id };
  await getRedis().set(handoffPendingKey(target.channelAccountId, digits), JSON.stringify(pending), "EX", HANDOFF_TTL_SECONDS);
  await outgoingMessageQueue.add("send", {
    tenantId: conv.tenantId, conversationId: null, channel: "WHATSAPP", channelAccountId: target.channelAccountId,
    recipientExternalId: digits, body: template.body, messageType: "template", senderName: "System", messageId: message.id,
    templateName: template.name, templateLanguage: language,
    templateComponents: [{ type: "button", sub_type: "quick_reply", index: "0", parameters: [{ type: "payload", payload: handoffButtonPayload(ref) }] }],
  } as any, { attempts: 3, backoff: { type: "exponential", delay: 1000 } });
  console.log(`[wa-continue] sent conv=${conv.id} number=${target.channelAccountId} message=${message.id} via=${consent.source}`);
  return { outcome: "sent", digits, channelAccountId: target.channelAccountId, messageId: message.id, ref };
}

/**
 * Whether the tenant's website chat can continue on WhatsApp at all, for the employee's setting: "phone" (the
 * template send), "code" (the link only), or not (why).
 */
export async function continueAvailability(tenantId: string): Promise<{ ok: boolean; mode: "phone" | "code" | "both" | "off"; why?: "no_whatsapp_number" | "no_website_chat" }> {
  const web = await prisma.channelAccount.findFirst({ where: { tenantId, channel: "WEBCHAT" as any, isActive: true }, select: { credentials: true }, orderBy: { createdAt: "asc" } }).catch(() => null);
  if (!web) return { ok: false, mode: "off", why: "no_website_chat" };
  const { mode } = await waHandoffModeFor(tenantId, normalizeWebchatConfig(web.credentials).ux).catch(() => ({ mode: "off" as const }));
  return mode === "off" ? { ok: false, mode, why: "no_whatsapp_number" } : { ok: true, mode };
}

/** The AI employee's "offer to continue on WhatsApp" setting, kept in AIAgent.interactiveMessages.whatsappContinue. */
export interface WhatsappContinueSetting { enabled: boolean; when: "on_handover" | "visitor_asks" | "custom"; rule?: string }
export const WHATSAPP_CONTINUE_WHEN = ["on_handover", "visitor_asks", "custom"] as const;

/** The stored setting, read leniently (off when missing or malformed). */
export function readWhatsappContinue(interactiveMessages: unknown): WhatsappContinueSetting {
  const v = (interactiveMessages as any)?.whatsappContinue;
  const when = WHATSAPP_CONTINUE_WHEN.includes(v?.when) ? v.when : "visitor_asks";
  const rule = when === "custom" && typeof v?.rule === "string" && v.rule.trim() ? v.rule.trim().slice(0, 500) : undefined;
  return { enabled: v?.enabled === true, when, ...(rule ? { rule } : {}) };
}

/** A PATCH body's setting, checked: the setting, or the refusal's message. The rule only with when "custom". */
export function parseWhatsappContinue(raw: unknown): { ok: true; value: WhatsappContinueSetting } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "whatsappContinue must be an object" };
  const v = raw as any;
  if (typeof v.enabled !== "boolean") return { ok: false, error: "whatsappContinue.enabled must be true or false" };
  if (!WHATSAPP_CONTINUE_WHEN.includes(v.when)) return { ok: false, error: `whatsappContinue.when must be one of ${WHATSAPP_CONTINUE_WHEN.join(", ")}` };
  if (v.when === "custom") {
    if (typeof v.rule !== "string" || !v.rule.trim()) return { ok: false, error: "whatsappContinue.rule is required when when is custom" };
    if (v.rule.trim().length > 500) return { ok: false, error: "whatsappContinue.rule is at most 500 characters" };
    return { ok: true, value: { enabled: v.enabled, when: "custom", rule: v.rule.trim() } };
  }
  return { ok: true, value: { enabled: v.enabled, when: v.when } };
}
