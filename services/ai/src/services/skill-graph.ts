/**
 * A skill as a flow of intents (phase 1, 2026-12-10): the graph the skill editor draws, its validation, the
 * conversion of a linear skill into a graph, and its compilation into the steps the turn already understands.
 *
 * Phase 1 is a GUIDED run: the graph is compiled into the existing `# Active Skill` block (steps in order, each
 * exit written as "if ... go to step N"), and each node's state comes from real ToolExecutionRequest rows and the
 * run's own trace, never from the model's claim. There is no step engine here (phase 2): branches are guidance.
 *
 * Node types (the automation canvas's node/edge form):
 *   skill_start   the fixed first node
 *   intent        { integration: slug|null, instruction, extract: [{key,label}], conditions: [{id,text}] }
 *                 exits: found, not_found, cond:<id>. Its tools are the integration's tools the employee may use
 *                 (stored as "<slug>.*", resolved against the employee's surface at run time)
 *   ask_customer  { question, fills: [extract keys] }       exit: answered
 *   approval      { what, overAmount|null }                  exits: approved, rejected
 *   message       { text } with {{key}} chips                exit: next
 *   handover      { note }                                   terminal
 *   end           { outcome: resolved | not_resolved }       terminal
 *
 * Pure: no I/O. Plan: research notes 2026-12-08 section 3, docs/product/ai-studio-skills-automations.md.
 */
import type { SkillStepDef } from "./skill-runtime.service";

export const SKILL_GRAPH_LIMITS = { steps: 20, text: 2000, extract: 10, conditions: 6, fills: 10 } as const;

export const GRAPH_NODE_TYPES = ["skill_start", "intent", "ask_customer", "approval", "message", "handover", "end"] as const;
export type GraphNodeType = (typeof GRAPH_NODE_TYPES)[number];

export interface GraphNode { id: string; type: GraphNodeType; position: { x: number; y: number }; data: Record<string, any> }
export interface GraphEdge { id?: string; source: string; target: string; sourceHandle: string }
export interface SkillGraph { nodes: GraphNode[]; edges: GraphEdge[]; /** The skill version the graph first took effect at. */ sinceVersion?: number }

export interface GraphIssue { severity: "error" | "warning"; code: string; nodeId: string | null; message: string }

const ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
const KEY_RE = /^[a-z0-9_]{1,60}$/;
const SLUG_RE = /^[a-z0-9_]{1,60}$/;
const str = (v: unknown, max: number): string => (typeof v === "string" ? v.trim().slice(0, max) : "");
const keyOf = (v: unknown): string => (typeof v === "string" ? v.trim().toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 60) : "");

/** The exits a node of this type has, in display order. */
export function exitsOf(node: Pick<GraphNode, "type" | "data">): string[] {
  switch (node.type) {
    case "skill_start": return ["next"];
    case "intent": return ["found", "not_found", ...((node.data?.conditions ?? []) as Array<{ id: string }>).map((c) => `cond:${c.id}`)];
    case "ask_customer": return ["answered"];
    case "approval": return ["approved", "rejected"];
    case "message": return ["next"];
    default: return [];
  }
}

export const isTerminal = (t: GraphNodeType) => t === "handover" || t === "end";

