import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { CAMPAIGNS_ROLE_GATE } from './campaigns-gate';

const ROUTE = join(process.cwd(), '..', 'services/conversation/src/routes/broadcasts.ts');

describe('★★ the campaigns gate is the route’s own', () => {
  it('★★ /api/broadcasts gates its whole router on this role', () => {
    const source = readFileSync(ROUTE, 'utf8');
    const gates = [...source.matchAll(/router\.use\(.*requireRole\("([A-Z_]+)"\)/g)].map(
      (m) => m[1],
    );
    expect(gates).toEqual([CAMPAIGNS_ROLE_GATE]);
  });
});
