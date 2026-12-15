/**
 * What the bot is doing now, for the web chat widget (2026-12-15, Omer's widget redesign; keys agreed with Frontend).
 *
 * A turn's phases are fixed keys, never text and never tool data: the widget owns the words. The AI service reports
 * them (reply-engine/v3/phase.ts) two ways:
 *  - live: an "ai:phase" bus event, which the conversation service relays to the visitor's own room only
 *    ("visitor:phase", subscribers/visitor-phase-relay.ts) and to the conversation room for the inbox;
 *  - polled: the latest frame in Redis for a short while, which the widget's polling endpoints return beside the
 *    messages when the socket is blocked. "done" clears it (null: no turn running).
 * Web chat channels only. Nothing is sent while the bot does not answer (no turn runs then).
 */
import Redis from "ioredis";

export const VISITOR_PHASES = [
  "thinking", "searching_products", "checking_order", "looking_at_picture", "watching_video",
  "reading_knowledge", "writing", "handing_over", "done",
] as const;
export type VisitorPhase = (typeof VISITOR_PHASES)[number];

/** The bus event the AI service publishes, and the socket event the visitor receives. */
export const AI_PHASE_EVENT = "ai:phase";
export const VISITOR_PHASE_EVENT = "visitor:phase";

/** The channels whose widget shows phases. */
export const PHASE_CHANNELS = new Set(["WEBCHAT", "SHOPIFY_LIVE_CHAT"]);

/** One phase of one turn, exactly what a visitor may see. */
export interface PhaseFrame { conversationId: string; turnId: string; phase: VisitorPhase; seq: number; at: string }

export function isVisitorPhase(v: unknown): v is VisitorPhase {
  return typeof v === "string" && (VISITOR_PHASES as readonly string[]).includes(v);
}

/** The frame from a bus event's data, with nothing else on it; null when it is not one. */
export function phaseFrame(data: unknown): PhaseFrame | null {
  const d = data as Record<string, unknown> | null;
  if (!d || typeof d !== "object") return null;
  if (typeof d.conversationId !== "string" || !d.conversationId || typeof d.turnId !== "string" || !isVisitorPhase(d.phase)) return null;
  const seq = Number(d.seq);
  if (!Number.isInteger(seq) || seq < 0) return null;
  const at = typeof d.at === "string" && !Number.isNaN(Date.parse(d.at)) ? d.at : new Date().toISOString();
  return { conversationId: d.conversationId, turnId: d.turnId, phase: d.phase, seq, at };
}

/**
 * The phase a tool call means, by the tool's name ("<provider>.<tool>" or an engine tool); null when it means none.
 * Generic: what the tool reads, never which store or business.
 */
export function toolPhase(toolName: string): VisitorPhase | null {
  const t = String(toolName ?? "").toLowerCase();
  if (/(^|[._])(search_knowledge|knowledge_search|search_kb|faq)/.test(t)) return "reading_knowledge";
  if (/order|shipment|tracking|fulfil?lment|refund|return|delivery|courier|invoice|parcel/.test(t)) return "checking_order";
  if (/product|variant|variation|catalog|collection|inventory|stock|price/.test(t)) return "searching_products";
  return null;
}

// ─── The latest frame, for polling ──────────────────────────────────────────

/** How long a frame is served to polling with no newer one (a turn that died without "done" stops showing). */
export const PHASE_TTL_S = 45;
/** A Redis read or write that takes longer is skipped: a phase is never worth a slow poll or a slow turn. */
const REDIS_MS = 300;
const key = (conversationId: string) => `visitor-phase:${conversationId}`;

let client: Redis | null = null;
function redis(): Redis {
  if (!client) client = new Redis(process.env.REDIS_URL || "redis://localhost:6379", { maxRetriesPerRequest: 1, enableOfflineQueue: false, lazyConnect: false });
  return client;
}

function bounded<T>(p: Promise<T>, fallback: T): Promise<T> {
  return Promise.race([p.catch(() => fallback), new Promise<T>((r) => setTimeout(() => r(fallback), REDIS_MS))]);
}

/** Keep the frame for polling; "done" removes it. Never throws. */
export async function storeLatestPhase(frame: PhaseFrame, r?: Pick<Redis, "set" | "del">): Promise<void> {
  try {
    const c = r ?? redis();
    await bounded(
      Promise.resolve(frame.phase === "done" ? c.del(key(frame.conversationId)) : c.set(key(frame.conversationId), JSON.stringify(frame), "EX", PHASE_TTL_S)).then(() => undefined),
      undefined,
    );
  } catch {
    // A phase is never worth an error (a client that throws before its promise, or none at all).
  }
}

/** The latest frame of a running turn, or null. Never throws. */
export async function latestPhase(conversationId: string, r?: Pick<Redis, "get">): Promise<Omit<PhaseFrame, "conversationId"> | null> {
  try {
    const c = r ?? redis();
    const raw = await bounded(Promise.resolve(c.get(key(conversationId))), null as string | null);
    if (!raw) return null;
    const f = phaseFrame(JSON.parse(raw));
    if (!f || f.conversationId !== conversationId || f.phase === "done") return null;
    return { turnId: f.turnId, phase: f.phase, seq: f.seq, at: f.at };
  } catch {
    return null;
  }
}
