import { describe, expect, it } from 'vitest';

import { employeeSchema } from '@/api/contracts/employees';

import {
  changesIn,
  draftOf,
  editPatch,
  limitsProblem,
  MAX_NAME,
  MAX_LIMIT_LENGTH,
  MAX_LIMITS,
  MAX_RULES,
  nameProblem,
  newRule,
  rulesProblem,
} from './profile-plan';

/** As the list route sends it: the stored objects carry more than the page draws. */
const employee = (over: Record<string, unknown> = {}) =>
  employeeSchema.parse({
    id: 'a',
    name: 'Maya',
    tone: 'friendly',
    languages: { english: true, hebrew: false },
    identity: {
      role: 'Support',
      responsibility: 'After-sale questions',
      representationGuidelines: ['x'],
    },
    persona: { gender: 'neutral' },
    escalationRules: [
      { label: 'Asks for a person', type: 'keyword', value: 'human', enabled: true },
      { label: 'Order over 1000', type: 'amount', value: 1000, enabled: false },
    ],
    customGuardrails: ['Never discuss competitors'],
    ...over,
  });

describe('★ the draft starts as stored; nothing is a change until it differs', () => {
  it('an untouched draft has no changes and an empty patch', () => {
    const e = employee();
    expect(changesIn(e, draftOf(e))).toEqual([]);
    expect(editPatch(e, draftOf(e))).toEqual({});
  });

  it('whitespace around the responsibility, or a rule’s words, is not a change', () => {
    const e = employee();
    const d = draftOf(e);
    expect(changesIn(e, { ...d, responsibility: '  After-sale questions ' })).toEqual([]);
    expect(
      changesIn(e, { ...d, rules: d.rules.map((r) => ({ ...r, label: ` ${r.label} ` })) }),
    ).toEqual([]);
  });

  it('counts each field once, in the page’s order', () => {
    const e = employee();
    const d = draftOf(e);
    expect(
      changesIn(e, {
        name: 'Maya',
        responsibility: 'Everything',
        tone: 'formal',
        disclosesAi: false,
        rules: [],
        access: null,
        limits: null,
        whatsapp: null,
        address: null,
        orderVerification: null,
      }),
    ).toEqual(['responsibility', 'tone', 'disclosesAi', 'handover']);
    expect(d.disclosesAi).toBe(true);
  });

  it('★ the systems it may use: the WHOLE list when it changed, nothing when it did not or was unread', () => {
    const e = employee();
    const stored = ['shopify', 'woocommerce'];
    expect(changesIn(e, draftOf(e, ['woocommerce', 'shopify']), stored)).toEqual([]);
    const off = { ...draftOf(e, stored), access: ['woocommerce'] };
    expect(changesIn(e, off, stored)).toEqual(['access']);
    expect(editPatch(e, { ...off, access: ['woocommerce', 'hubspot'] }, stored)).toEqual({
      integrationAccess: ['hubspot', 'woocommerce'],
    });
    expect(changesIn(e, { ...off, access: null }, stored)).toEqual([]);
    expect(changesIn(e, off, null)).toEqual([]);
  });
});

describe('★★ "Says it’s AI when asked" (Backend 28a9c3b6): absent means it does', () => {
  it('absent, a persona without it, or true: on; only false is off', () => {
    expect(draftOf(employee({ persona: undefined })).disclosesAi).toBe(true);
    expect(draftOf(employee()).disclosesAi).toBe(true);
    expect(draftOf(employee({ persona: { disclosesAi: true } })).disclosesAi).toBe(true);
    expect(draftOf(employee({ persona: { disclosesAi: false } })).disclosesAi).toBe(false);
  });

  it('switched, it is sent as the route’s own boolean - never the persona', () => {
    const e = employee();
    expect(editPatch(e, { ...draftOf(e), disclosesAi: false })).toEqual({ disclosesAi: false });
    const off = employee({ persona: { disclosesAi: false } });
    expect(editPatch(off, { ...draftOf(off), disclosesAi: true })).toEqual({ disclosesAi: true });
  });
});

