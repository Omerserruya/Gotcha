/**
 * Glassix ticket -> GOTCHA shapes, pure (2026-12-06).
 *
 * Field names follow Glassix's v1.2 docs (2026-12-09, checked against get-ticket.md and get-all-users.md: a transaction
 * is keyed by guidTransactionId and has no id; users and the owner carry UserName; an attachment has a type enum,
 * Image/Video/Audio/Document/File, and no content type). Where a name varies both are read. ASSUMPTIONS:
 *   - a ticket's customer is its first participant of type "Client"; its protocolType names the channel and its
 *     identifier is the phone number or email address;
 *   - a transaction's sender is fromParticipantId (or an embedded fromParticipant); "Client" is the customer and
 *     anything else (User, Bot, System) is the business;
 *   - type "Note" is an internal note; "Message" (or no type with text or attachments) is a message; ticket events
 *     (TicketOpened, TicketClosed, assignments) carry nothing to import.
 */
import { normalizePhone } from "@chatcenter/shared";

export type ImportChannel = "WHATSAPP" | "EMAIL" | "WEBCHAT" | "MESSENGER" | "INSTAGRAM";

export interface GlassixCustomer {
  /** customerExternalId: digits for a phone, a lowercased address for email, "glassix:<id>" otherwise. */
  key: string;
  channel: ImportChannel;
  name: string | null;
  phone: string | null;
  email: string | null;
}

export interface GlassixAttachment {
  uri: string;
  /** Glassix gives none; set only when a payload carries one. The download's own header is used first anyway. */
  contentType: string;
  fileName: string | null;
  /** Glassix's attachment type (Image, Video, Audio, Document, File, ...), lowercased. */
  type: string | null;
}

export interface GlassixItem {
  id: string;
  at: Date;
  kind: "message" | "note";
  direction: "INBOUND" | "OUTBOUND";
  text: string;
  /** The business-side author (a Glassix user), for "handled by" and note authors. */
  authorName: string | null;
  authorEmail: string | null;
  attachments: GlassixAttachment[];
}

/**
 * Glassix protocolType -> GOTCHA channel. The docs' enum: SMS, WhatsApp, Mail, Web, FBmessenger, WebViaSMS, TelegramBot,
 * FacebookFeed, InstagramFeed, PhoneCall, Viber, AppleBusinessChat, GoogleBusinessMessages, GoogleBusinessReviews.
 * GOTCHA has no SMS, Viber or Telegram channel (a ChannelType value is a migration). Omer 2026-12-09: Viber and
 * Telegram tickets are not imported (unsupportedProtocol, counted "not supported"); SMS comes in as history keyed on
 * the phone, so it joins the same customer (PHONE_PROTOCOLS).
 */
const CHANNEL: Record<string, ImportChannel> = {
  whatsapp: "WHATSAPP",
  mail: "EMAIL",
  email: "EMAIL",
  web: "WEBCHAT",
  webwidget: "WEBCHAT",
  fbmessenger: "MESSENGER",
  facebookmessenger: "MESSENGER",
  messenger: "MESSENGER",
  facebookfeed: "MESSENGER",
  instagramfeed: "INSTAGRAM",
  instagramdm: "INSTAGRAM",
  instagram: "INSTAGRAM",
};

/** Channels GOTCHA does not carry: the ticket is not imported. */
const UNSUPPORTED = new Set(["viber", "telegrambot", "telegram"]);

/** The ticket is on Viber or Telegram, by its customer's protocol or the ticket's primary one (the list header). */
export function unsupportedProtocol(ticket: Record<string, any>): boolean {
  const client = (Array.isArray(ticket?.participants) ? ticket.participants : []).find((p: any) => String(p?.type ?? "").toLowerCase() === "client");
  return UNSUPPORTED.has(protocolKey(client?.protocolType ?? ticket?.primaryProtocolType ?? ticket?.protocolType));
}

/** Protocols whose participant identifier is a phone number. */
const PHONE_PROTOCOLS = new Set(["sms", "webviasms", "phonecall"]);
const protocolKey = (v: unknown) => String(v ?? "").replace(/[^a-z]/gi, "").toLowerCase();

/** E.164 for a phone-like identifier, or "". */
function e164Of(identifier: string | null): string {
  if (!identifier) return "";
  const e = normalizePhone(identifier.startsWith("+") || identifier.startsWith("0") ? identifier : `+${identifier.replace(/\D/g, "")}`);
  return /^\+\d{7,15}$/.test(e) ? e : "";
}

export function channelFor(protocolType: unknown): ImportChannel | null {
  return CHANNEL[protocolKey(protocolType)] ?? null;
}

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : typeof v === "number" ? String(v) : null);

function participants(ticket: Record<string, any>): Array<Record<string, any>> {
  return Array.isArray(ticket.participants) ? ticket.participants : [];
}

