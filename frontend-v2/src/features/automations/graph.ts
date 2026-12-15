import type { AutomationEdge, AutomationNode } from '@/api/contracts/automations';

/**
 * 09d's graph, pure: what each step offers as outputs, where a step can be
 * added, how the canvas lays it out, and the edits. The outputs mirror the
 * route's `outputsOf` (`automation-catalog.ts`) - the validator refuses a
 * connection from a branch the step does not have, so the canvas must offer
 * exactly the same ones.
 */

export const TRIGGER_NODE = 'automation_trigger';

/** Steps that end the automation's ownership: nothing follows them. */
export const TERMINAL = new Set(['hand_to_ai', 'run_skill', 'close_conversation']);

/** The messaging channels a channel split offers when it names none (`MESSAGING`). */
const MESSAGING = [
  'WHATSAPP',
  'MESSENGER',
  'INSTAGRAM',
  'EMAIL',
  'GMAIL',
  'OUTLOOK',
  'SLACK',
  'WEBCHAT',
  'SHOPIFY_LIVE_CHAT',
];

const FIXED: Readonly<Record<string, readonly string[]>> = {
  condition_group: ['true', 'false'],
  opening_hours: ['open', 'closed'],
  segment: ['new', 'returning', 'vip'],
  ab_split: ['a', 'b'],
  /**
   * Continue on WhatsApp (Backend, 2026-11-27): `next` when the WhatsApp
   * conversation exists and is linked (one thread in the inbox),
   * `no_number` when there is no number to continue on, `failed` otherwise.
   */
  continue_on_whatsapp: ['next', 'no_number', 'failed'],
  /**
   * The AI comment judge (Instagram plan P4, chatbot 9876728d9): one way on
   * per outcome. `hide` is only ever proposed (the owner hides it in the
   * Instagram app); `person` with no line on ends the run quietly - the
   * route warns (`judge_person_unconnected`).
   */
  ai_comment_judge: ['none', 'public', 'public_dm', 'dm', 'hide', 'person'],
};

export interface Graph {
  readonly nodes: readonly AutomationNode[];
  readonly edges: readonly AutomationEdge[];
  /**
   * AU4: a cart reminder (`cart_abandoned`) - its first send step has an
   * "unreachable" exit. Carried by every edit (`{ ...graph }`).
   */
  readonly cart?: boolean;
}

/**
 * ★★ AU4 (Backend 0c410009): in a cart reminder the FIRST send step decides
 * the channel, and has one more exit - "if they can't be reached" - to the
 * steps tried on the other channel. Mirrors the route's `cartPlanOf`: the
 * first step of these types reached from the trigger, not through that exit.
 */
export const UNREACHABLE_HANDLE = 'unreachable';
const CART_SEND_TYPES: ReadonlySet<string> = new Set([
  'send_message_text',
  'send_message_file',
  'send_message_image',
  'send_buttons',
  'send_list',
  'send_message_template',
  'send_message_quick_reply',
  'send_message_interactive',
  'collect_input',
  'ai_generate',
]);
/** Send steps that say their channel (`data.via`); a template is always WhatsApp. */
export const VIA_TYPES: ReadonlySet<string> = new Set([
  'send_message_text',
  'send_message_file',
  'send_buttons',
]);

export function cartFirstSend(graph: Graph): AutomationNode | null {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const start = graph.nodes.find((n) => n.type === TRIGGER_NODE);
  const seen = new Set<string>();
  const queue = start ? [start.id] : [];
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (seen.has(id)) continue;
    seen.add(id);
    const node = byId.get(id);
    if (node && CART_SEND_TYPES.has(node.type)) return node;
    for (const e of graph.edges) {
      if (e.source === id && e.sourceHandle !== UNREACHABLE_HANDLE) queue.push(e.target);
    }
  }
  return null;
}

/** The channel a send step names: a template is WhatsApp; otherwise its `data.via`, if any. */
export function viaOf(node: AutomationNode | null | undefined): 'whatsapp' | 'email' | null {
  if (!node) return null;
  if (node.type === 'send_message_template') return 'whatsapp';
  const via = String(node.data.via ?? '').toLowerCase();
  return via === 'whatsapp' || via === 'email' ? via : null;
}

