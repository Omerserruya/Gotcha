import type { BackendRoleGate } from '@/permissions/backend-role';

/**
 * Who may approve or reject a comment judge's proposal (P4): the route's
 * `requireRole("OWNER", "ADMIN")` - services/chatbot/src/routes/automations.ts,
 * POST /runs/:runId/steps/:nodeId/judge, dev/1211 9876728d9. That is the
 * ADMIN gate (owner and admin built-in roles).
 *
 * ⚠ Not read by a test: the route is not in this branch's tree yet.
 */
export const JUDGE_ROLE_GATE: BackendRoleGate = 'ADMIN';
