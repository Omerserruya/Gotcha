/**
 * Outbound to one customer (Omer's roadmap 1, 2026-12-06): a person in the business starts or continues a
 * conversation with one customer on a channel they choose.
 *
 * - search: the tenant's own contacts by name, phone or email, folded by person (personId), with each person's
 *   channel rows. Local only: a CRM row with no contact has no channel to send on.
 * - reach: for one person, every (channel row x connected number/page/mailbox) pair and what may be sent there NOW:
 *   free text until a time, a template only (WhatsApp past 24 hours, with the number's approved templates), or nothing
 *   (Instagram and Messenger past their window; a browser chat; opted out).
 * - start: the send itself. The same window rule the outgoing worker applies (B7), checked before anything is written,
 *   so a refused send leaves no row. A new conversation starts human-owned: the AI never answers the customer's reply
 *   on its own. An existing one is taken over exactly as an inbox reply takes it (human_replied).
 *
 * Nothing here is new send logic: the job is the inbox send's job (humanAgent, emailThread, template fields), and the
 * outgoing worker re-checks the window.
 */
import {
  prisma, outgoingMessageQueue, getRedis, writeAudit,
  hasReplyWindow, lastInboundAtForRecipient, replyWindowFor, sendAllowed, type ReplyWindow,
  buildTemplateComponents, renderTemplateText,
  decryptCredentials, numberHealthFor, numberHealth, outboundVerdict, type NumberHealth,
} from "@chatcenter/shared";
import { conversationAccountScope } from "@chatcenter/shared/src/lib/channel-account-reattach";
import * as messageService from "./message.service";
import { takeOverOnHumanReply } from "./reopen-on-send";
import { contactTagRefs, type TagRef } from "./tag.service";
import { templateView, type TemplateView } from "../lib/template-view";

export const EMAIL_CHANNELS = new Set(["GMAIL", "OUTLOOK", "EMAIL"]);
/** Delivered over the visitor's socket only: there is no address to start a conversation at. */
export const BROWSER_CHANNELS = new Set(["WEBCHAT", "SHOPIFY_LIVE_CHAT"]);
export const SEARCH_MAX = 25;
export const BODY_MAX = 4096;
export const SUBJECT_MAX = 200;
export const NAME_MAX = 100;

/**
 * A typed address as the contact row keeps it, for the account's channel. Pure.
 * WhatsApp: E.164 ("+972 50-123-4567") → the digits WhatsApp ids are ("972501234567"). Email: lowercased.
 * Other channels can't be typed (an Instagram or Messenger id is only learned from the customer's own message).
 */
export function addressFor(channel: string, raw: string): { externalId: string; phone?: string; email?: string } {
  const v = String(raw ?? "").trim();
  if (channel === "WHATSAPP") {
    const compact = v.replace(/[\s().-]/g, "");
    if (!/^\+[1-9]\d{7,14}$/.test(compact)) throw new OutboundError("ADDRESS_INVALID");
    return { externalId: compact.slice(1), phone: compact };
  }
  if (EMAIL_CHANNELS.has(channel)) {
    const email = v.toLowerCase();
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new OutboundError("ADDRESS_INVALID");
    return { externalId: email, email };
  }
  throw new OutboundError("ADDRESS_CHANNEL_UNSUPPORTED");
}
const REQUEST_TTL_S = 24 * 60 * 60;
const REDIS_TIMEOUT_MS = 1500;

export class OutboundError extends Error {
  constructor(public code: string, public status = 400, public extra: Record<string, unknown> = {}) { super(code); }
}

// ─── search ────────────────────────────────────────────────

export interface PersonHit {
  /** The person's id: personId when the unifier linked rows, else the one contact's id. */
  id: string;
  displayName: string | null;
  phone: string | null;
  email: string | null;
  avatarUrl: string | null;
  channels: Array<{ contactId: string; channel: string; address: string }>;
  tagRefs?: TagRef[];
}

/** Digits of a phone query, so "052-123 4567" finds "+972521234567" by its tail. Pure. */
export function phoneDigits(q: string): string | null {
  const d = q.replace(/\D/g, "");
  if (d.length < 5) return null;
  return d.startsWith("0") ? d.slice(1) : d;
}