describe('★★ the handoff conditions are sent as the WHOLE array', () => {
  it('a switched rule: every rule, each keeping its type and value', () => {
    const e = employee();
    const d = draftOf(e);
    expect(
      editPatch(e, {
        ...d,
        rules: d.rules.map((r, i) => (i === 0 ? { ...r, enabled: false } : r)),
      }),
    ).toEqual({
      escalationRules: [
        { label: 'Asks for a person', type: 'keyword', value: 'human', enabled: false },
        { label: 'Order over 1000', type: 'amount', value: 1000, enabled: false },
      ],
    });
  });

  it('added, reworded (trimmed), removed', () => {
    const e = employee();
    const d = draftOf(e);
    const rules = [
      { ...d.rules[1]!, label: '  Order over 2000 ' },
      { ...newRule(), label: 'Wholesale pricing' },
    ];
    expect(editPatch(e, { ...d, rules })).toEqual({
      escalationRules: [
        { label: 'Order over 2000', type: 'amount', value: 1000, enabled: false },
        { label: 'Wholesale pricing', enabled: true },
      ],
    });
  });

  it('removing the last one sends an empty array, not nothing', () => {
    const e = employee();
    expect(editPatch(e, { ...draftOf(e), rules: [] })).toEqual({ escalationRules: [] });
  });

  it('a rule with no words, or more than the route keeps, cannot be saved', () => {
    expect(rulesProblem([{ ...newRule() }])).toBe('empty');
    expect(rulesProblem([{ label: '  ', enabled: true }])).toBe('empty');
    expect(
      rulesProblem(Array.from({ length: MAX_RULES + 1 }, () => ({ label: 'x', enabled: true }))),
    ).toBe('tooMany');
    expect(rulesProblem([{ label: 'x', enabled: false }])).toBeNull();
  });
});

describe('★ nothing writes what the page does not edit', () => {
  it('identity keeps its role and guidelines', () => {
    const e = employee();
    expect(editPatch(e, { ...draftOf(e), responsibility: ' Everything ' })).toEqual({
      identity: { role: 'Support', responsibility: 'Everything', representationGuidelines: ['x'] },
    });
  });

  it('★ no languages and no sign-off: the draft holds neither, so no patch can carry them', () => {
    const e = employee();
    const d = draftOf(e);
    expect(Object.keys(d).sort()).toEqual([
      'access',
      'address',
      'disclosesAi',
      'limits',
      'name',
      'orderVerification',
      'responsibility',
      'rules',
      'tone',
      'whatsapp',
    ]);
    const all = editPatch(
      e,
      {
        name: 'Maya',
        responsibility: 'x',
        tone: 'formal',
        disclosesAi: false,
        rules: [],
        access: ['a'],
        limits: ['Never promise a date'],
        whatsapp: null,
        address: null,
        orderVerification: null,
      },
      [],
    );
    expect(Object.keys(all).sort()).toEqual([
      'customGuardrails',
      'disclosesAi',
      'escalationRules',
      'identity',
      'integrationAccess',
      'tone',
    ]);
  });
});

describe('★★ E4 (2026-10-14) - its own rules, the whole list, saved with the rest', () => {
  it('★ the list as stored is no change; reworded, added or removed, it is - and the WHOLE list is sent, trimmed', () => {
    const e = employee();
    expect(changesIn(e, draftOf(e))).toEqual([]);
    expect(changesIn(e, { ...draftOf(e), limits: ['  Never discuss competitors '] })).toEqual([]);
    const added = {
      ...draftOf(e),
      limits: ['Never discuss competitors', ' Never promise a date '],
    };
    expect(changesIn(e, added)).toEqual(['limits']);
    expect(editPatch(e, added)).toEqual({
      customGuardrails: ['Never discuss competitors', 'Never promise a date'],
    });
  });

  it('★★ every rule removed: [] is sent - it clears them', () => {
    const e = employee();
    expect(editPatch(e, { ...draftOf(e), limits: [] })).toEqual({ customGuardrails: [] });
  });

  it('★★ unread rules (null) are never sent, whatever the draft says', () => {
    const e = employee({ customGuardrails: 'not a list' });
    expect(e.customGuardrails).toBeNull();
    expect(draftOf(e).limits).toBeNull();
    expect(changesIn(e, { ...draftOf(e), limits: ['x'] })).toEqual([]);
    expect(editPatch(e, { ...draftOf(e), limits: ['x'] })).toEqual({});
  });

  it('what cannot be saved: a rule with no words, one over 280, or more than 20', () => {
    expect(limitsProblem(null)).toBeNull();
    expect(limitsProblem(['ok'])).toBeNull();
    expect(limitsProblem(['ok', '  '])).toBe('empty');
    expect(limitsProblem(['x'.repeat(MAX_LIMIT_LENGTH)])).toBeNull();
    expect(limitsProblem([`  ${'x'.repeat(MAX_LIMIT_LENGTH)}  `])).toBeNull();
    expect(limitsProblem(['x'.repeat(MAX_LIMIT_LENGTH + 1)])).toBe('tooLong');
    expect(limitsProblem(Array.from({ length: MAX_LIMITS }, (_, i) => `r${i}`))).toBeNull();
    expect(limitsProblem(Array.from({ length: MAX_LIMITS + 1 }, (_, i) => `r${i}`))).toBe(
      'tooMany',
    );
    expect([MAX_LIMITS, MAX_LIMIT_LENGTH]).toEqual([20, 280]);
  });
});

