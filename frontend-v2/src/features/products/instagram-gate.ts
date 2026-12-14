import type { BackendRoleGate } from '@/permissions/backend-role';

/**
 * Who may confirm or reject a match (F2.1): the route's
 * `requireRole("OWNER", "ADMIN")` - services/ai/src/routes/instagram-content.ts,
 * dev/1211 11aac2b43. "ADMIN" admits the owner and admin built-in roles;
 * "OWNER" adds only the legacy enum, which those already cover. So: the
 * ADMIN gate.
 *
 * ⚠ The route is not in this branch's tree, so no test reads it the way
 *   campaigns-gate.test reads broadcasts.ts. When it lands here, add that test.
 */
export const IG_MATCH_ROLE_GATE: BackendRoleGate = 'ADMIN';