const list = (v: unknown): readonly unknown[] => (Array.isArray(v) ? v : []);

/** The step right before this one (its first incoming edge's source). */
export function previousOf(id: string, graph: Graph): AutomationNode | null {
  const edge = graph.edges.find((e) => e.target === id);
  return edge ? (graph.nodes.find((n) => n.id === edge.source) ?? null) : null;
}

/** The outputs a step offers, in order. `next` is a plain step's one way on. */
export function outputsOf(node: AutomationNode, graph: Graph): readonly string[] {
  if (node.type === TRIGGER_NODE) return ['next'];
  if (TERMINAL.has(node.type)) return [];
  const own = ownOutputs(node, graph);
  return graph.cart && cartFirstSend(graph)?.id === node.id ? [...own, UNREACHABLE_HANDLE] : own;
}

function ownOutputs(node: AutomationNode, graph: Graph): readonly string[] {
  if (node.type === 'wait_for_reply') {
    const prev = previousOf(node.id, graph);
    const options =
      prev?.type === 'send_buttons'
        ? list(prev.data.buttons)
        : prev?.type === 'send_list'
          ? list(prev.data.options)
          : [];
    return [
      ...options.map((o) => `btn:${String((o as { id?: unknown })?.id ?? '')}`),
      'reply',
      'timeout',
    ];
  }
  if (node.type === 'send_buttons') return buttonOutputs(node, graph);
  if (node.type === 'split_channel') {
    const named = list(node.data.channels).filter((c): c is string => typeof c === 'string');
    return [...(named.length > 0 ? named : MESSAGING), 'other'];
  }
  if (node.type === 'language') {
    const langs = list(node.data.languages).filter((c): c is string => typeof c === 'string');
    return [...langs, 'other'];
  }
  return FIXED[node.type] ?? ['next'];
}

/** A button of a buttons step (Backend, A7): a reply branches; a link opens and does not. */
export interface StepButton {
  readonly id: string;
  readonly type?: 'reply' | 'url';
  readonly title?: string;
  readonly url?: string;
}

export function buttonsOf(node: AutomationNode): readonly StepButton[] {
  return list(node.data.buttons).filter(
    (b): b is StepButton =>
      typeof b === 'object' && b !== null && typeof (b as { id?: unknown }).id === 'string',
  );
}

/** A branch of a buttons step (A5): one per reply button, any other reply, no reply. */
export function isButtonBranch(handle: string | null): boolean {
  return (
    handle !== null && (handle.startsWith('btn:') || handle === 'other' || handle === 'timeout')
  );
}

/**
 * ★★ A5 (Omer, 01.12; Backend): a buttons step branches on itself - one way
 * on per REPLY button (`btn:<id>`; a link button sends no tap, so none),
 * `other` for any other reply, and `timeout` only when it waits a set time
 * (`timeoutMinutes`). The route also offers `next`, for the shape every
 * existing automation has: a buttons step with a plain line on (to a "wait
 * for reply"), which keeps working as before. So: a step with a plain line
 * and no branch is that shape and offers `next` only; any other - a new one,
 * or one with branches - offers its branches, never `next` beside them (the
 * route refuses that pair, `buttons_next_with_branches`).
 */
function buttonOutputs(node: AutomationNode, graph: Graph): readonly string[] {
  const out = graph.edges.filter((e) => e.source === node.id);
  const plain = out.some((e) => e.sourceHandle === null || e.sourceHandle === 'next');
  if (plain && !out.some((e) => isButtonBranch(e.sourceHandle))) return ['next'];
  const minutes = node.data.timeoutMinutes;
  return [
    ...buttonsOf(node)
      .filter((b) => b.type !== 'url')
      .map((b) => `btn:${b.id}`),
    'other',
    ...(typeof minutes === 'number' && minutes > 0 ? ['timeout'] : []),
  ];
}

/**
 * A buttons step's data changed (A5): its buttons, or how long it waits. A
 * branch it no longer offers - a button gone or now a link, a timeout cleared
 * - takes its line with it, and the steps only that line led to. `lost`
 * counts them, so the screen can ask first when there are any.
 */