/** Folds contact rows into people, keeping the order of first appearance. Pure. */
export function foldPeople(rows: Array<{ id: string; personId: string | null; channel: string; externalId: string; displayName: string | null; phone: string | null; email: string | null; avatarUrl?: string | null }>): PersonHit[] {
  const out = new Map<string, PersonHit>();
  for (const r of rows) {
    const key = r.personId ?? r.id;
    let p = out.get(key);
    if (!p) { p = { id: key, displayName: r.displayName, phone: r.phone, email: r.email, avatarUrl: r.avatarUrl ?? null, channels: [] }; out.set(key, p); }
    p.displayName ??= r.displayName; p.phone ??= r.phone; p.email ??= r.email; p.avatarUrl ??= r.avatarUrl ?? null;
    if (!p.channels.some((c) => c.contactId === r.id)) p.channels.push({ contactId: r.id, channel: r.channel, address: r.externalId });
  }
  return [...out.values()];
}

const CONTACT_SELECT = { id: true, personId: true, channel: true, externalId: true, displayName: true, phone: true, email: true, avatarUrl: true, updatedAt: true } as const;

export async function searchPeople(tenantId: string, q: string, limit = 20, cursor?: string | null): Promise<{ data: PersonHit[]; nextCursor: string | null }> {
  const query = q.trim().slice(0, 100);
  if (query.length < 2) return { data: [], nextCursor: null };
  const take = Math.min(Math.max(1, limit), SEARCH_MAX);
  const digits = phoneDigits(query);
  const or: any[] = [
    { displayName: { contains: query, mode: "insensitive" } },
    { email: { contains: query, mode: "insensitive" } },
    { externalId: { contains: query, mode: "insensitive" } },
  ];
  if (digits) or.push({ phone: { contains: digits } }, { externalId: { contains: digits } });
  const [afterAt, afterId] = decodeCursor(cursor);
  const rows = await prisma.contact.findMany({
    where: {
      tenantId,
      mergedIntoId: null,
      OR: or,
      ...(afterAt ? { AND: [{ OR: [{ updatedAt: { lt: afterAt } }, { updatedAt: afterAt, id: { lt: afterId! } }] }] } : {}),
    },
    orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
    take: take + 1,
    select: CONTACT_SELECT,
  });
  const page = rows.slice(0, take);
  const last = page[page.length - 1];
  const nextCursor = rows.length > take && last ? encodeCursor(last.updatedAt, last.id) : null;
  // A person's other channel rows, so the compose can offer every channel they are reachable on.
  const personIds = [...new Set(page.map((r) => r.personId).filter((x): x is string => !!x))];
  const siblings = personIds.length
    ? await prisma.contact.findMany({ where: { tenantId, mergedIntoId: null, personId: { in: personIds } }, select: CONTACT_SELECT })
    : [];
  const people = foldPeople([...page, ...siblings]);
  // Each person's customer tags, from all their rows (2026-12-06). Decoration: on failure, none.
  const refs = await contactTagRefs(tenantId, [...page, ...siblings].map((r) => r.id)).catch(() => new Map<string, TagRef[]>());
  for (const p of people) {
    const seen = new Map<string, TagRef>();
    for (const c of p.channels) for (const t of refs.get(c.contactId) ?? []) seen.set(t.id, t);
    p.tagRefs = [...seen.values()];
  }
  return { data: people, nextCursor };
}

const encodeCursor = (at: Date, id: string) => Buffer.from(`${at.toISOString()}|${id}`).toString("base64url");
function decodeCursor(c?: string | null): [Date | null, string | null] {
  if (!c) return [null, null];
  try {
    const [at, id] = Buffer.from(c, "base64url").toString("utf8").split("|");
    const d = new Date(at!);
    return Number.isNaN(d.getTime()) || !id ? [null, null] : [d, id];
  } catch { return [null, null]; }
}

// ─── reach ─────────────────────────────────────────────────

export type ReachRefusal = "OPTED_OUT" | "BROWSER_ONLY" | "NO_CONNECTED_ACCOUNT";

