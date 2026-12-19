/**
 * Reply engine v4 replay: which past turns to replay, and the run's own token cap (2026-12-19, Omer: "check
 * backwards" instead of waiting for days of shadow). Pure; the driver is src/scripts/replay-v4.ts.
 *
 * A turn is what v3 answered: one ai.reply_engine_v3 audit row (its inboundIds, its turnId), and v3's answer is
 * the body of the AI messages it sent for that turnId (the audit's reply when none is found). A reply from an older
 * engine (an ai_bot message with no v3 row) is a turn too: the customer messages since the previous outbound one.
 */
import type { ShadowBudget } from "./budget";

export interface ReplayMessage {
  id: string;
  direction: "INBOUND" | "OUTBOUND" | string;
  body: string | null;
  createdAt: Date | string;
  metadata: any;
}
export interface ReplayV3Row {
  id: string;
  createdAt: Date | string;
  metadata: any;
}
export interface ReplayTurn {
  turnId: string;
  conversationId: string;
  inboundIds: string[];
  /** When the newest of the turn's customer messages came in: the replay's clock. */
  at: Date;
  v3: { reply: string | null; handoffWhy: string | null; outcome: string };
  source: "v3_audit" | "ai_message";
}

const t = (d: Date | string) => new Date(d).getTime();
/** A row the engine writes for itself (an escalation marker), not the customer's. */
const isSystem = (m: ReplayMessage) => !!m.metadata?.systemEvent || (m.direction === "INBOUND" && !String(m.body ?? "").trim() && !m.metadata?.mediaType && !m.metadata?.attachments && !(m as any).mediaUrl);
const isAiOut = (m: ReplayMessage) => m.direction === "OUTBOUND" && m.metadata?.source === "ai_bot";

export function extractTurns(conversationId: string, messagesIn: ReplayMessage[], v3RowsIn: ReplayV3Row[]): ReplayTurn[] {
  const messages = [...messagesIn].sort((a, b) => t(a.createdAt) - t(b.createdAt) || String(a.id).localeCompare(String(b.id)));
  const byId = new Map(messages.map((m) => [String(m.id), m]));
  const turns: ReplayTurn[] = [];
  const v3TurnIds = new Set<string>();

  for (const row of [...v3RowsIn].sort((a, b) => t(a.createdAt) - t(b.createdAt))) {
    const md = row.metadata ?? {};
    const ids: string[] = (Array.isArray(md.inboundIds) ? md.inboundIds : []).map(String).filter((id: string) => { const m = byId.get(id); return !!m && m.direction === "INBOUND" && !isSystem(m); });
    if (md.turnId) v3TurnIds.add(String(md.turnId));
    if (!ids.length) continue;
    const sent = md.turnId ? messages.filter((m) => isAiOut(m) && String(m.metadata?.turnId ?? "") === String(md.turnId)) : [];
    const reply = sent.length ? sent.map((m) => String(m.body ?? "")).filter(Boolean).join("\n") || null : (typeof md.reply === "string" ? md.reply : null);
    const at = new Date(Math.max(...ids.map((id) => t(byId.get(id)!.createdAt))));
    turns.push({
      turnId: `replay:${row.id}`, conversationId, inboundIds: ids, at,
      v3: { reply, handoffWhy: md.trace?.handoffWhy ?? null, outcome: String(md.trace?.outcome ?? "") },
      source: "v3_audit",
    });
  }

  // Older engines: the customer's messages since the last outbound one, closed by an AI reply with no v3 row.
  let group: ReplayMessage[] = [];
  for (const m of messages) {
    if (isSystem(m)) continue;
    if (m.direction === "INBOUND") { group.push(m); continue; }
    if (isAiOut(m) && group.length && !(m.metadata?.turnId && v3TurnIds.has(String(m.metadata.turnId)))) {
      turns.push({
        turnId: `replay:${m.id}`, conversationId, inboundIds: group.map((g) => String(g.id)), at: new Date(t(group[group.length - 1].createdAt)),
        v3: { reply: m.body ?? null, handoffWhy: null, outcome: String(m.metadata?.engine ?? "ai_bot") },
        source: "ai_message",
      });
    }
    group = []; // any outbound (ours or a person's) closes the group
  }
  return turns.sort((a, b) => a.at.getTime() - b.at.getTime() || a.turnId.localeCompare(b.turnId));
}

/** The replay run's own cap (not the per-tenant shadow cap): model tokens over the whole run, counted per tenant. */
export function replayBudget(maxTokens: number): ShadowBudget & { used: () => number; byTenant: () => Record<string, number>; full: () => boolean } {
  const by: Record<string, number> = {};
  let total = 0;
  return {
    allow: async () => ({ ok: total < maxTokens, used: total, cap: maxTokens }),
    spend: async (tenantId: string, tokens: number) => { const n = Math.max(0, Math.round(Number(tokens) || 0)); by[tenantId] = (by[tenantId] ?? 0) + n; total += n; },
    used: () => total,
    byTenant: () => ({ ...by }),
    full: () => total >= maxTokens,
  };
}

/** The clock of a replayed turn: its own time, moving forward in real time (so the turn's deadline still holds). */
export function replayClock(at: Date, realNow: () => number = Date.now): () => Date {
  const shift = realNow() - at.getTime();
  return () => new Date(realNow() - shift);
}
