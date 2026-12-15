import { describe, expect, it } from 'vitest';

import {
  addRule,
  choiceOf,
  JUDGE_RULES_MAX,
  keywordsOf,
  moveRule,
  needsEmployee,
  newRuleId,
  removeRule,
  rulesOf,
  setChoice,
  setWhen,
  type JudgeRule,
} from './judge-rules';

const r = (id: string, then: JudgeRule['then'] = { outcome: 'person' }): JudgeRule => ({
  id,
  when: {},
  then,
});

describe('★★ the judge’s rules, as the route takes them (chatbot 9876728d9)', () => {
  it('★ a saved list read back: non-objects dropped, missing ids and parts filled, unknown fields kept', () => {
    const read = rulesOf([
      { id: 'a', when: { intents: ['price'] }, then: { outcome: 'dm' }, future: 1 },
      'junk',
      { then: { action: 'never_public' } },
    ]);
    expect(read).toHaveLength(2);
    expect(read[0]).toMatchObject({ id: 'a', future: 1 });
    expect(read[1]).toStrictEqual({ id: 'rule_2', when: {}, then: { action: 'never_public' } });
    expect(rulesOf(undefined)).toStrictEqual([]);
  });

  it('★★ a new rule already chooses (a person - the safe one); none past the 20 the route allows', () => {
    expect(addRule([], 'n')).toStrictEqual([r('n')]);
    const full = Array.from({ length: JUDGE_RULES_MAX }, (_, i) => r(`r${i}`));
    expect(addRule(full, 'n')).toBe(full);
  });

  it('★★ order is meaning: up and down swap neighbours, and stop at the ends', () => {
    const rules = [r('a'), r('b'), r('c')];
    expect(moveRule(rules, 'b', -1).map((x) => x.id)).toStrictEqual(['b', 'a', 'c']);
    expect(moveRule(rules, 'b', 1).map((x) => x.id)).toStrictEqual(['a', 'c', 'b']);
    expect(moveRule(rules, 'a', -1)).toBe(rules);
    expect(moveRule(rules, 'c', 1)).toBe(rules);
    expect(removeRule(rules, 'b').map((x) => x.id)).toStrictEqual(['a', 'c']);
  });

  it('★ an emptied condition is no condition: the key goes, not an empty list', () => {
    const [one] = setWhen([{ ...r('a'), when: { intents: ['price'], openDm: true } }], 'a', {
      intents: [],
      openDm: undefined,
    });
    expect(one!.when).toStrictEqual({});
  });

  it('★★ one choice: an outcome OR an action, never both on the wire', () => {
    const [a] = setChoice([r('a', { outcome: 'dm', extra: 1 })], 'a', 'action:dm_to_ai');
    expect(a!.then).toStrictEqual({ action: 'dm_to_ai', extra: 1 });
    const [b] = setChoice([a!], 'a', 'outcome:hide');
    expect(b!.then).toStrictEqual({ outcome: 'hide', extra: 1 });
    expect(choiceOf(b!)).toBe('outcome:hide');
    // One saved with both reads as its action.
    expect(choiceOf(r('c', { outcome: 'dm', action: 'never_public' }))).toBe('action:never_public');
    expect(setChoice([a!], 'a', 'nonsense')).toStrictEqual([a]);
  });

  it('★ keywords: comma or line between them; blanks and repeats (any case) go', () => {
    expect(keywordsOf(' מחיר, price\nPrice,, כמה עולה ')).toStrictEqual([
      'מחיר',
      'price',
      'כמה עולה',
    ]);
  });

  it('★★ a DM-to-AI rule with no employee picked: the route refuses it (missing_config)', () => {
    const rules = [r('a', { action: 'dm_to_ai' })];
    expect(needsEmployee(rules, undefined)).toBe(true);
    expect(needsEmployee(rules, '  ')).toBe(true);
    expect(needsEmployee(rules, 'emp1')).toBe(false);
    expect(needsEmployee([r('b')], undefined)).toBe(false);
  });

  it('a new id is unique among the rules there', () => {
    const seq = [0.5, 0.5, 0.25];
    const taken = [r(`rule_${Math.floor(0.5 * 36 ** 6).toString(36)}`)];
    expect(newRuleId(taken, () => seq.shift()!)).toBe(
      `rule_${Math.floor(0.25 * 36 ** 6).toString(36)}`,
    );
  });
});