export interface ReachOption {
  /** Null only for a typed address that is no contact yet (reachForAddress). */
  contactId: string | null;
  channel: string;
  address: string;
  channelAccountId: string | null;
  accountName: string | null;
  /** What may be sent now; null when nothing may (see refusal). */
  mode: "free" | "template_only" | "closed" | null;
  window: ReplyWindow | null;
  refusal: ReachRefusal | null;
  /** WhatsApp only: the number's approved templates, as the customer will read them (lib/template-view). */
  templates?: TemplateView[];
  /** Email: a subject is required for a new conversation (none open on this account). */
  needsSubject?: true;
  /** The OPEN conversation a send on this account continues (the same lookup the send makes), or null. */
  openConversationId: string | null;
  /**
   * WhatsApp only (2026-12-09): can the number send now. state is Meta's health_status (available |
   * limited | blocked | unknown); paymentIssue / noCredit: a send on it failed for payment (Meta 131042) in
   * the last 24 hours. metaBlocked refuses every send (NUMBER_BLOCKED); noCredit refuses a template
   * (PAYMENT_ISSUE) and lets a free reply in the window go with a warning; metaWarning goes with a
   * warning (NUMBER_LIMITED).
   */
  health?: NumberHealth;
}

/** The number's health for outbound; never throws (unknown on any failure). */
export async function healthOfNumber(tenantId: string, accountId: string): Promise<NumberHealth> {
  try {
    const a = await prisma.channelAccount.findFirst({ where: { id: accountId, tenantId }, select: { id: true, externalId: true, credentials: true } });
    if (!a) return numberHealth("unknown", false);
    let token: string | null = null;
    try {
      const raw: any = a.credentials;
      const creds = typeof raw === "string" ? decryptCredentials(raw) : raw;
      token = typeof creds?.accessToken === "string" ? creds.accessToken : null;
    } catch { token = null; }
    return await numberHealthFor(tenantId, { id: a.id, externalId: a.externalId }, token);
  } catch {
    return numberHealth("unknown", false);
  }
}

/** The approved templates of one WhatsApp number (the inbox picker's rule: bound to it, or to none). */
export async function usableTemplates(tenantId: string, channelAccountId: string | null) {
  return prisma.messageTemplate.findMany({
    where: {
      tenantId, status: "APPROVED", isActive: true,
      OR: [{ channel: "WHATSAPP" as any }, { channel: null }],
      AND: [{ OR: [{ channelAccountId }, { channelAccountId: null }] }],
    },
    orderBy: [{ name: "asc" }, { language: "asc" }],
  });
}

function optedOut(contact: { optOutChannels: unknown }, channel: string): boolean {
  const list = Array.isArray(contact.optOutChannels) ? contact.optOutChannels : [];
  return list.map((x) => String(x).toUpperCase()).includes(channel.toUpperCase());
}

/** The OPEN conversation with this address on this account: what a send continues. One lookup for reach and send. */
async function openConversation(tenantId: string, channel: string, channelAccountId: string, customerExternalId: string) {
  const accountScope = await conversationAccountScope(prisma as any, { tenantId, channel: channel as any, channelAccountId });
  return prisma.conversation.findFirst({ where: { tenantId, customerExternalId, channel: channel as any, ...accountScope, status: "OPEN" } });
}

