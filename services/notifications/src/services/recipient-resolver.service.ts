/**
 * Recipient resolver for the notification engine.
 *
 * Given a NotificationPreference's `recipients` spec and a SystemEvent,
 * resolves a deduped list of `User` rows that should be notified.
 *
 * Codebase mapping:
 *   - The `Role` enum is { SYSTEM_ADMIN, ADMIN, AGENT } - there is no OWNER.
 *     We treat ADMIN as the closest analogue (tenant-level admin = owner).
 *     SYSTEM_ADMIN is the platform operator and is intentionally excluded
 *     from tenant-scoped notifications.
 *   - Department managers: there is no `Department.managerId` column. We
 *     resolve via DepartmentMember.departmentRole = "MANAGER" instead.
 *   - The `users` spec is filtered by tenant_id for safety so cross-tenant
 *     leakage is impossible even if a stale userId sneaks in.
 *
 * All queries are tenantId-scoped.
 */

import { prisma, hasPermission, visibilityClause, canViewConversation, type Viewer } from "@chatcenter/shared";

export type RecipientType = "tenant_owner" | "department_manager" | "users" | "conversation_readers" | "conversation_handler";

/** The permission that lets someone read a customer conversation (permission-catalog). */
export const CONVERSATION_READ = "conversation:messages:read";

export interface RecipientSpec {
  type: RecipientType;
  userIds?: string[];
  /** conversation_readers / conversation_handler: the conversation each person must be able to open. */
  conversationId?: string;
}

/**
 * May this member read this conversation: the permission to read conversations at all, and the ONE visibility rule
 * for a conversation by id (shared canViewConversation). The viewer is built as the auth principal builds it (role,
 * and the earliest department membership). A check that fails is a no.
 */
async function mayRead(u: { id: string; role: string; departmentMembers?: Array<{ departmentId: string }> }, tenantId: string, conversationId: string): Promise<boolean> {
  const viewer: Viewer = { userId: u.id, role: u.role, departmentId: u.departmentMembers?.[0]?.departmentId ?? undefined };
  return (async () => {
    if (!(await hasPermission({ userId: u.id, tenantId, role: u.role }, CONVERSATION_READ))) return false;
    // Unrestricted (an admin while the handler flag is off): nothing to look up.
    if (!visibilityClause(viewer)) return true;
    return canViewConversation(tenantId, conversationId, viewer);
  })().catch((err: any) => {
    console.warn(`[notifications] access check failed for user=${u.id}; left out:`, err?.message);
    return false;
  });
}

const MEMBER_SELECT = {
  id: true, tenantId: true, email: true, name: true, notificationSoundEnabled: true, role: true,
  departmentMembers: { select: { departmentId: true }, orderBy: { createdAt: "asc" }, take: 1 },
} as const;

export interface ResolvedUser {
  id: string;
  tenantId: string;
  email: string;
  name: string;
  notificationSoundEnabled: boolean;
}

