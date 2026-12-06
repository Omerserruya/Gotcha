/**
 * The conversation card (the doc's "מצב השיחה"), kept in v2's conversation_states row (no migration): intent, stage,
 * facts (collected details), offeredItems (shown products), pending (actions), summary; the rest under reserved
 * "_v3.*" fact keys. Code-only fields (identity, hand-over) are written only by code.
 */
import type { ConversationStateRecord } from "../contract";

export const FOCUS = "_v3.focus";
export const OPEN_Q = "_v3.openQuestion";
export const IDENTITY = "_v3.identity";
export const HANDOFF = "_v3.handoff";

export interface CardUpdate { intent?: string | null; stage?: string | null; collected?: Record<string, string>; open_question?: string | null }

const norm = (s: string) => String(s ?? "").toLowerCase().replace(/[֑-ׇ״"׳']/g, "").replace(/\s+/g, " ").trim();

/** A detail is kept only when the customer really said it: its value appears in what she wrote. */
export function saidByCustomer(value: string, inbound: string[]): boolean {
  const v = norm(value);
  if (v.length < 1) return false;
  const all = norm(inbound.join(" \n "));
  const digits = v.replace(/\D/g, "");
  if (digits.length >= 2 && all.replace(/\D/g, " ").split(/\s+/).some((d) => d === digits || (digits.length >= 4 && d.includes(digits)))) return true;
  return v.split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 2).every((w) => all.includes(w));
}

export function renderCard(s: ConversationStateRecord, pendingApprovals: Array<{ tool: string; summary?: string | null }> = []): string {
  const f = (s.facts ?? {}) as Record<string, unknown>;
  const collected = Object.entries(f).filter(([k]) => !k.startsWith("_"));
  const lines: string[] = [];
  if (s.intent) lines.push(`- intent: ${s.intent}`);
  if (s.stage) lines.push(`- stage: ${s.stage}`);
  if (collected.length) lines.push(`- details the customer already gave (do not ask again): ${collected.map(([k, v]) => `${k}=${String(v)}`).join("; ")}`);
  const shown = (s.offeredItems ?? []).map((o: any) => o?.title).filter(Boolean);
  if (shown.length) lines.push(`- products already shown (do not show again unless asked): ${shown.slice(-8).join(", ")}`);
  if (f[FOCUS]) lines.push(`- product in focus: ${String(f[FOCUS])}`);
  if (f[OPEN_Q]) lines.push(`- the question we asked and are waiting on: ${String(f[OPEN_Q])}`);
  const pend = [...(s.pending ?? []).map((p: any) => p?.text).filter(Boolean), ...pendingApprovals.map((a) => `${a.tool} waiting for approval${a.summary ? `: ${a.summary}` : ""}`)];
  if (pend.length) lines.push(`- actions already sent or waiting (never send again; answer "any update?" from these): ${pend.join("; ")}`);
  if (f[IDENTITY]) lines.push(`- verified identity: ${String(f[IDENTITY])}`);
  // The earlier hand-over is not shown (2026-11-23, prod replay: "השיחה כבר הועברה" made the model hand over again on
  // a plain question): the worker decides who answers; when the AI is asked, it answers.
  if (s.summary) lines.push(`- summary so far: ${s.summary}`);
  return lines.join("\n");
}

/** The card after this turn. The model proposes; code keeps only what it may (details she said, its own fields). */
export function nextCard(prev: ConversationStateRecord, u: CardUpdate | null | undefined, x: {
  inbound: string[]; shown: Array<{ ref: string; title: string }>; actions: string[]; handoff: string | null; at: string; focus?: string | null;
}): ConversationStateRecord {
  const facts: Record<string, unknown> = { ...(prev.facts ?? {}) };
  for (const [k, v] of Object.entries(u?.collected ?? {})) {
    const key = String(k).trim().slice(0, 40);
    if (!key || key.startsWith("_")) continue;
    if (saidByCustomer(String(v ?? ""), x.inbound)) facts[key] = String(v).slice(0, 120);
  }
  if (u && "open_question" in u) { if (u.open_question) facts[OPEN_Q] = String(u.open_question).slice(0, 200); else delete facts[OPEN_Q]; }
  if (x.focus) facts[FOCUS] = x.focus;
  if (x.handoff) facts[HANDOFF] = `handed over ${x.at}: ${x.handoff}`.slice(0, 200);
  const seen = new Set((prev.offeredItems ?? []).map((o: any) => String(o?.ref ?? o?.productId ?? "")));
  const offered = [...(prev.offeredItems ?? []), ...x.shown.filter((s) => !seen.has(s.ref)).map((s) => ({ ref: s.ref, title: s.title, at: x.at } as any))].slice(-30);
  const pending = [...(prev.pending ?? []), ...x.actions.map((t) => ({ kind: "pending", text: t, at: x.at } as any))].slice(-10);
  // A new intent resets the stage; the details stay (the doc: "כשהלקוח עובר נושא, השלב מתאפס").
  const intent = u?.intent ? String(u.intent).slice(0, 120) : prev.intent;
  const stage = u?.stage ? String(u.stage).slice(0, 60) : intent !== prev.intent ? null : prev.stage;
  return { ...prev, intent, stage, facts: facts as ConversationStateRecord["facts"], offeredItems: offered, pending, turnCount: (prev.turnCount ?? 0) + 1 };
}