export async function reachFor(tenantId: string, contactId: string, now = new Date()): Promise<ReachOption[]> {
  const contact = await prisma.contact.findFirst({ where: { id: contactId, tenantId }, select: { id: true, personId: true, mergedIntoId: true } });
  if (!contact) throw new OutboundError("CONTACT_NOT_FOUND", 404);
  const rootId = contact.mergedIntoId ?? contact.id;
  const root = contact.mergedIntoId ? await prisma.contact.findFirst({ where: { id: rootId, tenantId }, select: { id: true, personId: true } }) : contact;
  const rows = await prisma.contact.findMany({
    where: { tenantId, mergedIntoId: null, OR: [{ id: rootId }, ...(root?.personId ? [{ personId: root.personId }] : [])] },
    select: { id: true, channel: true, externalId: true, optOutChannels: true },
  });
  const channels = [...new Set(rows.map((r) => String(r.channel)))];
  const accounts = channels.length
    ? await prisma.channelAccount.findMany({
        where: { tenantId, channel: { in: channels as any }, isActive: true, connectionStatus: "CONNECTED" as any },
        select: { id: true, channel: true, displayName: true },
        orderBy: { createdAt: "asc" },
      })
    : [];
  const out: ReachOption[] = [];
  for (const r of rows) {
    const channel = String(r.channel);
    const base = { contactId: r.id, channel, address: r.externalId };
    if (BROWSER_CHANNELS.has(channel)) { out.push({ ...base, channelAccountId: null, accountName: null, mode: null, window: null, refusal: "BROWSER_ONLY", openConversationId: null }); continue; }
    if (optedOut(r, channel)) { out.push({ ...base, channelAccountId: null, accountName: null, mode: null, window: null, refusal: "OPTED_OUT", openConversationId: null }); continue; }
    const mine = accounts.filter((a) => String(a.channel) === channel);
    if (!mine.length) { out.push({ ...base, channelAccountId: null, accountName: null, mode: null, window: null, refusal: "NO_CONNECTED_ACCOUNT", openConversationId: null }); continue; }
    for (const a of mine) {
      let window: ReplyWindow | null = null;
      if (hasReplyWindow(channel)) {
        const last = await lastInboundAtForRecipient({ tenantId, channel, channelAccountId: a.id, customerExternalId: r.externalId }).catch(() => null);
        window = replyWindowFor(channel, last, now, { human: true });
      }
      const open = await openConversation(tenantId, channel, a.id, r.externalId);
      const option: ReachOption = { ...base, channelAccountId: a.id, accountName: a.displayName, mode: window?.mode ?? "free", window, refusal: null, openConversationId: open?.id ?? null };
      if (channel === "WHATSAPP") {
        option.templates = (await usableTemplates(tenantId, a.id)).map(templateView);
        option.health = await healthOfNumber(tenantId, a.id);
      }
      if (EMAIL_CHANNELS.has(channel) && !open) option.needsSubject = true;
      out.push(option);
    }
  }
  return out;
}

/**
 * What may be sent to a typed address from one account (2026-12-06): the same option /reach gives a found customer,
 * so the compose shows one row either way and the server alone decides. An address that is already a contact on this
 * channel is that contact (its window, its open conversation, its opt-out); a new one has never written.
 */
export async function reachForAddress(tenantId: string, channelAccountId: string, address: string, now = new Date()): Promise<ReachOption> {
  if (!channelAccountId) throw new OutboundError("CHANNEL_ACCOUNT_REQUIRED");
  const account = await prisma.channelAccount.findFirst({
    where: { id: channelAccountId, tenantId },
    select: { id: true, channel: true, displayName: true, isActive: true, connectionStatus: true },
  });
  if (!account) throw new OutboundError("CHANNEL_ACCOUNT_NOT_FOUND", 404);
  const channel = String(account.channel);
  const typed = addressFor(channel, address);
  let contact: any = await prisma.contact.findFirst({ where: { tenantId, channel: account.channel as any, externalId: typed.externalId } });
  if (contact?.mergedIntoId) contact = (await prisma.contact.findFirst({ where: { id: contact.mergedIntoId, tenantId } })) ?? contact;
  const base = { contactId: contact?.id ?? null, channel, address: typed.externalId };
  const none = { channelAccountId: account.id, accountName: account.displayName, mode: null, window: null, openConversationId: null };
  if (!account.isActive || String(account.connectionStatus) !== "CONNECTED") return { ...base, ...none, refusal: "NO_CONNECTED_ACCOUNT" };
  if (contact && optedOut(contact, channel)) return { ...base, ...none, refusal: "OPTED_OUT" };
  let window: ReplyWindow | null = null;
  if (hasReplyWindow(channel)) {
    // A new address has never written: WhatsApp's window is closed, a template only.
    const last = contact ? await lastInboundAtForRecipient({ tenantId, channel, channelAccountId: account.id, customerExternalId: typed.externalId }).catch(() => null) : null;
    window = replyWindowFor(channel, last, now, { human: true });
  }
  const open = contact ? await openConversation(tenantId, channel, account.id, typed.externalId) : null;
  const option: ReachOption = { ...base, channelAccountId: account.id, accountName: account.displayName, mode: window?.mode ?? "free", window, refusal: null, openConversationId: open?.id ?? null };
  if (channel === "WHATSAPP") {
    option.templates = (await usableTemplates(tenantId, account.id)).map(templateView);
    option.health = await healthOfNumber(tenantId, account.id);
  }
  if (EMAIL_CHANNELS.has(channel) && !open) option.needsSubject = true;
  return option;
}