/** Clean one node's data to its type's shape. Unknown fields are dropped. */
function cleanData(type: GraphNodeType, d: any, nodeId = "n"): Record<string, any> {
  const x = d && typeof d === "object" ? d : {};
  switch (type) {
    case "intent": {
      const integration = typeof x.integration === "string" && SLUG_RE.test(x.integration) ? x.integration : null;
      const seen = new Set<string>();
      const extract = (Array.isArray(x.extract) ? x.extract : [])
        // A label in Hebrew (or any script) has no latin key of its own (2026-12-11, Frontend): the key is the one
        // sent, else the label's, else one made from the step's id and position, so the field is never dropped.
        .map((e: any, i: number) => ({ key: keyOf(e?.key) || keyOf(e?.label) || `${keyOf(nodeId) || "n"}_f${i + 1}`.slice(0, 60), label: str(e?.label, 120) }))
        .filter((e: any) => e.key && !seen.has(e.key) && seen.add(e.key))
        .map((e: any) => ({ key: e.key, label: e.label || e.key }))
        .slice(0, SKILL_GRAPH_LIMITS.extract);
      const cseen = new Set<string>();
      const conditions = (Array.isArray(x.conditions) ? x.conditions : [])
        .map((c: any, i: number) => ({ id: typeof c?.id === "string" && ID_RE.test(c.id) ? c.id : `c${i + 1}`, text: str(c?.text, 300) }))
        .filter((c: any) => !cseen.has(c.id) && cseen.add(c.id))
        .slice(0, SKILL_GRAPH_LIMITS.conditions);
      return { integration, instruction: str(x.instruction, SKILL_GRAPH_LIMITS.text), extract, conditions };
    }
    case "ask_customer":
      return {
        question: str(x.question, 500),
        fills: [...new Set((Array.isArray(x.fills) ? x.fills : []).map(keyOf).filter(Boolean))].slice(0, SKILL_GRAPH_LIMITS.fills),
      };
    case "approval": {
      const a = x.overAmount;
      return { what: str(x.what, 500), overAmount: typeof a === "number" && Number.isFinite(a) && a > 0 ? a : null };
    }
    case "message": return { text: str(x.text, SKILL_GRAPH_LIMITS.text) };
    case "handover": return { note: str(x.note, 500) };
    case "end": return { outcome: x.outcome === "not_resolved" ? "not_resolved" : "resolved" };
    default: return {};
  }
}

/**
 * Shape-normalise a graph the editor sent. Structural problems that make it unusable throw a list of issues;
 * everything a person should fix but that still has a meaning is left to validateSkillGraph.
 */
export function normalizeSkillGraph(raw: unknown): { graph: SkillGraph | null; issues: GraphIssue[] } {
  const issues: GraphIssue[] = [];
  const g: any = raw && typeof raw === "object" ? raw : null;
  if (!g || !Array.isArray(g.nodes) || !Array.isArray(g.edges)) {
    return { graph: null, issues: [{ severity: "error", code: "graph_invalid", nodeId: null, message: "The flow must have nodes and edges." }] };
  }
  const nodes: GraphNode[] = [];
  const ids = new Set<string>();
  for (const n of g.nodes) {
    const id = typeof n?.id === "string" && ID_RE.test(n.id) ? n.id : null;
    const type = (GRAPH_NODE_TYPES as readonly string[]).includes(n?.type) ? (n.type as GraphNodeType) : null;
    if (!id || !type) { issues.push({ severity: "error", code: "node_invalid", nodeId: typeof n?.id === "string" ? n.id.slice(0, 40) : null, message: "A step has no valid id or type." }); continue; }
    if (ids.has(id)) { issues.push({ severity: "error", code: "node_duplicate", nodeId: id, message: "Two steps share one id." }); continue; }
    ids.add(id);
    const px = Number(n?.position?.x), py = Number(n?.position?.y);
    nodes.push({ id, type, position: { x: Number.isFinite(px) ? px : 0, y: Number.isFinite(py) ? py : 0 }, data: cleanData(type, n?.data, id) });
  }
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const edges: GraphEdge[] = [];
  const outSeen = new Set<string>();
  for (const e of g.edges) {
    const source = String(e?.source ?? ""), target = String(e?.target ?? "");
    const handle = String(e?.sourceHandle ?? "next");
    const from = byId.get(source);
    if (!from || !byId.has(target)) { issues.push({ severity: "error", code: "edge_invalid", nodeId: from ? source : null, message: "A connection points at a step that does not exist." }); continue; }
    if (!exitsOf(from).includes(handle)) { issues.push({ severity: "error", code: "edge_invalid", nodeId: source, message: "A connection leaves from an exit this step does not have." }); continue; }
    if (outSeen.has(`${source}|${handle}`)) { issues.push({ severity: "error", code: "edge_duplicate", nodeId: source, message: "One exit is connected twice." }); continue; }
    if (target === source) { issues.push({ severity: "error", code: "edge_invalid", nodeId: source, message: "A step cannot lead to itself." }); continue; }
    outSeen.add(`${source}|${handle}`);
    edges.push({ ...(typeof e?.id === "string" ? { id: e.id.slice(0, 80) } : {}), source, target, sourceHandle: handle });
  }
  const starts = nodes.filter((n) => n.type === "skill_start");
  if (starts.length !== 1) issues.push({ severity: "error", code: "start_missing", nodeId: null, message: "The flow needs exactly one start." });
  return { graph: { nodes, edges }, issues };
}

