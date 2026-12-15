/**
 * The late-match follow-up (2026-12-15, Supervisor-approved contract; Backend's worker side on feat/late-match-1215).
 * A picture's match finished after the reply went out (the reply had the late note: no product named). 20 s on, the
 * worker calls POST /api/ai-bot/v3/late-match once; this sends the product once, if it is still useful:
 * - the switch is on for the tenant (ENGINE_V3_LATE_MATCH);
 * - the AI answered the picture's turn, and nothing came after: no newer customer message (the next turn reads the
 *   cached match itself), no person's reply, no close;
 * - once per picture (a Redis NX key, 24 h);
 * - then a normal v3 turn on the same customer messages, with the match now cached and a note for ONE short line.
 *   No match yet, a "none", a product already named, a hand-over or no reply: send:false. Never a hand-over.
 */
import { prisma } from "@chatcenter/shared";
import { getRedis } from "@chatcenter/shared/src/lib/redis";
import { runV3Turn, LateMatchNothing, type V3TurnResult } from "./engine";
import { lateMatchOn } from "./late-match-flag";

export interface LateMatchInput { tenantId: string; conversationId: string; aiAgentId?: string; turnId: string; pictureMessageId: string }
export type LateMatchOutcome = { send: false; why: string } | ({ send: true } & Omit<V3TurnResult, "result">);

export interface LateMatchDeps {
  db?: any;
  once?: (key: string) => Promise<boolean>;
  turn?: typeof runV3Turn;
}

const LATE_KEY_TTL_S = 24 * 3600;
const once = async (key: string) => (await getRedis().set(key, "1", "EX", LATE_KEY_TTL_S, "NX")) === "OK";

export async function runLateMatch(input: LateMatchInput, deps: LateMatchDeps = {}): Promise<LateMatchOutcome> {
  const db = deps.db ?? prisma;
  if (!lateMatchOn(input.tenantId)) return { send: false, why: "off" };
  const pic = await db.message.findFirst({ where: { id: input.pictureMessageId, tenantId: input.tenantId, conversationId: input.conversationId }, select: { id: true, createdAt: true } });
  if (!pic) return { send: false, why: "no_picture" };
  const since: any[] = await db.message.findMany({
    where: { tenantId: input.tenantId, conversationId: input.conversationId, createdAt: { gt: pic.createdAt } },
    orderBy: { createdAt: "asc" }, select: { direction: true, body: true, messageType: true, metadata: true },
  });
  const fromAi = (m: any) => m.direction === "OUTBOUND" && (m.metadata as any)?.source === "ai_bot";
  const lastAi = since.map(fromAi).lastIndexOf(true);
  if (lastAi < 0) return { send: false, why: "no_reply_yet" };
  if (since.slice(lastAi + 1).some((m) => m.direction === "INBOUND" && m.messageType !== "system")) return { send: false, why: "newer_message" };
  if (since.some((m) => m.direction === "OUTBOUND" && !fromAi(m))) return { send: false, why: "person_or_close" };
  // The turn's ids from any of its AI rows (2026-12-15, P0 0b9623da: the turn's last row was its product card, which
  // carries no inboundIds, and the follow-up stopped at no_turn_messages).
  const lastTurnId = String((since[lastAi].metadata as any)?.turnId ?? "");
  const turnRows = since.filter((m) => fromAi(m) && (lastTurnId ? String((m.metadata as any)?.turnId ?? "") === lastTurnId : m === since[lastAi]));
  const inboundIds = [...new Set(turnRows.flatMap((m) => ((m.metadata as any)?.inboundIds ?? []).map(String)).filter(Boolean))];
  if (!inboundIds.length) return { send: false, why: "no_turn_messages" };
  if (!(await (deps.once ?? once)(`v3:late:${input.tenantId}:${input.pictureMessageId}`))) return { send: false, why: "already_sent" };
  const sentBodies = since.filter(fromAi).map((m) => String(m.body ?? ""));
  try {
    const r = await (deps.turn ?? runV3Turn)({
      tenantId: input.tenantId, conversationId: input.conversationId, aiAgentId: input.aiAgentId, inboundIds,
      turnId: `late-${input.pictureMessageId}`, lateFollowUp: { pictureMessageId: input.pictureMessageId, sentBodies },
    });
    if (r.handoff) return { send: false, why: "would_hand_over" };
    if (!r.reply?.trim()) return { send: false, why: "no_reply" };
    const { result: _legacy, ...out } = r;
    return { send: true, ...out };
  } catch (err: any) {
    if (err instanceof LateMatchNothing) return { send: false, why: err.why };
    throw err;
  }
}
