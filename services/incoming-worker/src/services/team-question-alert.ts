/**
 * The team question (2026-12-15, contract with Instagram-Team, "missing_fact keep conversation"): the engine kept the
 * conversation and has one question for the team (result.teamAsk). Modelled on the no-person alert: a system line in
 * the thread, lastMessageAt, message:new and conversation:updated { teamQuestion: true }, the team notification and
 * the audit row ai.team_question. Never assigns and never hands over: handledBy stays ai_agent.
 * The same question in the same conversation within DEDUPE_WINDOW_MS adds no new line.
 */
import { prisma, publishEvent, TEAM_QUESTION_EVENT } from "@chatcenter/shared";
import { emitEscalated } from "./notifications-emit";

export const DEDUPE_WINDOW_MS = 30 * 60_000;
export const TEAM_QUESTION_REASON = "team_question";
const MAX_QUESTION = 500;

export interface TeamQuestionDeps {
  db: any;
  emit: typeof emitEscalated;
  publish: typeof publishEvent;
  now: () => number;
}
const live: TeamQuestionDeps = { db: prisma, emit: emitEscalated, publish: publishEvent, now: () => Date.now() };

/** The question text from the engine's teamAsk (a string, or an object carrying one). */
export function teamQuestionText(teamAsk: unknown): string {
  const v = typeof teamAsk === "string" ? teamAsk : (teamAsk as any)?.question ?? (teamAsk as any)?.text ?? "";
  return String(v ?? "").replace(/\s+/g, " ").trim().slice(0, MAX_QUESTION);
}
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Writes the line and alerts the team; false when empty, a duplicate in the window, or the conversation is gone. */
export async function alertTeamQuestion(
  a: { tenantId: string; conversationId: string; question: string; aiAgentId?: string | null; engine: string },
  deps: Partial<TeamQuestionDeps> = {},
): Promise<boolean> {
  const d = { ...live, ...deps };
  const question = teamQuestionText(a.question);
  if (!question) return false;
  const conv = await d.db.conversation.findFirst({ where: { id: a.conversationId, tenantId: a.tenantId }, select: { channel: true } });
  if (!conv) return false;
  const since = new Date(d.now() - DEDUPE_WINDOW_MS);
  const recent = await d.db.message.findMany({
    where: { tenantId: a.tenantId, conversationId: a.conversationId, messageType: "system", createdAt: { gte: since }, metadata: { path: ["systemEvent"], equals: TEAM_QUESTION_EVENT } },
    select: { metadata: true },
    take: 20,
  });
  if (recent.some((m: any) => same(String(m?.metadata?.teamQuestion ?? ""), question))) return false;
  const at = new Date(d.now());
  const row = await d.db.message.create({
    data: {
      tenantId: a.tenantId, conversationId: a.conversationId, channel: conv.channel, direction: "INBOUND", body: "", messageType: "system",
      senderName: "System", status: "DELIVERED", createdAt: at,
      metadata: { systemEvent: TEAM_QUESTION_EVENT, teamQuestion: question, engine: a.engine },
    },
  });
  await d.db.conversation.update({ where: { id: a.conversationId }, data: { lastMessageAt: at } }).catch(() => {});
  await d.publish({ event: "message:new", tenantId: a.tenantId, data: { message: row, conversationId: a.conversationId, channel: conv.channel } }).catch(() => {});
  await d.publish({ event: "conversation:updated", tenantId: a.tenantId, data: { id: a.conversationId, channel: conv.channel, lastMessageAt: at, teamQuestion: true } }).catch(() => {});
  d.emit({ tenantId: a.tenantId, conversationId: a.conversationId, agentId: a.aiAgentId ?? undefined, reason: TEAM_QUESTION_REASON, summary: question });
  await d.db.auditLog.create({
    data: { tenantId: a.tenantId, actorType: "ai", action: "ai.team_question", targetType: "conversation", targetId: a.conversationId, metadata: { question, engine: a.engine } },
  }).catch((err: any) => console.warn(`[team-question] audit failed conv=${a.conversationId}: ${err?.message ?? err}`));
  return true;
}