/** Nodes in run order: from the start, depth first, each exit in display order. Unreachable nodes are not listed. */
export function orderedNodes(graph: SkillGraph): GraphNode[] {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const start = graph.nodes.find((n) => n.type === "skill_start");
  if (!start) return [];
  const out: GraphNode[] = [];
  const seen = new Set<string>();
  const visit = (n: GraphNode) => {
    if (seen.has(n.id)) return;
    seen.add(n.id);
    out.push(n);
    for (const h of exitsOf(n)) {
      const e = graph.edges.find((x) => x.source === n.id && x.sourceHandle === h);
      const t = e ? byId.get(e.target) : undefined;
      if (t) visit(t);
    }
  };
  visit(start);
  return out;
}

const CHIP = /\{\{\s*([a-z0-9_]{1,60})\s*\}\}/g;

/**
 * The editor's check: errors block a save, warnings do not.
 * `connectedIntegrations`: the provider slugs this tenant has connected (null = not checked).
 * `requiredInfoKeys`: the skill's own requiredInfo keys, which count as a source for {{key}} and fills.
 */
export function validateSkillGraph(graph: SkillGraph, opts: { connectedIntegrations?: string[] | null; requiredInfoKeys?: string[] } = {}): { errors: GraphIssue[]; warnings: GraphIssue[] } {
  const errors: GraphIssue[] = [];
  const warnings: GraphIssue[] = [];
  const steps = graph.nodes.filter((n) => n.type !== "skill_start");
  if (steps.length > SKILL_GRAPH_LIMITS.steps) errors.push({ severity: "error", code: "too_many_steps", nodeId: null, message: `At most ${SKILL_GRAPH_LIMITS.steps} steps.` });
  if (!steps.length) errors.push({ severity: "error", code: "no_steps", nodeId: null, message: "Add at least one step." });
  const reachable = new Set(orderedNodes(graph).map((n) => n.id));
  const keys = new Set<string>(opts.requiredInfoKeys ?? []);
  for (const n of graph.nodes) if (n.type === "intent") for (const e of n.data.extract ?? []) keys.add(e.key);
  for (const n of graph.nodes) if (n.type === "ask_customer") for (const k of n.data.fills ?? []) keys.add(k);
  const connected = opts.connectedIntegrations ? new Set(opts.connectedIntegrations) : null;

  for (const n of graph.nodes) {
    if (n.type !== "skill_start" && !reachable.has(n.id)) warnings.push({ severity: "warning", code: "unreachable_node", nodeId: n.id, message: "No path from the start reaches this step." });
    const exits = exitsOf(n);
    const wired = new Set(graph.edges.filter((e) => e.source === n.id).map((e) => e.sourceHandle));
    if (exits.length && !wired.size) {
      errors.push({ severity: "error", code: "exit_unconnected", nodeId: n.id, message: "This step leads nowhere: connect one of its exits." });
    } else {
      for (const h of exits) if (!wired.has(h)) warnings.push({ severity: "warning", code: "exit_unconnected", nodeId: n.id, message: `The "${h}" exit is not connected: there the employee hands over.` });
    }
    if (n.type === "intent") {
      if (!n.data.instruction) errors.push({ severity: "error", code: "instruction_missing", nodeId: n.id, message: "Say what to do in this step." });
      if (n.data.integration && connected && !connected.has(n.data.integration)) errors.push({ severity: "error", code: "integration_not_allowed", nodeId: n.id, message: "This system is not connected." });
      for (const c of n.data.conditions ?? []) if (!c.text) errors.push({ severity: "error", code: "condition_missing", nodeId: n.id, message: "A condition has no text." });
    }
    if (n.type === "ask_customer") {
      if (!n.data.question) errors.push({ severity: "error", code: "instruction_missing", nodeId: n.id, message: "Write the question to ask." });
    }
    if (n.type === "approval" && !n.data.what) errors.push({ severity: "error", code: "instruction_missing", nodeId: n.id, message: "Say what needs approval." });
    if (n.type === "message") {
      if (!n.data.text) errors.push({ severity: "error", code: "instruction_missing", nodeId: n.id, message: "Write the message." });
      for (const m of String(n.data.text ?? "").matchAll(CHIP)) {
        if (!keys.has(m[1])) errors.push({ severity: "error", code: "field_without_source", nodeId: n.id, message: `No step finds or asks for "${m[1]}".` });
      }
    }
  }
  return { errors, warnings };
}