const isClient = (p: Record<string, any> | null | undefined) => String(p?.type ?? "").toLowerCase() === "client";

export function customerOf(ticket: Record<string, any>): GlassixCustomer | null {
  const client = participants(ticket).find(isClient);
  if (!client) return null;
  const protocol = client.protocolType ?? ticket.primaryProtocolType ?? ticket.protocolType;
  const channel = channelFor(protocol) ?? "WEBCHAT";
  const identifier = str(client.identifier) ?? str(client.address);
  const name = str(client.displayName) ?? str(client.name) ?? str(client.fullName);
  if (channel === "WHATSAPP") {
    // E.164 for the contact's phone, its digits for the WhatsApp id (the live channel's customerExternalId shape).
    const e164 = e164Of(identifier);
    if (e164) return { key: e164.slice(1), channel, name, phone: e164, email: null };
  }
  if (PHONE_PROTOCOLS.has(protocolKey(protocol))) {
    // SMS and calls: the phone is the customer. Keyed "sms:<digits>" so it never mixes with a web visitor id, and the
    // phone is on the contact, so the same person's WhatsApp contact is found by it.
    const e164 = e164Of(identifier);
    if (e164) return { key: `sms:${e164.slice(1)}`, channel, name, phone: e164, email: null };
  }
  if (channel === "EMAIL" && identifier && identifier.includes("@")) {
    const email = identifier.toLowerCase();
    return { key: email, channel, name, phone: null, email };
  }
  // Web chat, Messenger, Instagram, or a phone/email we cannot read: keyed on Glassix's own contact, never mixed
  // with a live channel's ids.
  const id = str(client.contactId) ?? str(client.id) ?? identifier;
  if (!id) return null;
  return { key: `glassix:${id}`, channel, name, phone: null, email: null };
}

