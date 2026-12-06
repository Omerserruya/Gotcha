/**
 * Who wrote it: the voice is learned from the business's PEOPLE only.
 *
 * Prod Alea 2026-11-23: the import learned the WhatsApp Business app's away
 * message as the business's voice ("use automatic templates for opening hours",
 * "copy the service-closed message", "send 'thanks, we got your message'").
 * Everything a machine sent on the business's behalf is somebody else's voice:
 * the AI, an idle reminder, an automation or flow, a broadcast, an approved
 * template, and the app's own away/greeting messages. And a text sent the same
 * way in conversation after conversation is a template, not a person writing.
 *
 * ── Who counts (an allow-list, as live-voice.service argues) ──
 *   - imported history (written on the phone before GOTCHA, by construction a person);
 *   - an echo of a message typed in the WhatsApp Business app (source whatsapp_business_app);
 *   - an inbox send by a signed-in person (senderName is their email).
 * Anything else outbound is excluded and COUNTED by reason, so the stored
 * evidence says what was left out.
 *
 * ── Then two content rules ──
 *   - auto_timing: a business message within AUTO_WINDOW_MS of the customer's
 *     message (either side), with no earlier human reply in that conversation.
 *     A person does not answer in seconds; the app's away/greeting does. The
 *     same rule as incoming-worker auto-echo.service, applied to history, where
 *     no echo flag exists.
 *   - repeated_template: a text of TEMPLATE_MIN_WORDS+ words sent in
 *     TEMPLATE_MIN_CONVERSATIONS+ different conversations (an away or greeting
 *     message, a saved quick reply). Short replies like "תודה 🙏" are exempt:
 *     repeating a short thanks is exactly how a person here writes.
 */
import { isPlaceholder, type VoiceMessage } from "./brand-voice";

export const AUTO_WINDOW_MS = 8_000;
export const TEMPLATE_MIN_CONVERSATIONS = 3;
export const TEMPLATE_MIN_WORDS = 6;

export type VoiceExcludeReason =
  | "ai_bot"
  | "idle"
  | "automation"
  | "broadcast"
  | "app_auto"
  | "template_message"
  | "not_a_person"
  | "placeholder"
  | "auto_timing"
  | "repeated_template";

export const VOICE_EXCLUDE_REASONS: VoiceExcludeReason[] = [
  "ai_bot", "idle", "automation", "broadcast", "app_auto", "template_message", "not_a_person", "placeholder", "auto_timing", "repeated_template",
];

export interface RawVoiceMessage {
  direction: "INBOUND" | "OUTBOUND";
  body: string;
  conversationId: string;
  at: Date;
  origin?: string | null;
  senderName?: string | null;
  /** metadata.source */
  source?: string | null;
  broadcastId?: string | null;
  messageType?: string | null;
}

export interface HumanVoiceInput {
  /** The business's people's replies, the voice corpus. */
  outbound: VoiceMessage[];
  /** The customers' messages in the same conversations (for per-situation pairs). */
  inbound: VoiceMessage[];
  excluded: Record<VoiceExcludeReason, number>;
}

const AUTOMATION_SOURCES = new Set(["automation", "flow", "trigger", "reply_keyword", "workflow", "chatbot"]);

/** Why an outbound message is not a person's, or null when it is one. */
export function machineReason(m: RawVoiceMessage): VoiceExcludeReason | null {
  const source = (m.source ?? "").toLowerCase();
  const sender = (m.senderName ?? "").trim();
  if (source === "whatsapp_business_app_auto") return "app_auto";
  if (source === "ai_bot" || source === "ai" || sender === "AI Bot") return "ai_bot";
  if (source.startsWith("idle_")) return "idle";
  if (m.broadcastId || source === "broadcast" || sender === "Broadcast") return "broadcast";
  if (AUTOMATION_SOURCES.has(source) || sender === "System") return "automation";
  const type = (m.messageType ?? "text").toLowerCase();
  if (type === "template" || type === "system") return "template_message";
  if (m.origin === "HISTORICAL_IMPORT") return null;
  if (source === "whatsapp_business_app") return null;
  if (sender.includes("@")) return null;
  return "not_a_person";
}

