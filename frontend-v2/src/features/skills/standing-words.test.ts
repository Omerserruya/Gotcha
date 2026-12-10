import { describe, expect, it } from 'vitest';

import { SKILL_MODES, SKILL_STATUSES, skillStatsSchema, skillStatus } from '@/api/contracts/skills';
import en from '@/i18n/messages/en/skills.json';
import he from '@/i18n/messages/he/skills.json';

/**
 * Every standing skillStatus() can return has words in both languages.
 * `draft` had none on main (1968de757): a draft skill's chip read
 * "skills.standing.draft". The values are collected by calling it on every
 * status and every employee mode, not copied from its type.
 */
describe('a skill standing always has words', () => {
  const seen = new Set<string>();
  for (const status of SKILL_STATUSES) {
    for (const mode of [null, ...SKILL_MODES]) {
      const stats =
        mode === null
          ? null
          : skillStatsSchema.parse({
              skillId: 'k',
              usedBy: [{ aiAgentId: 'a', name: 'A', mode, order: 0 }],
            });
      seen.add(skillStatus({ status, stats }));
    }
  }

  it('reaches draft as well as the in-use standings', () => {
    expect(seen).toContain('draft');
    expect(seen.size).toBeGreaterThan(1);
  });

  it.each([...seen])('%s is in both catalogues', (standing) => {
    expect(en.standing).toHaveProperty(standing);
    expect(he.standing).toHaveProperty(standing);
  });
});
