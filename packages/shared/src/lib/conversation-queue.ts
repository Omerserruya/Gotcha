/**
 * WAITING FOR A PERSON - the one definition (pure, no imports).
 *
 * The figure the owner sees in three places must be one figure: Home's
 * "waiting on you" (analytics getQueueDepth), Home's ranked queue (analytics
 * getQueueItems), the inbox's "Waiting in queue" view (conversation list,
 * view=queue) and, through the analytics API, the assistant. Before
 * 2026-10-07 they said 21, 10 and 3 at the same moment.
 *
 * A conversation is waiting for a person when it is open, nobody is assigned,
 * it is not a setup rehearsal, and neither the AI nor a flow is answering it
 * (unless the AI handed it over).
 *
 * The AI/flow condition is an OR, nested in AND so a caller's own top-level
 * OR (the inbox's visibility clause) is never overwritten.
 */
export const WAITING_STATUSES = ["OPEN", "WAITING"] as const;

/** Who answers on their own: an AI employee or a flow. */
export const AUTOMATED_HANDLERS = ["ai_agent", "flow"] as const;

/**
 * The AI (or a flow) has it (2026-11-24, Omer: "a new conversation lands in the inbox first and only then moves to the
 * AI"): handledBy names it, OR an AI employee was assigned and its first turn has not finished yet (handledBy is written
 * after the turn, so a refused turn never looks AI-owned; the playbook clears the assignment when the turn never
 * happens). Never once handed over or claimed by a person. The inbox's GOTCHA view, and the complement of every
 * "a person's" view and count. Nested in AND by callers (its own OR inside).
 */
export function aiHoldsClause() {
  return {
    isHandedOver: false,
    assignedAgentId: null,
    OR: [{ handledBy: { in: [...AUTOMATED_HANDLERS] } }, { handledBy: null, assignedAiAgentId: { not: null } }],
  };
}

export function waitingForPersonClause() {
  return {
    isTest: false,
    NOT: { customerExternalId: { startsWith: "sandbox:" } },
    status: { in: [...WAITING_STATUSES] as ("OPEN" | "WAITING")[] },
    assignedAgentId: null,
    // Unowned AND no AI employee taking it (aiHoldsClause), a person's, or handed over.
    AND: [{ OR: [{ handledBy: null, assignedAiAgentId: null }, { handledBy: "human" }, { isHandedOver: true }] }],
  };
}

/**
 * THE QUEUE ON A HANDLED ACCOUNT (2026-11-29, Omer): a channel account with a handler (ChannelAccount.handlerUserId)
 * puts its waiting conversations in that member's queue only, for EVERYONE, admins and owners included (the "all"
 * views keep the visibility rule's admin exception). Push it into a queue where's AND, beside the definition above.
 */
export function handlerQueueClause(userId: string) {
  return { OR: [{ channelAccountId: null }, { channelAccount: { handlerUserId: null } }, { channelAccount: { handlerUserId: userId } }] };
}

export function waitingForPersonWhere(tenantId: string) {
  return { tenantId, ...waitingForPersonClause() };
}
