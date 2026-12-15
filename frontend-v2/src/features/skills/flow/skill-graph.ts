import type { SkillEdge, SkillGraph, SkillNode, SkillNodeType } from '@/api/contracts/skills';

/**
 * The skill flow, pure (item B, Backend aaa22ce93): each node's exits, a new
 * step's data, the edits, and what data each step can use. The exits mirror
 * the route's `exitsOf`: its validator refuses an edge from an exit a node
 * does not have, so the canvas offers exactly these.
 */

export const START = 'skill_start';

/** Backend's caps (skill-graph.ts): more is trimmed or refused. */
export const FLOW_LIMITS = {
  text: 2000,
  short: 500,
  condition: 300,
  label: 120,
  extract: 10,
  conditions: 6,
  fills: 10,
} as const;

/** The types a person adds, in the add-step sheet's order. */
export const ADDABLE: readonly SkillNodeType[] = [
  'intent',
  'ask_customer',
  'approval',
  'message',
  'handover',
  'end',
];

export const isTerminal = (type: string) => type === 'handover' || type === 'end';

export interface Field {
  readonly key: string;
  readonly label: string;
}
export interface Condition {
  readonly id: string;
  readonly text: string;
}

const arr = <T>(v: unknown): readonly T[] => (Array.isArray(v) ? (v as T[]) : []);
export const str = (v: unknown): string => (typeof v === 'string' ? v : '');

export const fieldsOf = (node: SkillNode): readonly Field[] =>
  node.type === 'intent'
    ? arr<Field>(node.data.extract).filter((f) => typeof f?.key === 'string')
    : [];
export const conditionsOf = (node: SkillNode): readonly Condition[] =>
  node.type === 'intent'
    ? arr<Condition>(node.data.conditions).filter((c) => typeof c?.id === 'string')
    : [];
export const fillsOf = (node: SkillNode): readonly string[] =>
  node.type === 'ask_customer'
    ? arr<string>(node.data.fills).filter((k) => typeof k === 'string')
    : [];

/** The exits a node has, in display order. */
export function exitsOf(node: SkillNode): readonly string[] {
  switch (node.type) {
    case START:
    case 'message':
      return ['next'];
    case 'intent':
      return ['found', 'not_found', ...conditionsOf(node).map((c) => `cond:${c.id}`)];
    case 'ask_customer':
      return ['answered'];
    case 'approval':
      return ['approved', 'rejected'];
    default:
      return [];
  }
}

/** For the shared canvas layout. */
export const canvasRules = {
  outputsOf: (node: SkillNode) => exitsOf(node),
  start: START,
};

export function defaultData(type: string): Record<string, unknown> {
  switch (type) {
    case 'intent':
      return { integration: null, instruction: '', extract: [], conditions: [] };
    case 'ask_customer':
      return { question: '', fills: [] };
    case 'approval':
      return { what: '', overAmount: null };
    case 'message':
      return { text: '' };
    case 'handover':
      return { note: '' };
    case 'end':
      return { outcome: 'resolved' };
    default:
      return {};
  }
}

/** Ids the route accepts: [A-Za-z0-9_-]{1,40}. */
function nextId(taken: Iterable<string>, prefix: string): string {
  const used = new Set(taken);
  for (let i = 1; ; i += 1) if (!used.has(`${prefix}${i}`)) return `${prefix}${i}`;
}

export const newNodeId = (graph: SkillGraph) =>
  nextId(
    graph.nodes.map((n) => n.id),
    'n',
  );

/**
 * ★ A field's key is ours, never its label: the route keys a label by
 * [a-z0-9_] only, so a Hebrew label alone would key to nothing and be dropped.
 */
export const newFieldKey = (graph: SkillGraph) =>
  nextId(
    graph.nodes.flatMap((n) => fieldsOf(n).map((f) => f.key)),
    'f',
  );

export const newConditionId = (node: SkillNode) =>
  nextId(
    conditionsOf(node).map((c) => c.id),
    'c',
  );

export const edgeFrom = (graph: SkillGraph, id: string, handle: string): SkillEdge | null =>
  graph.edges.find((e) => e.source === id && e.sourceHandle === handle) ?? null;

