import { describe, expect, it } from 'vitest';

import { currentUserSchema } from '@/api/contracts/identity';

import { otherWorkspaces } from './workspaces';

const membership = (tenantId: string, name: string | null) => ({
  userId: `u-${tenantId}`,
  role: 'ADMIN',
  tenant: { id: tenantId, name, slug: null, status: 'ACTIVE', isActive: true },
});

const me = (current: string | undefined, ...rows: ReturnType<typeof membership>[]) =>
  currentUserSchema.parse({ user: { id: 'u1', tenantId: current }, memberships: rows });

describe('★★ otherWorkspaces: every membership but the one the token acts in (dev 14.12)', () => {
  it('★★ two memberships: the other one, by name, from the route’s own shape', () => {
    expect(
      otherWorkspaces(me('t-own', membership('t-own', 'GOTCHA'), membership('t-test', 'Test org'))),
    ).toEqual([{ tenantId: 't-test', name: 'Test org' }]);
  });

  it('one membership, or none: nothing to switch to', () => {
    expect(otherWorkspaces(me('t-own', membership('t-own', 'GOTCHA')))).toEqual([]);
    expect(otherWorkspaces(me('t-own'))).toEqual([]);
  });

  it('a name missing or blank is null (the screen says "Your workspace"); sorted by name; each once', () => {
    expect(
      otherWorkspaces(
        me(
          't-own',
          membership('t-b', 'Beta'),
          membership('t-blank', '  '),
          membership('t-a', 'Alpha'),
          membership('t-a', 'Alpha'),
        ),
      ),
    ).toEqual([
      { tenantId: 't-blank', name: null },
      { tenantId: 't-a', name: 'Alpha' },
      { tenantId: 't-b', name: 'Beta' },
    ]);
  });

  it('no current tenant read: every membership is a choice', () => {
    expect(
      otherWorkspaces(me(undefined, membership('t-a', 'Alpha'))).map((w) => w.tenantId),
    ).toEqual(['t-a']);
  });
});

it('★★ never throws: a /me without memberships (an older route, a mock) is no choices', () => {
  expect(otherWorkspaces({ user: { id: 'u1', tenantId: 't' } } as never)).toEqual([]);
});
