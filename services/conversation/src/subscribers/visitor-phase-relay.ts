/**
 * What the bot is doing now, to the web chat visitor (2026-12-15; shared lib/visitor-phase.ts). The AI service
 * publishes "ai:phase" on the bus; this sends the frame, and only the frame's own fields, to the visitor's single
 * conversation room ("visitor:<conversationId>", lib/socket.ts), never a tenant-wide room. The inbox gets the same
 * event through socket-bridge (its data.channel names the conversation room).
 */
import type { Server } from "socket.io";
import type { ServiceEvent } from "@chatcenter/shared";
// Deep import: the pure rules, because this service's tests mock the barrel.
import { AI_PHASE_EVENT, VISITOR_PHASE_EVENT, phaseFrame } from "@chatcenter/shared/src/lib/visitor-phase";

export function relayPhaseToVisitor(io: Pick<Server, "to">, event: ServiceEvent): boolean {
  if (event?.event !== AI_PHASE_EVENT) return false;
  const frame = phaseFrame(event.data);
  if (!frame) return false;
  io.to(`visitor:${frame.conversationId}`).emit(VISITOR_PHASE_EVENT, frame);
  return true;
}
