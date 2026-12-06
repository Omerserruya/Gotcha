/**
 * Glassix ticket -> GOTCHA shapes, pure (2026-12-06).
 *
 * Field names follow Glassix's v1.2 docs; where a name varies between doc pages both are read. ASSUMPTIONS:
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

export interface GlassixAttachment { uri: string; contentType: string; fileName: string | null }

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

const CHANNEL: Record<string, ImportChannel> = {
  whatsapp: "WHATSAPP",
  mail: "EMAIL",
  email: "EMAIL",
  web: "WEBCHAT",
  webwidget: "WEBCHAT",
  facebookmessenger: "MESSENGER",
  messenger: "MESSENGER",
  instagramdm: "INSTAGRAM",
  instagram: "INSTAGRAM",
};

export function channelFor(protocolType: unknown): ImportChannel | null {
  const k = String(protocolType ?? "").replace(/[^a-z]/gi, "").toLowerCase();
  return CHANNEL[k] ?? null;
}

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : typeof v === "number" ? String(v) : null);

function participants(ticket: Record<string, any>): Array<Record<string, any>> {
  return Array.isArray(ticket.participants) ? ticket.participants : [];
}

const isClient = (p: Record<string, any> | null | undefined) => String(p?.type ?? "").toLowerCase() === "client";

export function customerOf(ticket: Record<string, any>): GlassixCustomer | null {
  const client = participants(ticket).find(isClient);
  if (!client) return null;
  const channel = channelFor(client.protocolType ?? ticket.protocolType) ?? "WEBCHAT";
  const identifier = str(client.identifier) ?? str(client.address);
  const name = str(client.displayName) ?? str(client.name) ?? str(client.fullName);
  if (channel === "WHATSAPP") {
    // E.164 for the contact's phone, its digits for the WhatsApp id (the live channel's customerExternalId shape).
    const e164 = identifier ? normalizePhone(identifier.startsWith("+") || identifier.startsWith("0") ? identifier : `+${identifier.replace(/\D/g, "")}`) : "";
    if (/^\+\d{7,15}$/.test(e164)) return { key: e164.slice(1), channel, name, phone: e164, email: null };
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
    const id = str(t.id);
    const at = new Date(t.dateTime ?? t.date ?? t.createdAt ?? "");
    if (!id || !Number.isFinite(at.getTime())) continue;
    const type = String(t.type ?? "").toLowerCase();
    const text = str(t.text) ?? (typeof t.html === "string" ? htmlToText(t.html) : "") ?? "";
    const attachments: GlassixAttachment[] = (Array.isArray(t.attachments) ? t.attachments : [])
      .map((a: any) => ({ uri: str(a?.uri) ?? str(a?.url) ?? "", contentType: str(a?.contentType) ?? "", fileName: str(a?.originalFileName) ?? str(a?.fileName) ?? str(a?.name) }))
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
      authorEmail: fromClient ? null : (str(from?.userName) ?? (str(from?.identifier)?.includes("@") ? str(from?.identifier) : null))?.toLowerCase() ?? null,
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
  const e = str(o?.userName) ?? str(o?.email) ?? (typeof o === "string" ? o : null);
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

export function messageTypeFor(contentType: string, fileName: string | null): "image" | "audio" | "video" | "document" {
  const t = contentType.toLowerCase();
  const e = extFor(fileName, contentType);
  if (t.startsWith("image/") || [".jpg", ".jpeg", ".png", ".gif", ".webp"].includes(e)) return "image";
  if (t.startsWith("audio/") || [".ogg", ".mp3", ".m4a", ".aac", ".amr", ".opus"].includes(e)) return "audio";
  if (t.startsWith("video/") || [".mp4", ".3gp", ".mov"].includes(e)) return "video";
  return "document";
}

/** Month windows, newest first, each at most 30 days (Glassix caps tickets/list at one month). */
export function monthWindows(since: Date, until: Date): Array<{ since: string; until: string }> {
  const out: Array<{ since: string; until: string }> = [];
  const STEP = 30 * 86_400_000;
  let end = until.getTime();
  while (end > since.getTime()) {
    const start = Math.max(since.getTime(), end - STEP);
    out.push({ since: new Date(start).toISOString(), until: new Date(end).toISOString() });
    end = start;
  }
  return out;
}