/** Exits not wired to anything: where "+" is offered. */
export const freeExits = (graph: SkillGraph, node: SkillNode): readonly string[] =>
  exitsOf(node).filter((h) => edgeFrom(graph, node.id, h) === null);

export function insertAfter(
  graph: SkillGraph,
  after: string,
  handle: string,
  type: string,
): { readonly graph: SkillGraph; readonly id: string } {
  const id = newNodeId(graph);
  const node: SkillNode = { id, type, position: { x: 0, y: 0 }, data: defaultData(type) };
  const edge: SkillEdge = { source: after, target: id, sourceHandle: handle };
  return {
    id,
    graph: {
      nodes: [...graph.nodes, node],
      edges: [
        ...graph.edges.filter((e) => !(e.source === after && e.sourceHandle === handle)),
        edge,
      ],
    },
  };
}

/** Wire one exit to an existing step (a loop back or a join). Never to itself or the start. */
export function connect(
  graph: SkillGraph,
  source: string,
  handle: string,
  target: string,
): SkillGraph {
  const to = graph.nodes.find((n) => n.id === target);
  if (source === target || !to || to.type === START) return graph;
  return {
    ...graph,
    edges: [
      ...graph.edges.filter((e) => !(e.source === source && e.sourceHandle === handle)),
      { source, target, sourceHandle: handle },
    ],
  };
}

export function disconnect(graph: SkillGraph, source: string, handle: string): SkillGraph {
  return {
    ...graph,
    edges: graph.edges.filter((e) => !(e.source === source && e.sourceHandle === handle)),
  };
}

export function withData(graph: SkillGraph, id: string, data: Record<string, unknown>): SkillGraph {
  const before = graph.nodes.find((n) => n.id === id);
  if (!before) return graph;
  const nodes = graph.nodes.map((n) => (n.id === id ? { ...n, data: { ...n.data, ...data } } : n));
  // A condition removed takes its exit's wire with it.
  const after = nodes.find((n) => n.id === id)!;
  const exits = new Set(exitsOf(after));
  const edges = graph.edges.filter((e) => e.source !== id || exits.has(e.sourceHandle));
  return { nodes, edges };
}

/** Steps reachable from the start only through `id`. */
export function onlyThrough(graph: SkillGraph, id: string): readonly string[] {
  const start = graph.nodes.find((n) => n.type === START);
  const seen = new Set<string>();
  const stack = start ? [start.id] : [];
  while (stack.length > 0) {
    const at = stack.pop()!;
    if (at === id || seen.has(at)) continue;
    seen.add(at);
    for (const e of graph.edges) if (e.source === at) stack.push(e.target);
  }
  return graph.nodes.map((n) => n.id).filter((n) => !seen.has(n));
}

/**
 * Remove a step. One exit, wired: what led to it now leads where it led.
 * Otherwise the steps only it reached go with it (the screen asks first).
 */
export function removeStep(graph: SkillGraph, id: string): SkillGraph {
  const node = graph.nodes.find((n) => n.id === id);
  if (!node || node.type === START) return graph;
  const out = graph.edges.filter((e) => e.source === id);
  const into = graph.edges.filter((e) => e.target === id);
  if (exitsOf(node).length === 1 && out.length === 1 && out[0]!.target !== id) {
    const next = out[0]!.target;
    return {
      nodes: graph.nodes.filter((n) => n.id !== id),
      edges: graph.edges
        .filter((e) => e.source !== id && e.target !== id)
        .concat(into.map((e) => ({ ...e, target: next }))),
    };
  }
  const gone = new Set([id, ...onlyThrough(graph, id)]);
  return {
    nodes: graph.nodes.filter((n) => !gone.has(n.id)),
    edges: graph.edges.filter((e) => !gone.has(e.source) && !gone.has(e.target)),
  };
}

/** The steps a removal would take with it, beyond the one removed. */
export function removalTakes(graph: SkillGraph, id: string): readonly string[] {
  const kept = new Set(removeStep(graph, id).nodes.map((n) => n.id));
  return graph.nodes.map((n) => n.id).filter((n) => n !== id && !kept.has(n));
}