describe('★★ its name (Omer, 2026-11-23): the hire’s rules, since the route checks none', () => {
  it('a new name is sent trimmed, under `name`, first in the page’s order', () => {
    const e = employee();
    const d = { ...draftOf(e), name: '  Ronnie ', tone: 'formal' };
    expect(changesIn(e, d)).toEqual(['name', 'tone']);
    expect(editPatch(e, d)).toEqual({ name: 'Ronnie', tone: 'formal' });
  });

  it('whitespace around the same name is not a change, and sends nothing', () => {
    const e = employee();
    const d = { ...draftOf(e), name: ' Maya  ' };
    expect(changesIn(e, d)).toEqual([]);
    expect(editPatch(e, d)).toEqual({});
  });

  it('⚠⚠ empty, or only spaces, cannot be saved; nor longer than the hire allows', () => {
    expect(nameProblem('')).toBe('empty');
    expect(nameProblem('   ')).toBe('empty');
    expect(nameProblem('x'.repeat(MAX_NAME))).toBeNull();
    expect(nameProblem('x'.repeat(MAX_NAME + 1))).toBe('tooLong');
    expect(nameProblem(' רוני ')).toBeNull();
  });
});

describe('★ continue on WhatsApp in the draft (Omer, 2026-11-27)', () => {
  it('not sent by the service: null, never patched', () => {
    const e = employee();
    expect(draftOf(e).whatsapp).toBeNull();
    expect(editPatch(e, draftOf(e))).toEqual({});
  });

  it('a stored rule survives only with "custom"; an unchanged one is not a change', () => {
    const e = employee({ whatsappContinue: { enabled: true, when: 'custom', rule: 'x' } });
    const d = draftOf(e);
    expect(changesIn(e, { ...d, whatsapp: { ...d.whatsapp!, rule: ' x ' } })).toEqual([]);
    expect(editPatch(e, { ...d, whatsapp: { ...d.whatsapp!, when: 'on_handover' } })).toEqual({
      whatsappContinue: { enabled: true, when: 'on_handover' },
    });
  });

  it('an unknown "when" from the service reads as Backend’s default, the visitor asks', () => {
    expect(
      employee({ whatsappContinue: { enabled: true, when: 'later' } }).whatsappContinue,
    ).toEqual({
      enabled: true,
      when: 'visitor_asks',
    });
  });
});

describe('★★ order verification in the draft (Omer, 03.12; Backend 929aa4ce3)', () => {
  it('a service without it: null, never a change, never sent', () => {
    const e = employee();
    expect(e.orderVerification).toBeNull();
    expect(draftOf(e).orderVerification).toBeNull();
    expect(changesIn(e, { ...draftOf(e), orderVerification: true })).toEqual([]);
    expect(editPatch(e, { ...draftOf(e), orderVerification: true })).toEqual({});
  });

  it.each([
    [false, true],
    [true, false],
  ])('stored %s, drafted %s: one change, its own field', (stored, drafted) => {
    const e = employee({ orderVerification: { enabled: stored } });
    expect(draftOf(e).orderVerification).toBe(stored);
    const d = { ...draftOf(e), orderVerification: drafted };
    expect(changesIn(e, d)).toEqual(['orderVerification']);
    expect(editPatch(e, d)).toStrictEqual({ orderVerification: { enabled: drafted } });
  });

  it('a malformed value reads as off, not as a failed read', () => {
    expect(employee({ orderVerification: { enabled: 'yes' } }).orderVerification).toEqual({
      enabled: false,
    });
  });
});
