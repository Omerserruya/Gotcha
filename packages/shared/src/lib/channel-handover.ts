/**
 * Per channel account, what a hand-over does (2026-11-30, Omer approved the screen): hand over in the inbox (today's
 * behaviour), hand over with the owner's message, don't hand over (the employee keeps the conversation), or continue
 * on WhatsApp (non-WhatsApp accounts, when the tenant's primary WhatsApp number is connected).
 *
 * Stored as one durable setting per tenant, keyed by account id: no migration. The webchat widget's
 * behaviour.allowHumanHandoff is read as the account's mode until a mode is saved, and written as a mirror when one
 * is (one source of truth: this setting).
 */
import { readDurableSetting, writeDurableSetting } from "./durable-settings";
import { prisma } from "./prisma";

export const HANDOVER_SETTING_KEY = "channelHandover";
export const HANDOVER_MODES = ["inbox", "message", "none", "whatsapp"] as const;
export type HandoverMode = (typeof HANDOVER_MODES)[number];
export const HANDOVER_MESSAGE_MAX = 500;

export interface SavedHandover { mode: HandoverMode; message: string | null }
export interface HandoverView extends SavedHandover { whatsappAvailable: boolean; availableModes: HandoverMode[] }
export type HandoverInvalid = "mode_invalid" | "mode_unavailable" | "message_empty" | "message_too_long" | "whatsapp_unavailable";

/**
 * The modes whose routing is live (HANDOVER_LIVE_MODES, default "inbox,message,none"): the screen offers only these, so
 * it never offers a mode that does nothing yet. "none" is live since 2026-12-09 (Omer): the reply engine answers in place
 * of handing over (v3 engine, noPersonReply) and the worker never escalates on such an account. "whatsapp" is added when
 * its routing ships.
 */
export function liveHandoverModes(env: NodeJS.ProcessEnv = process.env): HandoverMode[] {
  const listed = String(env.HANDOVER_LIVE_MODES ?? "inbox,message,none").split(",").map((x) => x.trim()).filter(isMode);
  return [...new Set<HandoverMode>(["inbox", ...listed])];
}

const isMode = (v: unknown): v is HandoverMode => typeof v === "string" && (HANDOVER_MODES as readonly string[]).includes(v);

/** Every account's saved hand-over of a tenant (an unreadable setting reads as none saved). */
export async function readChannelHandovers(tenantId: string): Promise<Record<string, SavedHandover>> {
  try {
    const raw = await readDurableSetting(tenantId, HANDOVER_SETTING_KEY);
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    const out: Record<string, SavedHandover> = {};
    if (parsed && typeof parsed === "object") {
      for (const [id, v] of Object.entries(parsed as Record<string, any>)) {
        if (v && isMode(v.mode)) out[id] = { mode: v.mode, message: typeof v.message === "string" ? v.message : null };
      }
    }
    return out;
  } catch {
    return {};
  }
}

/** Save one account's hand-over beside the others. */
export async function writeChannelHandover(tenantId: string, accountId: string, saved: SavedHandover, updatedBy?: string): Promise<void> {
  const all = await readChannelHandovers(tenantId);
  all[accountId] = saved;
  await writeDurableSetting(tenantId, HANDOVER_SETTING_KEY, JSON.stringify(all), updatedBy);
}

/**
 * The PATCH body checked against what is saved: { mode, message? }. A message is trimmed and kept when the mode moves
 * away from "message", so choosing it again restores it.
 */
export function parseHandoverInput(
  body: unknown,
  ctx: { saved: SavedHandover | null; isWhatsAppAccount: boolean; whatsappAvailable: boolean; liveModes?: HandoverMode[] },
): { ok: true; saved: SavedHandover } | { ok: false; reason: HandoverInvalid } {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  if (!isMode(b.mode)) return { ok: false, reason: "mode_invalid" };
  if (ctx.liveModes && !ctx.liveModes.includes(b.mode)) return { ok: false, reason: "mode_unavailable" };
  const sent = typeof b.message === "string" ? b.message.trim() : undefined;
  if (sent !== undefined && sent.length > HANDOVER_MESSAGE_MAX) return { ok: false, reason: "message_too_long" };
  const message = sent !== undefined && sent.length ? sent : ctx.saved?.message ?? null;
  if (b.mode === "message" && !message) return { ok: false, reason: "message_empty" };
  if (b.mode === "whatsapp" && (ctx.isWhatsAppAccount || !ctx.whatsappAvailable)) return { ok: false, reason: "whatsapp_unavailable" };
  return { ok: true, saved: { mode: b.mode, message } };
}