// ─── A linear skill as a graph ─────────────────────────────────

const KIND_TO_TYPE: Record<string, GraphNodeType> = {
  find: "intent", check: "intent", change: "intent", document: "intent", message: "message", approval: "approval", handover: "handover",
};

/** The integration a linear step's tools belong to: the shared prefix of its dotted tools, when there is one. */
function integrationOfTools(tools: string[]): string | null {
  const slugs = new Set(tools.map((t) => (t.includes(".") ? t.split(".")[0] : t.startsWith("integration_") ? t.slice("integration_".length) : "")).filter(Boolean));
  return slugs.size === 1 ? [...slugs][0].toLowerCase().replace(/[^a-z0-9_]/g, "") || null : null;
}

/**
 * The graph for a skill saved as linear steps: start, then each step in order on its single exit, then an end.
 * A handover step ends the line. Nothing is written: the editor shows it, and the owner's save stores it.
 */
export function stepsToGraph(steps: SkillStepDef[]): SkillGraph {
  const nodes: GraphNode[] = [{ id: "start", type: "skill_start", position: { x: 0, y: 0 }, data: {} }];
  const edges: GraphEdge[] = [];
  let prev: { id: string; handle: string } | null = { id: "start", handle: "next" };
  let y = 0;
  const used = new Set(["start"]);
  for (const s of steps) {
    const type = KIND_TO_TYPE[s.kind] ?? "intent";
    let id = ID_RE.test(s.id) ? s.id : `s${nodes.length}`;
    while (used.has(id)) id = `${id}_`;
    used.add(id);
    y += 140;
    const guidance = [s.title, s.guidance].filter(Boolean).join(": ");
    const data =
      type === "intent" ? { integration: integrationOfTools(s.tools ?? []), instruction: guidance, extract: [], conditions: [] }
      : type === "message" ? { text: guidance }
      : type === "approval" ? { what: guidance, overAmount: s.approvalOverAmount ?? null }
      : { note: guidance };
    nodes.push({ id, type, position: { x: 0, y }, data });
    if (prev) edges.push({ source: prev.id, target: id, sourceHandle: prev.handle });
    prev = type === "handover" ? null : { id, handle: type === "intent" ? "found" : type === "approval" ? "approved" : "next" };
  }
  if (prev) {
    nodes.push({ id: "end", type: "end", position: { x: 0, y: y + 140 }, data: { outcome: "resolved" } });
    edges.push({ source: prev.id, target: "end", sourceHandle: prev.handle });
  }
  return { nodes, edges };
}

// ─── The graph compiled into the turn's steps ──────────────────

/** A compiled step: the turn's step, plus where its exits go (node ids). */
export interface CompiledStep extends SkillStepDef { nodeType: GraphNodeType; next: string[] }

const EXIT_WORDS: Record<string, string> = {
  found: "If it is found", not_found: "If it is not found", answered: "When the customer answers",
  approved: "If approved", rejected: "If rejected", next: "Then",
};

/**
 * The graph as steps in run order, each with its exits as plain guidance ("If it is not found: go to step 4 (...)").
 * An intent's tools are its integration's ("<slug>.*"), matched against the employee's surface by the runtime; an
 * intent with no integration uses no tool. Terminal nodes become a hand-over step or a closing line.
 */
