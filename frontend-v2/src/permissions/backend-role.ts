import { isSystemAdminRole } from './permission-set';

/**
 * ★★ THE BACKEND'S ROLE GATES, AS THE SCREEN CAN ASK THEM.
 *
 * Some routes are gated by role, not by a permission - `/api/broadcasts` is
 * `requireRole("ADMIN")` for the whole router - so no permission in the
 * catalogue says whether a read will be refused. The rule lives in
 * packages/shared/src/middleware/rbac.ts (`acceptableBuiltins`), and this is
 * that rule, pinned to it by backend-role.test.ts: change one, the test fails.
 *
 * `roleKey` is `/permissions/me`'s effective built-in role.
 */
const ACCEPTS = {
  ADMIN: ['owner', 'admin'],
  MANAGER: ['owner', 'admin', 'department_manager'],
  AGENT: ['owner', 'admin', 'department_manager', 'agent'],
} as const satisfies Record<string, readonly string[]>;

export type BackendRoleGate = keyof typeof ACCEPTS;

const BUILT_IN: ReadonlySet<string> = new Set(ACCEPTS.AGENT);

/** The rule itself, for its test. */
export const BACKEND_ROLE_ACCEPTS: Readonly<Record<BackendRoleGate, readonly string[]>> = ACCEPTS;

/**
 * Would `requireRole(gate)` let this person through? `true` or `false` only
 * when we know: a built-in role we can name. `null` - no role read (the
 * permissions read failed), or a role that is not built in, which the
 * backend may still pass through the legacy enum - means ask, and take the
 * answer.
 */
export function passesRoleGate(
  gate: BackendRoleGate,
  roleKey: string | null | undefined,
): boolean | null {
  if (!roleKey) return null;
  if (isSystemAdminRole(roleKey)) return true;
  const key = roleKey.trim().toLowerCase();
  if (!BUILT_IN.has(key)) return null;
  return (ACCEPTS[gate] as readonly string[]).includes(key);
}
