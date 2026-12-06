/**
 * The handler of a channel account (2026-11-29): one workspace member, or the whole team.
 *
 * Stored as ChannelAccount.handlerUserId (null = the team). What it does lives elsewhere: the conversation visibility
 * rule (packages/shared/src/lib/conversation-visibility-rule.ts), the AI's hand-over assignment
 * (packages/shared/src/lib/handover-assignment.ts) and the hand-over alert's default route (notifications).
 * Here only the API's two shapes: the view a client reads, and the body a client writes.
 */
export type HandlerView = { kind: "team" } | { kind: "user"; userId: string; name: string | null };
export type HandlerInput = { kind: "team" } | { kind: "user"; userId: string };

/** The body's `handler`, or null when it cannot be read. */
export function parseHandlerInput(body: unknown): HandlerInput | null {
  const h = (body as any)?.handler;
  if (!h || typeof h !== "object" || Array.isArray(h)) return null;
  if (h.kind === "team") return { kind: "team" };
  if (h.kind === "user" && typeof h.userId === "string" && h.userId.trim()) return { kind: "user", userId: h.userId.trim() };
  return null;
}

/** The view of one stored handler id; the member's display name from `names` (null when the member is gone). */
export function handlerView(handlerUserId: string | null | undefined, names: Map<string, string>): HandlerView {
  if (!handlerUserId) return { kind: "team" };
  return { kind: "user", userId: handlerUserId, name: names.get(handlerUserId) ?? null };
}