export function withButtonStep(
  graph: Graph,
  nodeId: string,
  patch: { readonly buttons?: readonly StepButton[]; readonly timeoutMinutes?: number | undefined },
): { readonly graph: Graph; readonly lost: number } {
  const node = graph.nodes.find((n) => n.id === nodeId);
  if (!node) return { graph, lost: 0 };
  const updated: AutomationNode = { ...node, data: { ...node.data, ...patch } };
  const patched: Graph = {
    ...graph,
    nodes: graph.nodes.map((n) => (n.id === nodeId ? updated : n)),
  };
  const offered = new Set(outputsOf(updated, patched));
  const changed: Graph = {
    ...patched,
    edges: patched.edges.filter(
      (e) =>
        !(e.source === nodeId && isButtonBranch(e.sourceHandle) && !offered.has(e.sourceHandle!)),
    ),
  };
  // What only the dropped lines reached is no longer reachable from the trigger.
  const before = reachable(graph);
  const seen = reachable(changed);
  const gone = new Set([...before].filter((id) => !seen.has(id)));
  return {
    lost: gone.size,
    graph: {
      ...changed,
      nodes: changed.nodes.filter((n) => !gone.has(n.id)),
      edges: changed.edges.filter((e) => !gone.has(e.source) && !gone.has(e.target)),
    },
  };
}

/** Every step reachable from the trigger, the trigger included. */
function reachable(graph: Graph): ReadonlySet<string> {
  const trigger = graph.nodes.find((n) => n.type === TRIGGER_NODE);
  const seen = new Set<string>(trigger ? [trigger.id] : []);
  const queue = trigger ? [trigger.id] : [];
  while (queue.length > 0) {
    const id = queue.shift()!;
    for (const e of graph.edges) {
      if (e.source === id && !seen.has(e.target)) {
        seen.add(e.target);
        queue.push(e.target);
      }
    }
  }
  return seen;
}

/** A branch is labelled on the canvas; a plain step's single `next` is not. */
export function isLabelled(handle: string | null): boolean {
  return handle !== null && handle !== 'next';
}

/** The edge leaving a step from one output - for a plain step, its single edge. */
export function edgeFrom(id: string, handle: string, graph: Graph): AutomationEdge | null {
  return (
    graph.edges.find(
      (e) =>
        e.source === id &&
        (handle === 'next'
          ? !e.sourceHandle || e.sourceHandle === 'next'
          : e.sourceHandle === handle),
    ) ?? null
  );
}

/** Outputs nothing is attached to yet - each is a "+" on the canvas. */
export function freeHandles(node: AutomationNode, graph: Graph): readonly string[] {
  return outputsOf(node, graph).filter((h) => edgeFrom(node.id, h, graph) === null);
}

/** What a new step starts with - enough for its inspector, not enough to go live. */
export function defaultData(type: string, newId: () => string): Record<string, unknown> {
  switch (type) {
    case 'send_message_text':
      return { text: '' };
    case 'send_buttons':
      return { text: '', buttons: [{ id: newId(), title: '' }] };
    case 'send_list':
      return { text: '', buttonText: '', options: [{ id: newId(), title: '' }] };
    case 'send_message_file':
      return { url: '', filename: '', caption: '' };
    case 'wait':
      return { durationMs: 60 * 60 * 1000 };
    case 'wait_for_reply':
      return { timeoutMs: 30 * 60 * 1000 };
    case 'ab_split':
      return { percentA: 50 };
    case 'language':
      return { languages: ['he', 'en'] };
    case 'assign':
      return { to: 'team' };
    case 'hand_to_ai':
      // Who gets a hand-over is said on the step, always (Omer, 29.11): the team by default.
      return { aiAgentId: '', handover: { assign: { kind: 'none' } } };
    case 'continue_on_whatsapp':
      // As the widget's own hand-off: the number a collect step saved into {{phone}}.
      return { mode: 'phone', phoneVariable: 'phone' };
    case 'ai_generate':
      // Sends by default; the employee who writes it is the author's to choose.
      return { prompt: '', aiAgentId: '', send: true };
    case 'send_message_template':
      return { templateId: '', variables: {} };
    case 'send_comment_reply':
      return { mode: 'text', text: '' };
    default:
      return {};
  }
}