/** Steps the limit counts: every node but the start. */
export const stepCount = (graph: SkillGraph) => graph.nodes.filter((n) => n.type !== START).length;

/** Every step that can run before `id` on some path from the start. */
function ancestors(graph: SkillGraph, id: string): ReadonlySet<string> {
  const seen = new Set<string>();
  const stack = graph.edges.filter((e) => e.target === id).map((e) => e.source);
  while (stack.length > 0) {
    const at = stack.pop()!;
    if (seen.has(at)) continue;
    seen.add(at);
    for (const e of graph.edges) if (e.target === at) stack.push(e.source);
  }
  return seen;
}

/** The data a step can use: what earlier intents extract, and what earlier questions fill. */
export function fieldsBefore(graph: SkillGraph, id: string): readonly Field[] {
  const before = ancestors(graph, id);
  const all = allFields(graph);
  const keys = new Set<string>();
  for (const n of graph.nodes) {
    if (!before.has(n.id)) continue;
    for (const f of fieldsOf(n)) keys.add(f.key);
    for (const k of fillsOf(n)) keys.add(k);
  }
  return all.filter((f) => keys.has(f.key));
}

/** Every field any intent extracts, once each, in graph order. */
export function allFields(graph: SkillGraph): readonly Field[] {
  const seen = new Set<string>();
  const out: Field[] = [];
  for (const n of graph.nodes) {
    for (const f of fieldsOf(n)) {
      if (seen.has(f.key)) continue;
      seen.add(f.key);
      out.push(f);
    }
  }
  return out;
}

const CHIP = /\{\{\s*([a-z0-9_]{1,60})\s*\}\}/g;

/** The `{{key}}` chips written in a text, in order. */
export const chipsIn = (text: string): readonly string[] =>
  [...text.matchAll(CHIP)].map((m) => m[1]!);

/** Chips in a step's text that nothing before it extracts: "no longer extracted". */
export function goneChips(graph: SkillGraph, id: string, text: string): readonly string[] {
  const have = new Set(fieldsBefore(graph, id).map((f) => f.key));
  return [...new Set(chipsIn(text))].filter((k) => !have.has(k));
}

/** A text as a person reads it: each `{{key}}` by its field's label, as the compiled skill shows it. */
export function withLabels(graph: SkillGraph, text: string): string {
  const labels = new Map(allFields(graph).map((f) => [f.key, f.label.trim() || f.key]));
  return text.replace(CHIP, (whole, key: string) =>
    labels.has(key) ? `{{${labels.get(key)}}}` : whole,
  );
}

export interface ReadingStep {
  readonly node: SkillNode;
  /** The exit it hangs from, when that exit is a branch (found, not found, a condition...). */
  readonly via: { readonly from: SkillNode; readonly handle: string } | null;
  /** Forks passed on the way here: the phone list's indent. */
  readonly depth: number;
}

/**
 * The flow as a list (the phone's read-only view): depth first, each branch's
 * steps together under its exit, as the canvas reads (Supervisor, 10.12: the
 * breadth-first list ran three branches into one sequence). A step joined
 * twice shows once, under its first branch; steps nothing reaches come last.
 */
export function readingOrder(graph: SkillGraph): readonly ReadingStep[] {
  const start = graph.nodes.find((n) => n.type === START);
  const seen = new Set<string>();
  const out: ReadingStep[] = [];
  const visit = (node: SkillNode, via: ReadingStep['via'], depth: number) => {
    if (seen.has(node.id)) return;
    seen.add(node.id);
    out.push({ node, via, depth });
    const exits = exitsOf(node);
    const fork = exits.length > 1;
    for (const handle of exits) {
      const target = graph.nodes.find((n) => n.id === edgeFrom(graph, node.id, handle)?.target);
      if (target) visit(target, fork ? { from: node, handle } : null, depth + (fork ? 1 : 0));
    }
  };
  if (start) visit(start, null, 0);
  for (const node of graph.nodes) {
    if (!seen.has(node.id)) {
      seen.add(node.id);
      out.push({ node, via: null, depth: 0 });
    }
  }
  return out;
}