// ─── start ─────────────────────────────────────────────────

export interface StartInput {
  contactId?: string;
  externalId?: string;
  channel?: string;
  channelAccountId: string;
  messageType?: "text" | "template";
  body?: string;
  templateId?: string;
  variables?: Record<string, string | number>;
  subject?: string;
  /**
   * A customer who is no contact yet (2026-12-06, "type a new one"): an E.164 phone for a WhatsApp account, an email
   * address for an email account. The contact is made only when the send passes every check.
   */
  address?: string;
  /** The new contact's name, when the agent typed one. */
  name?: string;
  /** Email, on an open conversation: start a new thread (with this subject) instead of replying in the open one. */
  newThread?: boolean;
  /** The client's id for this send: the same id within 24 hours returns the first send, never a second one. */
  requestId?: string;
}

export interface Sender { userId: string; email?: string | null; isInternal?: boolean; support?: unknown }

/** Validates the shape before any read. Pure. */
export function validateStart(input: StartInput): { messageType: "text" | "template"; body: string; subject: string | null } {
  if (!input.channelAccountId || typeof input.channelAccountId !== "string") throw new OutboundError("CHANNEL_ACCOUNT_REQUIRED");
  if (!input.contactId && !(input.externalId && input.channel) && !(typeof input.address === "string" && input.address.trim())) throw new OutboundError("CONTACT_REQUIRED");
  if (input.name !== undefined && (typeof input.name !== "string" || input.name.trim().length > NAME_MAX)) throw new OutboundError("NAME_TOO_LONG");
  const messageType = input.messageType === "template" ? "template" : "text";
  if (input.messageType && input.messageType !== "text" && input.messageType !== "template") throw new OutboundError("MESSAGE_TYPE_INVALID");
  if (input.requestId !== undefined && (typeof input.requestId !== "string" || !/^[A-Za-z0-9_-]{8,100}$/.test(input.requestId))) throw new OutboundError("REQUEST_ID_INVALID");
  if (messageType === "template") {
    if (!input.templateId) throw new OutboundError("TEMPLATE_REQUIRED_ID");
    return { messageType, body: "", subject: null };
  }
  const body = typeof input.body === "string" ? input.body.trim() : "";
  if (!body) throw new OutboundError("TEXT_REQUIRED");
  if (body.length > BODY_MAX) throw new OutboundError("TEXT_TOO_LONG");
  const subject = typeof input.subject === "string" ? input.subject.trim() : "";
  if (subject.length > SUBJECT_MAX) throw new OutboundError("SUBJECT_TOO_LONG");
  return { messageType, body, subject: subject || null };
}

/** A Redis call that cannot hang the request (the 11-15 Redis-hang trap). Null when Redis is slow or down. */
async function bounded<T>(p: Promise<T>): Promise<T | null> {
  return Promise.race([p.catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), REDIS_TIMEOUT_MS))]);
}