/** A new step after `after`, from one of its outputs. */
export function insertAfter(
  graph: Graph,
  after: string,
  handle: string,
  type: string,
  newId: () => string,
): { readonly graph: Graph; readonly id: string } {
  const id = newId();
  const node: AutomationNode = {
    id,
    type,
    position: { x: 0, y: 0 },
    data: defaultData(type, newId),
  };
  const edge: AutomationEdge = {
    id: newId(),
    source: after,
    target: id,
    sourceHandle: handle === 'next' ? null : handle,
  };
  return { graph: { ...graph, nodes: [...graph.nodes, node], edges: [...graph.edges, edge] }, id };
}

/**
 * Remove a step. A plain step with one way on is spliced out (what came
 * before now leads to what came after); a branching or final one takes
 * everything only reachable through it - said before it happens.
 */
export function removeStep(graph: Graph, id: string): Graph {
  const node = graph.nodes.find((n) => n.id === id);
  if (!node || node.type === TRIGGER_NODE) return graph;
  const out = graph.edges.filter((e) => e.source === id);
  const into = graph.edges.filter((e) => e.target === id);
  if (outputsOf(node, graph).length === 1 && out.length === 1) {
    const next = out[0]!.target;
    return {
      ...graph,
      nodes: graph.nodes.filter((n) => n.id !== id),
      edges: graph.edges
        .filter((e) => e.source !== id && e.target !== id)
        .concat(into.map((e) => ({ ...e, target: next }))),
    };
  }
  const gone = new Set(onlyThrough(graph, id));
  return {
    ...graph,
    nodes: graph.nodes.filter((n) => !gone.has(n.id)),
    edges: graph.edges.filter((e) => !gone.has(e.source) && !gone.has(e.target)),
  };
}

/**
 * Remove several steps (09d's selection, Delete): each by `removeStep`'s own
 * rules, in turn - a step already gone with an earlier one is skipped, and
 * the trigger is never removed.
 */
export function removeSteps(graph: Graph, ids: readonly string[]): Graph {
  return ids.reduce(
    (now, id) => (now.nodes.some((n) => n.id === id) ? removeStep(now, id) : now),
    graph,
  );
}

/**
 * Duplicate a step that has one way on: the copy goes right after it, with
 * the same settings, and leads where the original led. A branching step
 * (which branch would the copy take?), a final one (nothing comes after it)
 * and the trigger are not duplicated - `null`.
 */
export function duplicateStep(
  graph: Graph,
  id: string,
  newId: () => string,
): { readonly graph: Graph; readonly id: string } | null {
  const node = graph.nodes.find((n) => n.id === id);
  if (!node || node.type === TRIGGER_NODE) return null;
  const outputs = outputsOf(node, graph);
  if (outputs.length !== 1 || outputs[0] !== 'next') return null;
  const copy: AutomationNode = {
    ...node,
    id: newId(),
    data: structuredClone(node.data),
  };
  return {
    id: copy.id,
    graph: {
      ...graph,
      nodes: [...graph.nodes, copy],
      edges: [
        // What the original led to, the copy leads to now.
        ...graph.edges.map((e) => (e.source === id ? { ...e, source: copy.id } : e)),
        { id: newId(), source: id, target: copy.id, sourceHandle: null },
      ],
    },
  };
}

/** The step and everything reachable only through it. */
export function onlyThrough(graph: Graph, id: string): readonly string[] {
  const trigger = graph.nodes.find((n) => n.type === TRIGGER_NODE);
  const reach = (start: string | undefined, blocked: string | null) => {
    const seen = new Set<string>();
    const stack = start ? [start] : [];
    while (stack.length > 0) {
      const at = stack.pop()!;
      if (at === blocked || seen.has(at)) continue;
      seen.add(at);
      for (const e of graph.edges) if (e.source === at) stack.push(e.target);
    }
    return seen;
  };
  const without = reach(trigger?.id, id);
  return graph.nodes.map((n) => n.id).filter((n) => !without.has(n));
}

export const NODE_W = 260;
export const ROW_H = 168;
/** A card's height when the layout assumes one; the room under it is ROW_H minus this. */
export const ROW_CARD_H = 112;
const GAP = 34;

export interface Placed {
  readonly x: number;
  readonly y: number;
}