/** The text a template is recognised by: case, spacing and the name after a greeting do not matter. */
export function templateKey(body: string): string {
  return String(body ?? "")
    .toLowerCase()
    .replace(/^((?:היי|הי|שלום|אהלן|hi|hey|hello)[\s,!]+)[^\s,!.?]+/u, "$1{name}")
    .replace(/\s+/g, " ")
    .trim();
}

const wordCount = (s: string) => s.split(/\s+/).filter(Boolean).length;

export function humanBusinessReplies(all: RawVoiceMessage[]): HumanVoiceInput {
  const excluded = Object.fromEntries(VOICE_EXCLUDE_REASONS.map((r) => [r, 0])) as Record<VoiceExcludeReason, number>;
  const inbound: VoiceMessage[] = [];
  const candidates: VoiceMessage[] = [];
  for (const m of all) {
    if (!m.conversationId) continue;
    if (m.direction === "INBOUND") {
      if ((m.messageType ?? "text") !== "system" && (m.body ?? "").trim()) inbound.push({ body: m.body, conversationId: m.conversationId, at: m.at });
      continue;
    }
    const why = machineReason(m);
    if (why) { excluded[why] += 1; continue; }
    const body = (m.body ?? "").trim();
    if (!body || isPlaceholder(body)) { excluded.placeholder += 1; continue; }
    candidates.push({ body: m.body, conversationId: m.conversationId, at: m.at });
  }

  // auto_timing, per conversation, in time order.
  const inboundBy = new Map<string, number[]>();
  for (const m of inbound) {
    const arr = inboundBy.get(m.conversationId) ?? [];
    arr.push(m.at.getTime());
    inboundBy.set(m.conversationId, arr);
  }
  const byConv = new Map<string, VoiceMessage[]>();
  for (const m of candidates) {
    const arr = byConv.get(m.conversationId) ?? [];
    arr.push(m);
    byConv.set(m.conversationId, arr);
  }
  const timed: VoiceMessage[] = [];
  for (const [conv, msgs] of byConv) {
    msgs.sort((a, b) => a.at.getTime() - b.at.getTime());
    const ins = inboundBy.get(conv) ?? [];
    let personSpoke = false;
    for (const m of msgs) {
      const t = m.at.getTime();
      const nearInbound = ins.some((x) => Math.abs(x - t) <= AUTO_WINDOW_MS);
      if (!personSpoke && nearInbound) { excluded.auto_timing += 1; continue; }
      personSpoke = true;
      timed.push(m);
    }
  }

  // repeated_template, across conversations.
  const convsByKey = new Map<string, Set<string>>();
  for (const m of timed) {
    if (wordCount(m.body) < TEMPLATE_MIN_WORDS) continue;
    const k = templateKey(m.body);
    const set = convsByKey.get(k) ?? new Set<string>();
    set.add(m.conversationId);
    convsByKey.set(k, set);
  }
  const outbound: VoiceMessage[] = [];
  for (const m of timed) {
    if (wordCount(m.body) >= TEMPLATE_MIN_WORDS && (convsByKey.get(templateKey(m.body))?.size ?? 0) >= TEMPLATE_MIN_CONVERSATIONS) {
      excluded.repeated_template += 1;
      continue;
    }
    outbound.push(m);
  }
  return { outbound, inbound, excluded };
}

/** Raw message rows (as read with the fields below) to the filter's input. */
export const VOICE_MESSAGE_SELECT = {
  body: true, conversationId: true, createdAt: true, direction: true, origin: true,
  senderName: true, metadata: true, broadcastId: true, messageType: true,
} as const;

export function toRawVoiceMessage(row: any): RawVoiceMessage {
  const meta = row?.metadata && typeof row.metadata === "object" ? row.metadata : {};
  return {
    direction: row.direction,
    body: row.body ?? "",
    conversationId: row.conversationId,
    at: new Date(row.createdAt),
    origin: row.origin ?? null,
    senderName: row.senderName ?? null,
    source: typeof meta.source === "string" ? meta.source : null,
    broadcastId: row.broadcastId ?? null,
    messageType: row.messageType ?? null,
  };
}