export async function startOutbound(tenantId: string, sender: Sender, input: StartInput): Promise<{ conversation: any; message: any; replayed?: true; warning?: string }> {
  const { messageType, body: typedBody, subject } = validateStart(input);

  // Idempotency: the first send under this id wins; a repeat returns it.
  const reqKey = input.requestId ? `outbound:req:${tenantId}:${input.requestId}` : null;
  if (reqKey) {
    const redis = getRedis();
    const claimed = await bounded(redis.set(reqKey, "pending", "EX", REQUEST_TTL_S, "NX"));
    if (claimed === null) {
      const prior = await bounded(redis.get(reqKey));
      if (prior && prior !== "pending") {
        const message = await prisma.message.findFirst({ where: { id: prior, tenantId } });
        const conversation = message?.conversationId ? await prisma.conversation.findFirst({ where: { id: message.conversationId, tenantId } }) : null;
        if (message && conversation) return { conversation, message, replayed: true };
      }
      if (prior === "pending") throw new OutboundError("REQUEST_IN_PROGRESS", 409);
    }
  }
  try {
    const result = await startOnce(tenantId, sender, input, messageType, typedBody, subject);
    if (reqKey) await bounded(getRedis().set(reqKey, result.message.id, "EX", REQUEST_TTL_S));
    return result;
  } catch (err) {
    if (reqKey) await bounded(getRedis().del(reqKey));
    throw err;
  }
}