/**
 * A tidy top-down layout: the trigger on top, each step under the one that
 * reaches it first, siblings side by side in output order, a parent centred
 * over its children. Positions stored on the nodes are not used - the
 * canvas draws the graph, not where someone once dragged it.
 */
/**
 * Another canvas's own exits and first node (the skill flow editor, item B):
 * the layout is the same, only what a node's exits are and where it starts.
 */
export interface CanvasRules {
  readonly outputsOf?: (node: AutomationNode, graph: Graph) => readonly string[];
  readonly start?: string;
  /**
   * ★★ A step's drawn height - its card AND the "+" chips of its free
   * branches - when measured (dev 14.12: the judge's six branch chips ran
   * three rows deep into the next step, whose line label hid one of them).
   * A row is then as tall as its tallest step plus the usual room below;
   * never shorter than ROW_H, so a canvas of plain steps is unchanged.
   */
  readonly heightOf?: (id: string) => number | undefined;
}

export function layout(
  graph: Graph,
  rules: CanvasRules = {},
): {
  readonly at: ReadonlyMap<string, Placed>;
  readonly width: number;
  readonly height: number;
} {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const exits = rules.outputsOf ?? outputsOf;
  const startType = rules.start ?? TRIGGER_NODE;
  const trigger = graph.nodes.find((n) => n.type === startType) ?? graph.nodes[0];
  const children = new Map<string, string[]>();
  const placed = new Set<string>();
  const order = (node: AutomationNode) => {
    const handles = exits(node, graph);
    return graph.edges
      .filter((e) => e.source === node.id)
      .sort(
        (a, b) =>
          handles.indexOf(a.sourceHandle ?? 'next') - handles.indexOf(b.sourceHandle ?? 'next'),
      )
      .map((e) => e.target);
  };
  // The spanning tree, breadth first: a step joined twice sits under its first parent.
  const queue = trigger ? [trigger.id] : [];
  if (trigger) placed.add(trigger.id);
  while (queue.length > 0) {
    const id = queue.shift()!;
    const node = byId.get(id);
    if (!node) continue;
    /*
     * ★★ Each step once, however many lines reach it (F2: every branch of an
     * inserted step runs to the old next one). Listed twice, the step was
     * visited twice: the second visit found its own children already placed
     * and replaced them with none, so they were never drawn (dev, 6c4b5459:
     * a menu inserted above opening hours hid the AI step under it).
     */
    const kids = [...new Set(order(node))].filter((k) => byId.has(k) && !placed.has(k));
    kids.forEach((k) => placed.add(k));
    children.set(id, kids);
    queue.push(...kids);
  }
  // Steps nothing reaches still show - in a row of their own, at the bottom.
  const loose = graph.nodes.filter((n) => !placed.has(n.id)).map((n) => n.id);

  const at = new Map<string, Placed>();
  let slot = 0;
  let deepest = 0;
  const place = (id: string, depth: number): number => {
    deepest = Math.max(deepest, depth);
    const kids = children.get(id) ?? [];
    let x: number;
    if (kids.length === 0) {
      x = slot * (NODE_W + GAP);
      slot += 1;
    } else {
      const xs = kids.map((k) => place(k, depth + 1));
      x = (xs[0]! + xs[xs.length - 1]!) / 2;
    }
    at.set(id, { x, y: depth });
    return x;
  };
  if (trigger) place(trigger.id, 0);
  loose.forEach((id, i) => at.set(id, { x: i * (NODE_W + GAP), y: deepest + 1 }));
  const columns = Math.max(slot, loose.length, 1);
  const rows = deepest + 1 + (loose.length > 0 ? 1 : 0);
  // Each row as tall as its tallest drawn step (see `heightOf`), then depths become tops.
  const rowH = Array.from({ length: rows }, () => ROW_H);
  for (const [id, { y: row }] of at) {
    const drawn = rules.heightOf?.(id);
    if (drawn && drawn > 0) rowH[row] = Math.max(rowH[row]!, drawn + (ROW_H - ROW_CARD_H));
  }
  const tops = rowH.map((_, row) => rowH.slice(0, row).reduce((sum, h) => sum + h, 0));
  for (const [id, place] of at) at.set(id, { x: place.x, y: tops[place.y]! });
  return {
    at,
    width: columns * (NODE_W + GAP) - GAP,
    height: rowH.reduce((sum, h) => sum + h, 0),
  };
}

