import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { BACKEND_ROLE_ACCEPTS, passesRoleGate } from './backend-role';

/** The monorepo's backend, next to frontend-v2 (tests run from frontend-v2). */
const RBAC = join(process.cwd(), '..', 'packages/shared/src/middleware/rbac.ts');

describe('★★ the role gates are the backend’s own - pinned to rbac.ts', () => {
  it('★★ each gate accepts exactly what acceptableBuiltins adds for it', () => {
    const source = readFileSync(RBAC, 'utf8');
    const body = /function acceptableBuiltins[\s\S]*?\n}\n/.exec(source)?.[0];
    expect(body, 'acceptableBuiltins not found in rbac.ts').toBeTruthy();
    for (const gate of Object.keys(BACKEND_ROLE_ACCEPTS) as (keyof typeof BACKEND_ROLE_ACCEPTS)[]) {
      const branch = new RegExp(`r === "${gate}"\\) \\{([^}]*)\\}`).exec(body!)?.[1] ?? '';
      const added = [...branch.matchAll(/accept\.add\("([a-z_]+)"\)/g)].map((m) => m[1]).sort();
      expect(added, gate).toEqual([...BACKEND_ROLE_ACCEPTS[gate]].sort());
    }
  });

  it('★★ an agent does not pass ADMIN; an owner and an admin do', () => {
    expect(passesRoleGate('ADMIN', 'agent')).toBe(false);
    expect(passesRoleGate('ADMIN', 'department_manager')).toBe(false);
    expect(passesRoleGate('ADMIN', 'owner')).toBe(true);
    expect(passesRoleGate('ADMIN', 'Admin')).toBe(true);
    expect(passesRoleGate('MANAGER', 'department_manager')).toBe(true);
  });

  it('★ the platform admin passes everything', () => {
    expect(passesRoleGate('ADMIN', 'SYSTEM_ADMIN')).toBe(true);
  });

  it('★★ not knowing is not "no": no role, or a custom one, is null - ask the route', () => {
    expect(passesRoleGate('ADMIN', null)).toBeNull();
    expect(passesRoleGate('ADMIN', undefined)).toBeNull();
    expect(passesRoleGate('ADMIN', '')).toBeNull();
    expect(passesRoleGate('ADMIN', 'night_shift_lead')).toBeNull();
  });
});
