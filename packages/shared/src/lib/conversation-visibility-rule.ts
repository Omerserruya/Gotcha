/**
 * WHO MAY SEE A CONVERSATION - the rule itself, pure (no imports).
 *
 * The one definition every service applies: the inbox list, the Socket.IO room
 * join, every by-id route in the conversation service, and the AI service's
 * conversation routes. Kept import-free so a service can deep-import it
 * (`@chatcenter/shared/src/lib/conversation-visibility-rule`) without pulling
 * the barrel - which is what lets the conversation service keep its own
 * prisma-bound wrapper while sharing the rule. See conversation-visibility.ts.
 *
 * KNOWN HOLE, deliberately preserved: the filter only applies when the user
 * HAS a department. A non-ADMIN with `departmentId` unset falls through to
 * "see everything in the tenant". Reported as its own item; when it is fixed,
 * this is the one place to fix it.
 */
export interface Viewer {
  userId: string;
  role?: string;
  departmentId?: string;
  /** A SYSTEM_ADMIN working inside the tenant (support mode, req.user.support): sees everything, as today. */
  support?: boolean;
}

/**
 * CHANNEL HANDLER (2026-11-29): a channel account (a WhatsApp number, say) can name one workspace member as its
 * handler (ChannelAccount.handlerUserId). Its conversations are then visible only to that member, computed live in
 * the query (a filter on the conversation's account), so a change applies at once, to open conversations too:
 *   - the handler sees every conversation on the account, whatever the department;
 *   - a conversation assigned to someone stays visible to its assignee;
 *   - an account with no handler (and a conversation with no account) follows the rule as before.
 * ADMIN sees everything by default; CHANNEL_HANDLER_HIDES_FROM_ADMINS=1 applies the restriction to admins too,
 * except the workspace's owner (the Owner role, or a legacy ADMIN with no role assignment, as
 * getEffectiveBuiltinRole reads it), who keeps seeing all. SYSTEM_ADMIN and support mode always see all.
 */
export const CHANNEL_HANDLER_HIDES_FROM_ADMINS_ENV = "CHANNEL_HANDLER_HIDES_FROM_ADMINS";
export function handlerHidesFromAdmins(): boolean {
  return typeof process !== "undefined" && process.env?.[CHANNEL_HANDLER_HIDES_FROM_ADMINS_ENV] === "1";
}

/** The account has no handler, or the conversation has no account. Two items, so every clause item stays flat. */
const NO_HANDLER: Record<string, unknown>[] = [{ channelAccountId: null }, { channelAccount: { handlerUserId: null } }];

/**
 * The visibility clause for a viewer, or `null` when the viewer is unrestricted
 * (SYSTEM_ADMIN, support mode, or an ADMIN while the flag is off).
 *
 * `null` means "add nothing to the where clause". It does NOT mean "match
 * nothing"; a caller that treats it as a filter value would invert the rule.
 * Every item is one conversation where (used as `OR: clause`).
 */
export function visibilityClause(viewer: Viewer): Record<string, unknown>[] | null {
  const { role, userId, departmentId } = viewer;
  if (!role || role === "SYSTEM_ADMIN" || viewer.support) return null;
  const isAdmin = role === "ADMIN";
  if (isAdmin && !handlerHidesFromAdmins()) return null;
  const own: Record<string, unknown>[] = [
    { assignedAgentId: userId },
    { channelAccount: { handlerUserId: userId } },
  ];
  if (isAdmin) {
    // The owner keeps seeing all: matched in the query (live), as getEffectiveBuiltinRole resolves it.
    const owner = { tenant: { users: { some: { id: userId, OR: [{ roleAssignments: { some: { role: { builtinKey: "owner" } } } }, { roleAssignments: { none: {} } }] } } } };
    return [...own, owner, ...NO_HANDLER];
  }
  // Hole 1 (above): a non-admin with no department sees the tenant, except accounts another member handles.
  if (!departmentId) return [...own, ...NO_HANDLER];
  const base: Record<string, unknown>[] = [
    { departmentId, assignedAgentId: null },
    { departmentId: null, assignedAgentId: null },
  ];
  return [...base.flatMap((b) => NO_HANDLER.map((n) => ({ ...b, ...n }))), ...own];
}