/** How far apart, sideways, the lines of one step's branches to the same next step bow. */
export const FAN = 150;

/**
 * ★★ Branches that run to the same next step are drawn as separate lines.
 *
 * F2 connects every branch of an inserted step to the old next step, so
 * "open" and "closed" share both ends: drawn alike they were one line with
 * the labels stacked, and the owner could not see that each branch answers
 * (dev, 6c4b5459). Each line of such a group bows sideways by its own
 * offset, in the step's own branch order; a line alone keeps 0.
 */
export function fanOf(graph: Graph, rules: CanvasRules = {}): ReadonlyMap<AutomationEdge, number> {
  const exits = rules.outputsOf ?? outputsOf;
  const groups = new Map<string, AutomationEdge[]>();
  for (const edge of graph.edges) {
    const key = `${edge.source}\u0000${edge.target}`;
    groups.set(key, [...(groups.get(key) ?? []), edge]);
  }
  const offsets = new Map<AutomationEdge, number>();
  for (const group of groups.values()) {
    const node = graph.nodes.find((n) => n.id === group[0]!.source);
    const handles = node ? exits(node, graph) : [];
    const rank = (e: AutomationEdge) => {
      const i = handles.indexOf(e.sourceHandle ?? 'next');
      return i === -1 ? handles.length : i;
    };
    const sorted = [...group].sort((a, b) => rank(a) - rank(b));
    sorted.forEach((edge, i) => offsets.set(edge, (i - (sorted.length - 1) / 2) * FAN));
  }
  return offsets;
}

/** A line's path: down from the source, bowed sideways by `bow`, into the target's top. */
export function linePath(x1: number, y1: number, x2: number, y2: number, bow: number): string {
  const mid = (y1 + y2) / 2;
  return `M ${x1} ${y1} C ${x1 + bow} ${mid}, ${x2 + bow} ${mid}, ${x2} ${y2}`;
}

/** The point at `t` (0 at the source, 1 at the target) on that path. */
export function linePoint(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  bow: number,
  t: number,
): { readonly x: number; readonly y: number } {
  const mid = (y1 + y2) / 2;
  const u = 1 - t;
  const a = u * u * u;
  const b = 3 * u * u * t;
  const c = 3 * u * t * t;
  const d = t * t * t;
  return {
    x: a * x1 + b * (x1 + bow) + c * (x2 + bow) + d * x2,
    y: a * y1 + (b + c) * mid + d * y2,
  };
}

/**
 * A file step's name. The executor reads `filename`; drafts saved before
 * 2026-10-14 wrote `fileName` (Backend accepts both) - read either, write
 * only `filename`.
 */
export function fileNameOf(data: Readonly<Record<string, unknown>>): string {
  const name = typeof data.filename === 'string' ? data.filename : data.fileName;
  return typeof name === 'string' ? name : '';
}

/** The step pairs that must stay together: buttons or a list, then the wait that reads them. */
const ASKS = new Set(['send_buttons', 'send_list']);

/** What a step's settings carry over to its new type, where the new type has them. */
const CARRIED = ['text', 'url', 'caption', 'filename', 'buttonText'] as const;

/** Why a step cannot become another type, or `null` when it can. */
export type ChangeRefusal =
  'trigger' | 'same' | 'reply_pair' | 'terminal_has_next' | 'branches_lost' | null;

/**
 * ★★ AU8 (Omer, 2026-10-14): change a step's type - message to file, and so
 * on - keeping its place: its id, what leads to it and where it leads.
 * Refused, with why (Backend's list):
 *   reply_pair         buttons or a list with a wait for their reply right
 *                      after: the wait reads their options
 *   terminal_has_next  to a final step (hand to AI, a skill, close) while
 *                      something follows it
 *   branches_lost      a way on the new type does not have (a condition's
 *                      true/false to a plain step) - those steps would hang
 * Required fields left empty are not refused: the card says "To fill in" and
 * the route will not go live, as for any new step.
 */