/**
 * An account's hand-over as the screen and the routing read it: the saved one; else, for a webchat account, the
 * widget's allowHumanHandoff (off = "none"); else "inbox".
 */
export function handoverView(saved: SavedHandover | null | undefined, fallback: { widgetAllowsHandoff?: boolean | null }, whatsappAvailable: boolean, liveModes: HandoverMode[] = liveHandoverModes()): HandoverView {
  // What the screen may offer on this account: the live modes, "whatsapp" only where it can work.
  const availableModes = liveModes.filter((m) => m !== "whatsapp" || whatsappAvailable);
  if (saved) return { ...saved, whatsappAvailable, availableModes };
  const mode: HandoverMode = fallback.widgetAllowsHandoff === false ? "none" : "inbox";
  return { mode, message: null, whatsappAvailable, availableModes };
}

/** The engine's approved hand-over lines (reply-engine HANDOFF_LINE), word for word: what an owner's message replaces. */
export const ENGINE_HANDOFF_LINES = ["מעבירים אותך עכשיו לטיפול של נציג אנושי שימשיך מכאן.", "A person from the team will continue with you here."] as const;

/**
 * The customer line with the owner's hand-over message in place of the engine's fixed line: "statement + line" keeps
 * the statement and ends with the owner's text; a reply with no fixed line ends with it too; no reply is the message.
 */
export function withOwnerHandoverMessage(customerLine: string | null | undefined, message: string): string {
  const t = String(customerLine ?? "").trim();
  if (!t) return message;
  for (const line of ENGINE_HANDOFF_LINES) if (t.includes(line)) return t.replace(line, message).trim();
  return `${t} ${message}`.trim();
}

/**
 * The account's SAVED mode, or null (2026-12-09). Only an owner's explicit choice turns hand-over off in the engine: the
 * widget's allowHumanHandoff fallback (false by default) shows as "none" on the screen but never stops a hand-over.
 */
export async function savedHandoverMode(tenantId: string, channelAccountId: string | null | undefined): Promise<HandoverMode | null> {
  if (!channelAccountId) return null;
  return (await readChannelHandovers(tenantId))[channelAccountId]?.mode ?? null;
}

/** The conversation's account is saved as "none" (2026-12-09): no hand-over to a person on it, from any path. */
export async function handoverOffFor(tenantId: string, conversationId: string, db: any = prisma): Promise<boolean> {
  const conv = await db.conversation.findFirst({ where: { id: conversationId, tenantId }, select: { channelAccountId: true } });
  return (await savedHandoverMode(tenantId, conv?.channelAccountId ?? null)) === "none";
}

/**
 * On a "none" account, the cases the owner hears about (Omer, 2026-12-09): the customer asked for a person, or reported
 * a damaged item. The conversation is marked; nobody is assigned and the customer is never promised a call back.
 */
export type NoPersonAlert = "asked_for_person" | "damaged_item";
export const NO_PERSON_ALERT_EVENT = "handover_unavailable";
/**
 * "missing_fact keep conversation" (2026-12-15, contract with Instagram-Team): the AI kept the conversation and asked
 * the team one question it could not answer. A system line in the thread (metadata { systemEvent, teamQuestion,
 * engine }), the team notification and an audit row; never an assignment or a hand-over.
 */
export const TEAM_QUESTION_EVENT = "team_question";

/**
 * What the customer is told in place of a hand-over on an account set to "none" (2026-12-09; the customer copy needs
 * Omer). No person is promised and the AI keeps the conversation.
 */
export const NO_PERSON_LINE = {
  he: "בצ'אט הזה אין מענה של נציג אנושי, אבל אני כאן ואשמח לעזור ככל שאפשר.",
  en: "There's no live agent on this chat, but I'm here and happy to help as much as I can.",
} as const;