export function htmlToText(html: string): string {
  return html
    .replace(/<\s*br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, "\n")
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function itemsOf(ticket: Record<string, any>): GlassixItem[] {
  const byId = new Map<string, Record<string, any>>();
  for (const p of participants(ticket)) { const id = str(p.id); if (id) byId.set(id, p); }
  const txs: Array<Record<string, any>> = Array.isArray(ticket.transactions) ? ticket.transactions : [];
  const out: GlassixItem[] = [];
  for (const t of txs) {
    // Glassix keys a transaction by guidTransactionId (get-ticket.md); id is read only as a fallback.
    const id = str(t.guidTransactionId) ?? str(t.id);
    const at = new Date(t.dateTime ?? t.date ?? t.createdAt ?? "");
    if (!id || !Number.isFinite(at.getTime())) continue;
    const type = String(t.type ?? "").toLowerCase();
    const text = str(t.text) ?? (typeof t.html === "string" ? htmlToText(t.html) : "") ?? "";
    const attachments: GlassixAttachment[] = (Array.isArray(t.attachments) ? t.attachments : [])
      .map((a: any) => ({ uri: str(a?.uri) ?? str(a?.url) ?? "", contentType: str(a?.contentType) ?? "", fileName: str(a?.originalFileName) ?? str(a?.fileName) ?? str(a?.name), type: str(a?.type)?.toLowerCase() ?? null }))
      .filter((a: GlassixAttachment) => a.uri);
    let kind: GlassixItem["kind"] | null = null;
    if (type === "note") kind = "note";
    else if (type === "message" || (!type && (text || attachments.length))) kind = "message";
    if (!kind || (!text && !attachments.length)) continue;
    const from = t.fromParticipant ?? byId.get(str(t.fromParticipantId) ?? "") ?? null;
    const fromClient = isClient(from);
    out.push({
      id,
      at,
      kind,
      direction: kind === "message" && fromClient ? "INBOUND" : "OUTBOUND",
      text,
      authorName: fromClient ? null : str(from?.displayName) ?? str(from?.name) ?? str(from?.fullName),
      authorEmail: fromClient ? null : (str(from?.UserName) ?? str(from?.userName) ?? (str(from?.identifier)?.includes("@") ? str(from?.identifier) : null))?.toLowerCase() ?? null,
      attachments,
    });
  }
  return out.sort((a, b) => a.at.getTime() - b.at.getTime());
}

export function ticketTags(ticket: Record<string, any>): string[] {
  const raw: unknown[] = Array.isArray(ticket.tags) ? ticket.tags : [];
  const names = raw.map((t: any) => (typeof t === "string" ? t : str(t?.name))).filter((n): n is string => !!n && !!n.trim());
  return [...new Set(names.map((n) => n.trim().slice(0, 50)))];
}

/** The ticket owner's email, for "handled by". */
export function ownerEmail(ticket: Record<string, any>): string | null {
  const o = ticket.owner;
  const e = str(o?.UserName) ?? str(o?.userName) ?? str(o?.email) ?? (typeof o === "string" ? o : null);
  return e && e.includes("@") ? e.toLowerCase() : null;
}

/** GOTCHA's tag palette (services/conversation tag.service TAG_PALETTE): each colour reads with white text at 4.5:1. */
export const TAG_PALETTE = ["#2563EB", "#15803D", "#DC2626", "#B45309", "#7C3AED", "#DB2777", "#0E7490", "#4D7C0F", "#C2410C", "#4F46E5", "#0F766E", "#9333EA"];

/** A Glassix tag colour mapped to the nearest palette colour; anything unreadable gets the first. */
export function nearestPaletteColor(color: unknown): string {
  const m = /^#?([0-9a-f]{6}|[0-9a-f]{3})$/i.exec(String(color ?? "").trim());
  if (!m) return TAG_PALETTE[0]!;
  const hex = m[1]!.length === 3 ? m[1]!.split("").map((c) => c + c).join("") : m[1]!;
  const rgb = (h: string) => [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
  const [r, g, b] = rgb(hex);
  let best = TAG_PALETTE[0]!;
  let bestD = Infinity;
  for (const p of TAG_PALETTE) {
    const [pr, pg, pb] = rgb(p.slice(1));
    const d = (r! - pr!) ** 2 + (g! - pg!) ** 2 + (b! - pb!) ** 2;
    if (d < bestD) { bestD = d; best = p; }
  }
  return best;
}

const MIME_EXT: Record<string, string> = {
  "image/jpeg": ".jpg", "image/png": ".png", "image/gif": ".gif", "image/webp": ".webp",
  "audio/ogg": ".ogg", "audio/mpeg": ".mp3", "audio/mp4": ".m4a", "audio/aac": ".aac", "audio/amr": ".amr",
  "video/mp4": ".mp4", "video/3gpp": ".3gp", "video/quicktime": ".mov",
  "application/pdf": ".pdf", "text/plain": ".txt", "text/csv": ".csv",
  "application/msword": ".doc", "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
  "application/vnd.ms-excel": ".xls", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
};

/** The extension to ask the store for: the file's own, else the type's. The store allowlists it again. */
export function extFor(fileName: string | null, contentType: string): string {
  const own = fileName ? /\.[a-z0-9]{1,5}$/i.exec(fileName)?.[0]?.toLowerCase() : null;
  return own ?? MIME_EXT[contentType.split(";")[0]!.trim().toLowerCase()] ?? "";
}

export function messageTypeFor(contentType: string, fileName: string | null, glassixType?: string | null): "image" | "audio" | "video" | "document" {
  const t = contentType.toLowerCase();
  const e = extFor(fileName, contentType);
  // Glassix's own type decides when the bytes did not say (Image, Video, Audio; Document and File are documents).
  if (!t || t === "application/octet-stream") {
    const g = String(glassixType ?? "").toLowerCase();
    if (g === "image" || g === "video" || g === "audio") return g;
  }
  if (t.startsWith("image/") || [".jpg", ".jpeg", ".png", ".gif", ".webp"].includes(e)) return "image";
  if (t.startsWith("audio/") || [".ogg", ".mp3", ".m4a", ".aac", ".amr", ".opus"].includes(e)) return "audio";
  if (t.startsWith("video/") || [".mp4", ".3gp", ".mov"].includes(e)) return "video";
  return "document";
}

/**
 * Windows, newest first, each at most one calendar month: Glassix allows "one calendar month" per tickets/list call
 * (get-tickets-list.md), so a fixed 30 days fails across February. Each window starts at its end minus one calendar
 * month, the day clamped to the shorter month's last day (31 March -> 28/29 February), never earlier than since.
 */
export function monthWindows(since: Date, until: Date): Array<{ since: string; until: string }> {
  const out: Array<{ since: string; until: string }> = [];
  let end = until;
  while (end.getTime() > since.getTime()) {
    const start = new Date(Math.max(since.getTime(), oneMonthBefore(end).getTime()));
    out.push({ since: start.toISOString(), until: end.toISOString() });
    end = start;
  }
  return out;
}

export function oneMonthBefore(d: Date): Date {
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() - 1;
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(d.getUTCDate(), last), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds()));
}

/**
 * A window halved, for "Too many results": the newer half first (windows run newest first). Halving goes on down to
 * one day (Omer 2026-12-09): a window under two days is not split again, and its 400 fails the import as before.
 */
export function splitWindow(w: { since: string; until: string }): Array<{ since: string; until: string }> | null {
  const a = Date.parse(w.since);
  const b = Date.parse(w.until);
  if (!(b - a >= 2 * 86_400_000)) return null;
  const mid = new Date(a + Math.floor((b - a) / 2)).toISOString();
  return [{ since: mid, until: w.until }, { since: w.since, until: mid }];
}