export function changeRefusal(graph: Graph, id: string, type: string): ChangeRefusal {
  const node = graph.nodes.find((n) => n.id === id);
  if (!node || node.type === TRIGGER_NODE || type === TRIGGER_NODE) return 'trigger';
  if (node.type === type) return 'same';
  const out = graph.edges.filter((e) => e.source === id);
  if (ASKS.has(node.type)) {
    const reads = out.some(
      (e) => graph.nodes.find((n) => n.id === e.target)?.type === 'wait_for_reply',
    );
    if (reads) return 'reply_pair';
  }
  if (TERMINAL.has(type) && out.length > 0) return 'terminal_has_next';
  const changed = { ...node, type, data: changedData(node, type) };
  const next = {
    ...graph,
    nodes: graph.nodes.map((n) => (n.id === id ? changed : n)),
    edges: graph.edges,
  };
  const offers = outputsOf(changed, next);
  const lost = out.some((e) => !offers.includes(e.sourceHandle ?? 'next'));
  return lost ? 'branches_lost' : null;
}

function changedData(node: AutomationNode, type: string): Record<string, unknown> {
  const fresh = defaultData(type, () => crypto.randomUUID());
  const kept = Object.fromEntries(
    CARRIED.filter((k) => k in fresh && node.data[k] !== undefined).map((k) => [k, node.data[k]]),
  );
  return { ...fresh, ...kept };
}

/** The graph with the step's type changed, or `null` when it may not be (`changeRefusal`). */
export function changeType(graph: Graph, id: string, type: string): Graph | null {
  if (changeRefusal(graph, id, type) !== null) return null;
  return {
    ...graph,
    nodes: graph.nodes.map((n) => (n.id === id ? { ...n, type, data: changedData(n, type) } : n)),
    edges: graph.edges,
  };
}

/** Steps reachable from the trigger without passing a wait for reply (the route's `beforeFirstWait`). */
export function beforeFirstWait(graph: Graph): ReadonlySet<string> {
  const start = graph.nodes.find((n) => n.type === TRIGGER_NODE);
  const seen = new Set<string>();
  const stack = start ? [start.id] : [];
  while (stack.length > 0) {
    const at = stack.pop()!;
    if (seen.has(at)) continue;
    seen.add(at);
    if (graph.nodes.find((n) => n.id === at)?.type === 'wait_for_reply') continue;
    for (const e of graph.edges) if (e.source === at) stack.push(e.target);
  }
  return seen;
}

/** Why a step of this type cannot go on this line, or `null` when it can. */
export type InsertRefusal = 'reply_pair' | 'terminal' | 'branching' | 'comment_unsafe' | null;

/**
 * ★★ AU9 (Omer, 2026-10-14): a step on a line, between two steps. Ids are
 * kept: the line keeps its id and its branch (`sourceHandle` - "unreachable"
 * included) and now leads to the new step, which leads on to where it went.
 * Refused, with why (Backend's rules):
 *   reply_pair      between buttons or a list and the wait that reads them
 *   terminal        a final step - nothing could follow it, and something does
 *   branching       a step with no way on at all
 *   comment_unsafe  in a comment automation, before its first wait for
 *                   reply, only what the catalogue calls comment-safe
 *
 * ★★ A STEP WITH BRANCHES GOES ON A LINE TOO (F2, Omer, 2026-11-09): EVERY
 *   branch it offers leads to what the line led to - after buttons, each
 *   button, a typed reply and the timeout. Before, a menu or a condition
 *   could never go before the setup route's "Hand to AI employee": its only
 *   line was taken, and a branching step was refused on a line.
 *
 *   ⚠ NOT "the first branch, the rest empty" (the first version): an
 *     unconnected branch on a live route halts the run ("no_branch") and
 *     nobody answers the customer (Backend, 2026-11-09). Every branch keeps
 *     reaching who answered before; the owner re-points the ones they want.
 */