export function compileGraph(graph: SkillGraph): CompiledStep[] {
  const steps = compileNodes(graph);
  // "Ask a person over X" tightens the tools of the intent that leads into the approval (approval is tighten-only:
  // skill-runtime skillApprovalReason reads approvalOverAmount on a step that has tools).
  for (const a of steps) {
    if (a.nodeType !== "approval" || !(typeof a.approvalOverAmount === "number" && a.approvalOverAmount > 0)) continue;
    for (const s of steps) {
      if (s.nodeType !== "intent" || !s.next.includes(a.id)) continue;
      s.approvalOverAmount = s.approvalOverAmount == null ? a.approvalOverAmount : Math.min(s.approvalOverAmount, a.approvalOverAmount);
    }
  }
  return steps;
}

function compileNodes(graph: SkillGraph): CompiledStep[] {
  const order = orderedNodes(graph).filter((n) => n.type !== "skill_start");
  const index = new Map(order.map((n, i) => [n.id, i + 1]));
  const titleOf = (n: GraphNode): string => {
    switch (n.type) {
      case "intent": return firstLine(n.data.instruction) || "Do this step";
      case "ask_customer": return `Ask the customer: ${firstLine(n.data.question)}`;
      case "approval": return `Ask a person to approve: ${firstLine(n.data.what)}`;
      case "message": return "Send the customer this message";
      case "handover": return "Hand over to a person";
      case "end": return n.data.outcome === "not_resolved" ? "End: the case is not resolved" : "End: the case is resolved";
      default: return "Step";
    }
  };
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  // Each field key with its label, so the model reads "{{מספר הזמנה}}", never a bare "{{f1}}" (2026-12-11, Frontend).
  const labels = new Map<string, string>();
  for (const x of graph.nodes) if (x.type === "intent") for (const e of x.data.extract ?? []) if (e?.key && e?.label) labels.set(e.key, e.label);
  const named = (text: unknown) => String(text ?? "").replace(CHIP, (m, k: string) => (labels.has(k) ? `{{${labels.get(k)}}}` : m));
  const labelOf = (k: string) => labels.get(k) ?? k;
  return order.map((n) => {
    const lines: string[] = [];
    if (n.type === "intent") {
      if (n.data.instruction) lines.push(named(n.data.instruction));
      if ((n.data.extract ?? []).length) lines.push(`Find: ${n.data.extract.map((e: any) => e.label).join(", ")}.`);
    }
    if (n.type === "ask_customer") {
      lines.push(`Ask: ${named(n.data.question)}`);
      if ((n.data.fills ?? []).length) lines.push(`It gives: ${n.data.fills.map(labelOf).join(", ")}.`);
    }
    if (n.type === "message") lines.push(`Message (fill each {{field}} from what you found): ${named(n.data.text)}`);
    if (n.type === "handover" && n.data.note) lines.push(`For the person: ${n.data.note}`);
    const next: string[] = [];
    for (const h of exitsOf(n)) {
      const e = graph.edges.find((x) => x.source === n.id && x.sourceHandle === h);
      const t = e ? byId.get(e.target) : undefined;
      const cond = h.startsWith("cond:") ? (n.data.conditions ?? []).find((c: any) => `cond:${c.id}` === h)?.text : null;
      const when = cond ? `If ${cond}` : EXIT_WORDS[h] ?? h;
      if (t && index.has(t.id)) { next.push(t.id); lines.push(`${when}: go to step ${index.get(t.id)} (${named(titleOf(t))}).`); }
      else if (exitsOf(n).length > 1 || h !== "next") lines.push(`${when}: hand over to a person.`);
    }
    const kind = n.type === "intent" ? "find" : n.type === "ask_customer" ? "message" : n.type;
    return {
      id: n.id,
      kind: kind === "end" ? "message" : kind,
      title: named(titleOf(n)),
      guidance: lines.join(" "),
      tools: n.type === "intent" && n.data.integration ? [`${n.data.integration}.*`] : [],
      approvalOverAmount: n.type === "approval" ? n.data.overAmount ?? null : null,
      elseNote: null,
      nodeType: n.type,
      next,
    };
  });
}

