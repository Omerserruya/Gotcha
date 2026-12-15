import type { CurrentUser } from '@/api/contracts/identity';

/** Another workspace this person may switch to. */
export interface WorkspaceChoice {
  readonly tenantId: string;
  /** The business's own name; `null` when the membership carries none. */
  readonly name: string | null;
}

/**
 * ★★ THE OTHER WORKSPACES, FROM `/api/auth/me` (dev 14.12).
 *
 * Omer has two memberships on dev. Sign-in opened the last-used one, a trial
 * waiting for a card, and nothing on any screen led to the other: the
 * switch route was registered and called nowhere. Every membership but the
 * one the token acts in now, once each, by name. An empty list draws nothing.
 */
export function otherWorkspaces(
  me: Pick<CurrentUser, 'user' | 'memberships'>,
): readonly WorkspaceChoice[] {
  const current = me.user.tenantId ?? null;
  const seen = new Set<string>();
  const choices: WorkspaceChoice[] = [];
  /*
   * ★★ Never throws. It runs inside the gate's read of /me, where an error is
   * "the workspace could not be read" - a switch list must not close the
   * product. A body without the list (an older route, a mock) is no choices.
   */
  const memberships = Array.isArray(me.memberships) ? me.memberships : [];
  for (const membership of memberships) {
    if (!membership || typeof membership.tenantId !== 'string') continue;
    if (membership.tenantId === current || seen.has(membership.tenantId)) continue;
    seen.add(membership.tenantId);
    choices.push({ tenantId: membership.tenantId, name: membership.name?.trim() || null });
  }
  return choices.sort((a, b) => (a.name ?? '').localeCompare(b.name ?? ''));
}