async function startOnce(tenantId: string, sender: Sender, input: StartInput, messageType: "text" | "template", typedBody: string, subject: string | null) {
  const account = await prisma.channelAccount.findFirst({
    where: { id: input.channelAccountId, tenantId },
    select: { id: true, channel: true, isActive: true, connectionStatus: true },
  });
  if (!account) throw new OutboundError("CHANNEL_ACCOUNT_NOT_FOUND", 404);

  // The customer: a contact, or a typed address (an existing contact on this channel is used, never a second one).
  let contact: any = null;
  let typed: { externalId: string; phone?: string; email?: string } | null = null;
  if (input.contactId) {
    contact = await prisma.contact.findFirst({ where: { id: input.contactId, tenantId } });
  } else if (typeof input.address === "string" && input.address.trim()) {
    typed = addressFor(String(account.channel), input.address);
    contact = await prisma.contact.findFirst({ where: { tenantId, channel: account.channel as any, externalId: typed.externalId } });
    if (contact?.mergedIntoId) contact = (await prisma.contact.findFirst({ where: { id: contact.mergedIntoId, tenantId } })) ?? contact;
  } else {
    contact = await prisma.contact.findFirst({ where: { tenantId, channel: input.channel as any, externalId: String(input.externalId) } });
  }
  if (!contact && !typed) throw new OutboundError("CONTACT_NOT_FOUND", 404);
  const channel = String(contact?.channel ?? account.channel);
  const externalId: string = contact?.externalId ?? typed!.externalId;
  if (BROWSER_CHANNELS.has(channel)) throw new OutboundError("BROWSER_ONLY", 409);
  if (contact && optedOut(contact as any, channel)) throw new OutboundError("OPTED_OUT", 409);
  if (String(account.channel) !== channel) throw new OutboundError("CHANNEL_MISMATCH");
  if (!account.isActive || String(account.connectionStatus) !== "CONNECTED") throw new OutboundError("CHANNEL_NOT_CONNECTED", 409);

  // The template, from the number's approved list only.
  let tmpl: any = null;
  let values: Record<string, string> = {};
  if (messageType === "template") {
    if (channel !== "WHATSAPP") throw new OutboundError("TEMPLATES_WHATSAPP_ONLY");
    tmpl = (await usableTemplates(tenantId, account.id)).find((t: any) => t.id === input.templateId) ?? null;
    if (!tmpl) throw new OutboundError("TEMPLATE_NOT_USABLE", 409);
    values = Object.fromEntries(Object.entries(input.variables ?? {}).map(([k, v]) => [k, String(v)]));
  }
  const body = tmpl ? renderTemplateText(tmpl, values) : typedBody;

  // The number itself (2026-12-09): Meta blocked it, or its WABA could not pay for a send in the last day.
  let warning: string | undefined;
  if (channel === "WHATSAPP") {
    const health = await healthOfNumber(tenantId, account.id);
    const verdict = outboundVerdict(health, messageType);
    if (verdict.refuse) throw new OutboundError(verdict.refuse, 409, { health });
    warning = verdict.warn;
  }

  // The window, before anything is written (the B7 rule; a person sends: the Human Agent window counts).
  if (hasReplyWindow(channel)) {
    // A new address has never written: WhatsApp's window is closed, so a template only.
    const last = contact ? await lastInboundAtForRecipient({ tenantId, channel, channelAccountId: account.id, customerExternalId: externalId }) : null;
    const window = replyWindowFor(channel, last, new Date(), { human: true });
    const verdict = sendAllowed(window, messageType);
    if (!verdict.ok) throw new OutboundError(verdict.code, 409, { error: verdict.message, replyWindow: window });
  }

  const isEmail = EMAIL_CHANNELS.has(channel);
  let conversation: any = contact ? await openConversation(tenantId, channel, account.id, externalId) : null;
  const isNew = !conversation;
  // Email: a new conversation is a new thread; an open one replies in its thread (the subject is not used) unless the
  // agent asked for a new thread. A new thread needs its subject.
  const newThread = isEmail && (isNew || input.newThread === true);
  if (newThread && !subject) throw new OutboundError("SUBJECT_REQUIRED");

  // Every check passed: now a typed address becomes a contact (a concurrent send that made it first is used).
  let createdContact = false;
  if (!contact) {
    const name = typeof input.name === "string" && input.name.trim() ? input.name.trim() : null;
    try {
      contact = await prisma.contact.create({
        data: { tenantId, channel: account.channel as any, externalId, displayName: name, ...(typed!.phone ? { phone: typed!.phone } : {}), ...(typed!.email ? { email: typed!.email } : {}), source: "outbound" } as any,
      });
      createdContact = true;
    } catch (err: any) {
      if (err?.code !== "P2002") throw err;
      contact = await prisma.contact.findFirst({ where: { tenantId, channel: account.channel as any, externalId } });
      if (!contact) throw err;
    }
  }

  if (!conversation) {
    // Human-owned from the first message: the AI never answers the customer's reply on its own.
    conversation = await prisma.conversation.create({
      data: {
        tenantId,
        channel: contact.channel,
        channelAccountId: account.id,
        customerExternalId: externalId,
        customerName: contact.displayName,
        assignedAgentId: sender.userId,
        handledBy: "human",
        isHandedOver: true,
        status: "OPEN",
        lastMessageAt: new Date(),
      } as any,
    });
  } else {
    await takeOverOnHumanReply(tenantId, conversation, sender as any, messageType);
    if (!conversation.assignedAgentId) {
      conversation = await prisma.conversation.update({ where: { id: conversation.id }, data: { assignedAgentId: sender.userId } });
    }
  }

  const emailThread = newThread ? { subject: subject! } : undefined;
  const message = await messageService.create({
    tenantId,
    conversationId: conversation.id,
    direction: "OUTBOUND",
    body,
    messageType,
    senderName: sender.email ?? undefined,
    metadata: {
      outboundStart: { requestId: input.requestId ?? null, newConversation: isNew },
      ...(tmpl ? { template: { id: tmpl.id, name: tmpl.name, language: tmpl.language } } : {}),
      ...(emailThread ? { email: { subject: emailThread.subject } } : {}),
    },
  } as any);

  await outgoingMessageQueue.add("send", {
    tenantId,
    conversationId: conversation.id,
    channel,
    channelAccountId: account.id,
    recipientExternalId: externalId,
    body,
    messageType,
    senderName: sender.email ?? undefined,
    // Typed by a person: may use Meta's Human Agent window (Instagram, Messenger; HUMAN_AGENT_TAG).
    humanAgent: true,
    messageId: message.id,
    ...(tmpl ? { templateName: tmpl.name, templateLanguage: tmpl.language || "en", templateComponents: buildTemplateComponents(tmpl, values) } : {}),
    ...(isEmail ? { emailThread, emailReplyMode: emailThread ? "new" : "reply" } : {}),
  } as any, { attempts: 3, backoff: { type: "exponential", delay: 1000 } });

  await writeAudit({
    tenantId,
    actorType: "user",
    actorId: sender.userId,
    action: "conversation.outbound_started",
    targetType: "conversation",
    targetId: conversation.id,
    metadata: { channel, channelAccountId: account.id, contactId: contact.id, newContact: createdContact, messageType, newConversation: isNew, newThread, templateName: tmpl?.name ?? null },
  });

  return { conversation, message, ...(warning ? { warning } : {}) };
}