export function insertRefusal(
  graph: Graph,
  edge: AutomationEdge,
  type: string,
  comments: { readonly automation: boolean; readonly safe: (type: string) => boolean },
): InsertRefusal {
  const source = graph.nodes.find((n) => n.id === edge.source);
  const target = graph.nodes.find((n) => n.id === edge.target);
  if (!source || !target) return 'branching';
  if (ASKS.has(source.type) && target.type === 'wait_for_reply') return 'reply_pair';
  if (TERMINAL.has(type)) return 'terminal';
  if (insertedOutputs(graph, edge, type).length === 0) return 'branching';
  if (
    comments.automation &&
    source.type !== 'wait_for_reply' &&
    beforeFirstWait(graph).has(source.id) &&
    !comments.safe(type)
  ) {
    return 'comment_unsafe';
  }
  return null;
}

/**
 * The outputs a step of `type` would offer once on `edge`: probed WITH its
 * incoming line, because a wait for reply reads its branches from the step
 * before it - after buttons, "btn:<id>" first.
 */
function insertedOutputs(graph: Graph, edge: AutomationEdge, type: string): readonly string[] {
  const probe: AutomationNode = {
    id: '\u0000',
    type,
    position: { x: 0, y: 0 },
    data: defaultData(type, () => 'x'),
  };
  return outputsOf(probe, {
    ...graph,
    nodes: [...graph.nodes, probe],
    edges: [
      ...graph.edges,
      { id: '\u0000e', source: edge.source, target: probe.id, sourceHandle: null },
    ],
  });
}

/** The graph with a new step on `edge`, or `null` when it may not go there (`insertRefusal`). */
export function insertBetween(
  graph: Graph,
  edge: AutomationEdge,
  type: string,
  newId: () => string,
  comments: { readonly automation: boolean; readonly safe: (type: string) => boolean },
): { readonly graph: Graph; readonly id: string } | null {
  if (insertRefusal(graph, edge, type, comments) !== null) return null;
  const id = newId();
  const node: AutomationNode = {
    id,
    type,
    position: { x: 0, y: 0 },
    data: defaultData(type, newId),
  };
  const lines = graph.edges.map((e) => (e === edge ? { ...e, target: id } : e));
  // Every branch the step offers in place (`btn:<id>`, reply, timeout after
  // buttons). A plain step keeps its one line: its `next` - never the cart's
  // extra "unreachable" exit, which stays the author's to place.
  const offered = outputsOf(node, { ...graph, nodes: [...graph.nodes, node], edges: lines });
  const outs = offered.includes('next') ? ['next'] : offered;
  return {
    id,
    graph: {
      ...graph,
      nodes: [...graph.nodes, node],
      edges: [
        ...lines,
        ...outs.map((handle) => ({
          id: newId(),
          source: id,
          target: edge.target,
          sourceHandle: handle === 'next' ? null : handle,
        })),
      ],
    },
  };
}

/**
 * ★ AU6 (Omer, 2026-10-14): where a step from the library goes when no step
 * is chosen - after the deepest step that still has a free way out (the
 * lowest on the canvas; the first of a row), on its first free output.
 * Nothing free anywhere: null, and the library says so.
 */
export function appendTarget(
  graph: Graph,
): { readonly id: string; readonly handle: string } | null {
  const { at } = layout(graph);
  let best: { id: string; handle: string; x: number; y: number } | null = null;
  for (const node of graph.nodes) {
    const free = freeHandles(node, graph);
    const place = at.get(node.id);
    if (free.length === 0 || !place) continue;
    if (best === null || place.y > best.y || (place.y === best.y && place.x < best.x)) {
      best = { id: node.id, handle: free[0]!, x: place.x, y: place.y };
    }
  }
  return best ? { id: best.id, handle: best.handle } : null;
}

/**
 * The steps as they are saved: a comment reply's empty wordings dropped
 * (Backend c257ef2d7 never sends them; a box opened and left empty is not a
 * wording), and no `textVariants` at all when none is left.
 */
export function nodesForSave(nodes: readonly AutomationNode[]): AutomationNode[] {
  return nodes.map((n) => {
    const v = (n.data as { textVariants?: unknown }).textVariants;
    if (n.type !== 'send_comment_reply' || !Array.isArray(v)) return n;
    const kept = v.filter((x): x is string => typeof x === 'string' && x.trim() !== '');
    const { textVariants: _dropped, ...rest } = n.data as Record<string, unknown>;
    return { ...n, data: kept.length > 0 ? { ...rest, textVariants: kept } : rest };
  });
}

