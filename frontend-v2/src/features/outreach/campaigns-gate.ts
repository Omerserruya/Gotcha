import type { BackendRoleGate } from '@/permissions/backend-role';

/**
 * Who may read campaigns: the gate `/api/broadcasts` puts on its whole router
 * (services/conversation/src/routes/broadcasts.ts, `requireRole(...)`).
 * campaigns-gate.test.ts reads it from there; change the route, the test fails.
 */
export const CAMPAIGNS_ROLE_GATE: BackendRoleGate = 'ADMIN';