export async function resolveRecipients(opts: {
  tenantId: string;
  departmentId?: string;
  spec: RecipientSpec;
}): Promise<ResolvedUser[]> {
  const { tenantId, departmentId, spec } = opts;
  const out = new Map<string, ResolvedUser>();

  if (spec.type === "conversation_handler") {
    // A conversation alert on a handled account (2026-11-29, Omer): the handler, plus the assignee when someone else
    // is assigned, never the admins as well. No active handler: the admins (tenant_owner) as before.
    const handled = spec.conversationId ? await handlerRecipients(tenantId, spec.conversationId) : null;
    if (handled) return handled;
    return resolveRecipients({ tenantId, departmentId, spec: { type: "tenant_owner" } });
  }

  if (spec.type === "tenant_owner") {
    // Tenant "owner" maps to ADMIN role in this codebase.
    const admins = await (prisma as any).user.findMany({
      where: { tenantId, role: "ADMIN", isActive: true },
      select: { id: true, tenantId: true, email: true, name: true, notificationSoundEnabled: true },
    });
    for (const u of admins) out.set(u.id, u);
  } else if (spec.type === "department_manager") {
    // Resolve department managers via DepartmentMember.departmentRole.
    if (!departmentId) {
      // Fallback: when the event has no department context, all department
      // managers across the tenant. The dispatcher should normally filter to
      // event.departmentId; this branch is a safety net.
      const managers = await (prisma as any).departmentMember.findMany({
        where: { tenantId, departmentRole: "MANAGER" },
        include: {
          user: {
            select: { id: true, tenantId: true, email: true, name: true, notificationSoundEnabled: true, isActive: true },
          },
        },
      });
      for (const m of managers) {
        if (m.user?.isActive) out.set(m.user.id, m.user);
      }
    } else {
      const managers = await (prisma as any).departmentMember.findMany({
        where: { tenantId, departmentId, departmentRole: "MANAGER" },
        include: {
          user: {
            select: { id: true, tenantId: true, email: true, name: true, notificationSoundEnabled: true, isActive: true },
          },
        },
      });
      for (const m of managers) {
        if (m.user?.isActive) out.set(m.user.id, m.user);
      }
    }
  } else if (spec.type === "conversation_readers") {
    // Everyone in the workspace who may read THIS conversation (2026-11-03,
    // an unclaimed chat's messages "alert everyone"). Members only: a support
    // principal (kind "support") is not a teammate, and inactive users are
    // gone. Two checks per person, both the platform's own:
    //   - the permission to read conversations at all;
    //   - the ONE visibility rule for a conversation by id (shared
    //     canViewConversation, what the inbox and every by-id route apply):
    //     a member scoped to another department holds the permission and
    //     still cannot open this chat.
    // The viewer is built as the auth principal builds it (role, and the
    // earliest department membership), so the answer is the one the inbox
    // would give this person. A check that fails leaves the person out: the
    // push carries the customer's words. No conversation id: nobody.
    const conversationId = spec.conversationId;
    if (!conversationId) return [];
    // A handled account: its handler (plus a different assignee) only, admins included (2026-11-29). Not the
    // visibility rule's admin exception: that is for opening a conversation, not for being alerted to it.
    const handled = await handlerRecipients(tenantId, conversationId);
    if (handled) return handled;
    const members = await (prisma as any).user.findMany({
      where: { tenantId, isActive: true, kind: "member" },
      select: MEMBER_SELECT,
    });
    for (const u of members) {
      if (await mayRead(u, tenantId, conversationId)) {
        const { role: _role, departmentMembers: _d, ...user } = u;
        out.set(u.id, user);
      }
    }
  } else if (spec.type === "users") {
    if (!Array.isArray(spec.userIds) || spec.userIds.length === 0) return [];
    // Tenant-scoped lookup: even if an attacker wrote a foreign userId into
    // the preference row, the tenant filter excludes it from delivery.
    const users = await (prisma as any).user.findMany({
      where: { tenantId, id: { in: spec.userIds }, isActive: true },
      select: { id: true, tenantId: true, email: true, name: true, notificationSoundEnabled: true },
    });
    for (const u of users) out.set(u.id, u);
  }

  return [...out.values()];
}

/**
 * HANDLER FIRST (2026-11-29, Omer): who is alerted about a conversation on a channel account with a handler. The
 * handler, an active member, plus the conversation's assignee when that is someone else (an active member too), and
 * nobody else, admins and owners included. Null when the account has no handler, or its handler is not an active
 * member here (ignored: the caller's route applies as before). Its own rule, not the visibility rule (whose admins
 * see every conversation). Never throws (a failed lookup is null).
 */
export async function handlerRecipients(tenantId: string, conversationId: string): Promise<ResolvedUser[] | null> {
  try {
    const conv = await (prisma as any).conversation.findFirst({
      where: { id: conversationId, tenantId },
      select: { assignedAgentId: true, channelAccount: { select: { handlerUserId: true } } },
    });
    const handlerUserId = conv?.channelAccount?.handlerUserId;
    if (!handlerUserId) return null;
    const ids = [handlerUserId, ...(conv.assignedAgentId && conv.assignedAgentId !== handlerUserId ? [conv.assignedAgentId] : [])];
    const users: any[] = await (prisma as any).user.findMany({
      where: { tenantId, id: { in: ids }, isActive: true, kind: "member" },
      select: { id: true, tenantId: true, email: true, name: true, notificationSoundEnabled: true },
    });
    const handler = users.find((u) => u.id === handlerUserId);
    if (!handler) return null;
    return [handler, ...users.filter((u) => u.id !== handlerUserId)];
  } catch (err: any) {
    console.warn(`[notifications] handler unreadable conv=${conversationId}:`, err?.message);
    return null;
  }
}
