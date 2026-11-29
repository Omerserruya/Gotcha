import { describe, expect, it, vi } from 'vitest';

/**
 * Who a hand-over may land on (Backend 39ebfd7f refuses anyone else): the
 * builder's hand-over pickers list active members and active departments
 * only, while the older pickers keep their full lists.
 * ⚠ The platform is mocked: every read fails except the people.
 */
vi.mock('server-only', () => ({}));
vi.mock('@/api/client/server-api', () => ({
  serverApi: () => ({
    get: ({ endpoint }: { endpoint: { path: string } }) =>
      endpoint.path === '/api/channels'
        ? Promise.resolve([
            {
              id: 'w1',
              channel: 'WHATSAPP',
              displayName: 'Sales line',
              externalId: '972500000000',
              isActive: true,
            },
            {
              id: 'i1',
              channel: 'INSTAGRAM',
              displayName: null,
              externalId: 'teva.shop',
              isActive: true,
            },
            {
              id: 'x1',
              channel: 'WHATSAPP',
              displayName: 'Old line',
              externalId: '9725',
              isActive: false,
            },
          ])
        : Promise.reject(new Error('unread')),
  }),
}));
vi.mock('@/observability/logger', () => ({ logger: { warn: vi.fn() } }));
vi.mock('@/features/skills/load-skills', () => ({
  loadSkillsLibrary: async () => ({ skills: null }),
}));
vi.mock('@/features/people/load-people', () => ({
  loadPeople: async () => ({
    members: [
      { id: 'u1', name: 'Dana', email: 'd@x.example', isActive: true },
      { id: 'u2', name: 'Avi', email: 'a@x.example', isActive: false },
    ],
    aiEmployees: [],
    teams: [
      { id: 'd1', name: 'Sales', isActive: true },
      { id: 'd2', name: 'Closed desk', isActive: false },
    ],
  }),
}));

const { loadBuilder } = await import('./load-automations');

describe('★★ the hand-over pickers list only who can take one', () => {
  it('active members and departments; the full lists stay as they were', async () => {
    const read = await loadBuilder('a1');
    expect(read.activeMembers).toEqual([{ id: 'u1', name: 'Dana' }]);
    expect(read.activeTeams).toEqual([{ id: 'd1', name: 'Sales' }]);
    expect(read.members?.map((m) => m.id)).toEqual(['u1', 'u2']);
    expect(read.teams?.map((t) => t.id)).toEqual(['d1', 'd2']);
    // The trigger's channel list: active accounts, each with its channel and name.
    expect(read.accounts).toEqual([
      { id: 'w1', channel: 'WHATSAPP', name: 'Sales line' },
      { id: 'i1', channel: 'INSTAGRAM', name: 'teva.shop' },
    ]);
    expect(read.numbers).toEqual([
      { id: 'w1', name: 'Sales line' },
      { id: 'i1', name: 'teva.shop' },
    ]);
  });
});
