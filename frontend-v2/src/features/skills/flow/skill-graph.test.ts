import { describe, expect, it } from 'vitest';

import type { SkillGraph } from '@/api/contracts/skills';

import {
  allFields,
  chipsIn,
  connect,
  defaultData,
  exitsOf,
  fieldsBefore,
  freeExits,
  goneChips,
  insertAfter,
  newConditionId,
  newFieldKey,
  readingOrder,
  removalTakes,
  removeStep,
  stepCount,
  withData,
  withLabels,
} from './skill-graph';

const node = (id: string, type: string, data: Record<string, unknown> = defaultData(type)) => ({
  id,
  type,
  position: { x: 0, y: 0 },
  data,
});
const edge = (source: string, sourceHandle: string, target: string) => ({
  source,
  sourceHandle,
  target,
});

/** start → n1 intent (extracts f1) → found: n2 message, not_found: n3 handover; n2 → n4 end. */
const g: SkillGraph = {
  nodes: [
    node('start', 'skill_start', {}),
    node('n1', 'intent', {
      integration: 'monday',
      instruction: 'Find the order',
      extract: [{ key: 'f1', label: 'מספר הזמנה' }],
      conditions: [{ id: 'c1', text: 'Shipped' }],
    }),
    node('n2', 'message', { text: 'Your order {{f1}} is on its way' }),
    node('n3', 'handover'),
    node('n4', 'end'),
  ],
  edges: [
    edge('start', 'next', 'n1'),
    edge('n1', 'found', 'n2'),
    edge('n1', 'not_found', 'n3'),
    edge('n2', 'next', 'n4'),
  ],
};
const byId = (graph: SkillGraph, id: string) => graph.nodes.find((n) => n.id === id)!;

describe('exits (the route refuses any other)', () => {
  it('per type, with one exit per condition', () => {
    expect(exitsOf(byId(g, 'start'))).toEqual(['next']);
    expect(exitsOf(byId(g, 'n1'))).toEqual(['found', 'not_found', 'cond:c1']);
    expect(exitsOf(node('a', 'ask_customer'))).toEqual(['answered']);
    expect(exitsOf(node('a', 'approval'))).toEqual(['approved', 'rejected']);
    expect(exitsOf(byId(g, 'n2'))).toEqual(['next']);
    expect(exitsOf(byId(g, 'n3'))).toEqual([]);
    expect(exitsOf(byId(g, 'n4'))).toEqual([]);
  });

  it('free exits are the unwired ones', () => {
    expect(freeExits(g, byId(g, 'n1'))).toEqual(['cond:c1']);
    expect(freeExits(g, byId(g, 'n2'))).toEqual([]);
  });
});

describe('edits', () => {
  it('inserting on a wired exit replaces that wire (one exit, one edge)', () => {
    const { graph, id } = insertAfter(g, 'n1', 'found', 'ask_customer');
    expect(id).toBe('n5');
    expect(graph.edges.filter((e) => e.source === 'n1' && e.sourceHandle === 'found')).toEqual([
      edge('n1', 'found', 'n5'),
    ]);
    expect(byId(graph, 'n5').data).toEqual({ question: '', fills: [] });
  });

  it('connect never wires to itself or to the start', () => {
    expect(connect(g, 'n2', 'next', 'n2')).toBe(g);
    expect(connect(g, 'n2', 'next', 'start')).toBe(g);
    const back = connect(g, 'n1', 'cond:c1', 'n4');
    expect(back.edges).toContainEqual(edge('n1', 'cond:c1', 'n4'));
  });

  it('removing a condition takes its wire with it', () => {
    const wired = connect(g, 'n1', 'cond:c1', 'n4');
    const after = withData(wired, 'n1', { conditions: [] });
    expect(after.edges.some((e) => e.sourceHandle === 'cond:c1')).toBe(false);
    expect(after.edges).toHaveLength(g.edges.length);
  });

  it('removing a one-exit step joins around it', () => {
    const after = removeStep(g, 'n2');
    expect(after.nodes.map((n) => n.id)).not.toContain('n2');
    expect(after.edges).toContainEqual(edge('n1', 'found', 'n4'));
    expect(removalTakes(g, 'n2')).toEqual([]);
  });

  it('removing a fork takes the steps only it reached, and says which', () => {
    expect(removalTakes(g, 'n1')).toEqual(['n2', 'n3', 'n4']);
    expect(removeStep(g, 'n1').nodes.map((n) => n.id)).toEqual(['start']);
  });

  it('the start cannot be removed', () => {
    expect(removeStep(g, 'start')).toBe(g);
  });

  it('the limit counts every step but the start', () => {
    expect(stepCount(g)).toBe(4);
  });
});

describe('ids', () => {
  it('a field key is generated, never derived from a Hebrew label', () => {
    expect(newFieldKey(g)).toBe('f2');
    expect(newConditionId(byId(g, 'n1'))).toBe('c2');
  });
});

describe('fields and chips', () => {
  it('a step can use what earlier steps extract or fill, not later ones', () => {
    expect(fieldsBefore(g, 'n2')).toEqual([{ key: 'f1', label: 'מספר הזמנה' }]);
    expect(fieldsBefore(g, 'n1')).toEqual([]);
    expect(allFields(g)).toHaveLength(1);
  });

  it('a chip nothing before extracts is gone', () => {
    expect(chipsIn('a {{f1}} b {{ f9 }}')).toEqual(['f1', 'f9']);
    expect(goneChips(g, 'n2', 'Your {{f1}} and {{f9}}')).toEqual(['f9']);
    const noExtract = withData(g, 'n1', { extract: [] });
    expect(goneChips(noExtract, 'n2', byId(noExtract, 'n2').data.text as string)).toEqual(['f1']);
  });
});

describe('labels', () => {
  it('a chip reads as its label; an unknown key stays as written', () => {
    expect(withLabels(g, 'Your {{f1}} and {{f9}}')).toBe('Your {{מספר הזמנה}} and {{f9}}');
  });
});

describe('the phone list', () => {
  it('reads depth first: each branch together, under its exit, indented by forks', () => {
    const rows = readingOrder(g).map((r) => [r.node.id, r.via?.handle ?? null, r.depth]);
    expect(rows).toEqual([
      ['start', null, 0],
      ['n1', null, 0],
      ['n2', 'found', 1],
      // The end after the found message stays in the found branch, not after every branch.
      ['n4', null, 1],
      ['n3', 'not_found', 1],
    ]);
  });
});
