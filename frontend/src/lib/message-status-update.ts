/**
 * A live "message:status" frame applied to the open thread (ChatPanel).
 *
 * As before: the message takes the new status, and a failure carries its reason (errorMessage and
 * metadata.sendError) so it can be diagnosed live, not only after a reload.
 *
 * ★ A REPLY THE AI WAS NOT ALLOWED TO SEND LEAVES THE THREAD (2026-11-24). The v3 outbox marks it FAILED
 *   with sendError.type AI_NOT_OWNER when a person took the conversation over before the send. It never
 *   went out: shown as a failure it would invite a resend into a conversation a person now has. The
 *   thread endpoint leaves the row out on the next read (packages/shared ai-ownership, AI_NOT_OWNER);
 *   this drops it from the open thread at once.
 */
export const AI_NOT_OWNER = "AI_NOT_OWNER";

export interface StatusFrame {
  conversationId?: string;
  messageId?: string;
  status?: string;
  error?: string | null;
  sendError?: { type?: string } & Record<string, unknown>;
}

export function applyMessageStatus<M extends { id: string; status?: string; errorMessage?: string | null; metadata?: any }>(
  prev: M[],
  data: StatusFrame,
): M[] {
  if (data.sendError?.type === AI_NOT_OWNER) return prev.filter((m) => m.id !== data.messageId);
  return prev.map((m) =>
    m.id === data.messageId
      ? {
          ...m,
          status: data.status,
          ...(data.error ? { errorMessage: data.error } : {}),
          ...(data.sendError ? { metadata: { ...(m.metadata ?? {}), sendError: data.sendError } } : {}),
        }
      : m,
  );
}