function firstLine(s: unknown): string {
  const t = String(s ?? "").split(/\n/)[0].trim();
  return t.length > 120 ? `${t.slice(0, 117)}...` : t;
}

// ─── Guided-run node states (for the run view) ─────────────────

export type NodeRunStatus = "done" | "current" | "waiting_customer" | "waiting_approval" | "failed" | "skipped" | "not_reached";

/**
 * Each node's status in a run, from the step states the runtime computed (real tool rows and the run's trace).
 * Walks from the start: a node that moved is on the path; at a fork, children whose branch shows no progress
 * while a sibling's does are skipped. The first node on the path that has not finished is the current one.
 */
export function graphNodeStatuses(
  steps: CompiledStep[],
  states: Map<string, string>,
  opts: { awaitingCustomer?: boolean } = {},
): Map<string, NodeRunStatus> {
  const byId = new Map(steps.map((s) => [s.id, s]));
  const moved = (id: string) => { const st = states.get(id); return !!st && st !== "todo" && st !== "unavailable"; };
  // Progress anywhere in a branch, never passing back through a step already on the path (a loop back to an
  // earlier step, "ask again then find again", is not progress of the branch).
  const progressed = (id: string, block: Set<string>): boolean => {
    const seen = new Set<string>(block);
    const go = (x: string): boolean => {
      if (seen.has(x)) return false;
      seen.add(x);
      const s = byId.get(x);
      return !!s && (moved(x) || s.next.some(go));
    };
    return go(id);
  };
  const out = new Map<string, NodeRunStatus>();
  for (const s of steps) out.set(s.id, "not_reached");
  let current: string | null = null;
  const walk = (id: string, seen: Set<string>) => {
    if (seen.has(id) || current) return;
    seen.add(id);
    const s = byId.get(id);
    if (!s) return;
    const st = states.get(id);
    const finished = st === "done" || (!s.tools?.length && s.next.some((n) => progressed(n, seen)));
    if (!finished) {
      current = id;
      out.set(id, st === "awaiting_approval" ? "waiting_approval" : st === "failed" || st === "denied" ? "failed"
        : s.nodeType === "ask_customer" && opts.awaitingCustomer ? "waiting_customer" : "current");
      return;
    }
    out.set(id, "done");
    const live = s.next.filter((n) => progressed(n, seen));
    if (live.length) {
      // What the taken branch can still reach is not skipped (a later step may lead there).
      const keep = new Set<string>();
      const reach = (x: string) => { if (keep.has(x)) return; keep.add(x); for (const y of byId.get(x)?.next ?? []) reach(y); };
      live.forEach(reach);
      for (const n of s.next) if (!live.includes(n)) markSkipped(n, keep);
    }
    // No branch moved yet: a single way on is followed; at a fork the model has not chosen, so nothing is current.
    for (const n of live.length ? live : s.next.length === 1 ? s.next : []) walk(n, seen);
  };
  const markSkipped = (id: string, keep: Set<string>, seen = new Set<string>()) => {
    if (keep.has(id) || seen.has(id) || out.get(id) !== "not_reached") return;
    seen.add(id);
    out.set(id, "skipped");
    for (const n of byId.get(id)?.next ?? []) markSkipped(n, keep, seen);
  };
  if (steps[0]) walk(steps[0].id, new Set());
  return out;
}

/** Is a graph run complete: the path reached a terminal end node, every node before it finished. */
export function graphRunComplete(steps: CompiledStep[], statuses: Map<string, NodeRunStatus>): boolean {
  const anyToolDone = steps.some((s) => (s.tools ?? []).length && statuses.get(s.id) === "done");
  const cur = steps.find((s) => { const st = statuses.get(s.id); return st && st !== "done" && st !== "skipped" && st !== "not_reached"; });
  return anyToolDone && !!cur && cur.nodeType === "end";
}
