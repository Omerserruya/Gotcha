/**
 * Skill flow editor, phase 1 (2026-12-10): the graph's shape and checks, a linear skill converted, the flow compiled
 * into the # Active Skill block, node states from real tool rows, and a run opened on the linear version that
 * finishes on it.
 */
import { describe, it, expect } from "vitest";
import {
  normalizeSkillGraph,
  validateSkillGraph,
  stepsToGraph,
  compileGraph,
  graphNodeStatuses,
  graphRunComplete,
  orderedNodes,
  type SkillGraph,
} from "../services/skill-graph";
import {
  decideSkillTurn,
  linearRunView,
  sameTool,
  skillProgress,
  renderActiveSkillBlock,
  skillApprovalReason,
  computeStepStates,
  type SkillCandidate,
} from "../services/skill-runtime.service";
import { skillForEditor } from "../services/business-skills.service";

const node = (id: string, type: string, data: any = {}) => ({ id, type, position: { x: 0, y: 0 }, data });
const edge = (source: string, target: string, sourceHandle: string) => ({ source, target, sourceHandle });

/** Find the order in the store; found: look up its status; not found: ask for the number; status: message; end. */
const FLOW: SkillGraph = {
  nodes: [
    node("start", "skill_start"),
    node("find", "intent", { integration: "woocommerce", instruction: "Find the customer's order by their phone", extract: [{ key: "order_number", label: "Order number" }], conditions: [{ id: "c1", text: "the order was cancelled" }] }),
    node("status", "intent", { integration: "monday", instruction: "Look up the order's status", extract: [{ key: "status", label: "Status" }] }),
    node("ask", "ask_customer", { question: "What is your order number?", fills: ["order_number"] }),
    node("tell", "message", { text: "Order {{order_number}}: {{status}}" }),
    node("refund", "approval", { what: "A refund", overAmount: 200 }),
    node("ho", "handover", { note: "Cancelled order" }),
    node("end", "end", { outcome: "resolved" }),
  ] as any,
  edges: [
    edge("start", "find", "next"),
    edge("find", "status", "found"),
    edge("find", "ask", "not_found"),
    edge("find", "refund", "cond:c1"),
    edge("ask", "find", "answered"),
    edge("status", "tell", "found"),
    edge("status", "ho", "not_found"),
    edge("tell", "end", "next"),
    edge("refund", "ho", "approved"),
    edge("refund", "ho", "rejected"),
  ],
};

const candidate = (over: Partial<SkillCandidate> = {}): SkillCandidate => ({
  id: "sk1", name: "Order status", situation: null, whenToUse: "where is my order", examples: [], exclusions: [],
  steps: [], rules: [], requiredInfo: [], version: 1, mode: "on", order: 0, ...over,
});

describe("shape and checks", () => {
  it("a good flow passes; its order follows the exits from the start", () => {
    const { graph, issues } = normalizeSkillGraph(FLOW);
    expect(issues).toEqual([]);
    const v = validateSkillGraph(graph!, { connectedIntegrations: ["woocommerce", "monday"] });
    expect(v.errors).toEqual([]);
    expect(orderedNodes(graph!).map((n) => n.id)).toEqual(["start", "find", "status", "tell", "end", "ho", "ask", "refund"]);
  });

  it("names every problem the editor draws", () => {
    const bad: any = {
      nodes: [
        node("start", "skill_start"),
        node("a", "intent", { integration: "hubspot", instruction: "" }),
        node("m", "message", { text: "Hi {{nobody}}" }),
        node("lost", "message", { text: "x" }),
        node("z", "end"),
      ],
      edges: [edge("start", "a", "next"), edge("a", "m", "found"), edge("m", "z", "next"), edge("lost", "z", "next")],
    };
    const { graph } = normalizeSkillGraph(bad);
    const v = validateSkillGraph(graph!, { connectedIntegrations: ["woocommerce"] });
    const codes = (xs: any[]) => xs.map((x) => `${x.code}:${x.nodeId}`);
    expect(codes(v.errors)).toEqual(expect.arrayContaining(["instruction_missing:a", "integration_not_allowed:a", "field_without_source:m"]));
    expect(codes(v.warnings)).toEqual(expect.arrayContaining(["exit_unconnected:a", "unreachable_node:lost"]));
  });

  it("a step that leads nowhere is an error; too many steps too; broken edges are refused at shape", () => {
    const g: any = { nodes: [node("start", "skill_start"), node("a", "message", { text: "x" })], edges: [edge("start", "a", "next")] };
    expect(validateSkillGraph(normalizeSkillGraph(g).graph!).errors.map((e) => e.code)).toContain("exit_unconnected");
    const many: any = { nodes: [node("start", "skill_start"), ...Array.from({ length: 21 }, (_, i) => node(`n${i}`, "end"))], edges: [edge("start", "n0", "next")] };
    expect(validateSkillGraph(normalizeSkillGraph(many).graph!).errors.map((e) => e.code)).toContain("too_many_steps");
    const broken: any = { nodes: [node("start", "skill_start"), node("a", "end")], edges: [edge("start", "a", "found"), edge("start", "ghost", "next")] };
    expect(normalizeSkillGraph(broken).issues.map((i) => i.code)).toEqual(["edge_invalid", "edge_invalid"]);
    expect(normalizeSkillGraph({ nodes: [node("a", "end")], edges: [] }).issues.map((i) => i.code)).toContain("start_missing");
  });
});

describe("a linear skill as a flow", () => {
  const steps = [
    { id: "s1", kind: "find", title: "Find the order", guidance: "by phone", tools: ["woocommerce.list_customer_orders"] },
    { id: "s2", kind: "approval", title: "Refund", tools: [], approvalOverAmount: 100 },
    { id: "s3", kind: "handover", title: "Pass it on", tools: [] },
  ];
  it("converts to a line: start, the steps, no end after a hand-over; the editor is told it was converted", () => {
    const g = stepsToGraph(steps as any);
    expect(g.nodes.map((n) => `${n.id}:${n.type}`)).toEqual(["start:skill_start", "s1:intent", "s2:approval", "s3:handover"]);
    expect(g.nodes[1].data).toMatchObject({ integration: "woocommerce", instruction: "Find the order: by phone" });
    expect(g.edges).toEqual([edge("start", "s1", "next"), edge("s1", "s2", "found"), edge("s2", "s3", "approved")]);
    const view = skillForEditor({ steps, graph: null });
    expect(view.converted).toBe(true);
    expect(view.limits).toEqual({ steps: 20 });
    expect(skillForEditor({ steps, graph: FLOW }).converted).toBe(false);
    expect(validateSkillGraph(g, { connectedIntegrations: ["woocommerce"] }).errors).toEqual([]);
  });
});

describe("the flow in the turn", () => {
  const steps = compileGraph(FLOW);

  it("compiles into steps with exits as guidance and the integration's tools", () => {
    expect(steps.map((s) => s.id)).toEqual(["find", "status", "tell", "end", "ho", "ask", "refund"]);
    expect(steps[0].tools).toEqual(["woocommerce.*"]);
    expect(steps[0].guidance).toContain("If it is not found: go to step 6 (Ask the customer: What is your order number?).");
    expect(steps[0].guidance).toContain("If the order was cancelled: go to step 7");
    // The approval's limit tightens the intent that leads into it.
    expect(steps[0].approvalOverAmount).toBe(200);
    const sk = candidate({ steps, flow: "graph" });
    expect(skillApprovalReason(sk, "woocommerce.create_refund", { amount: 250 })).toMatch(/over 200/);
    expect(skillApprovalReason(sk, "woocommerce.create_refund", { amount: 150 })).toBeNull();
  });

  it("an intent's tools are its integration's, matched on the surface", () => {
    expect(sameTool("monday.*", "monday.find_items")).toBe(true);
    expect(sameTool("monday.find_items", "monday.*")).toBe(true);
    expect(sameTool("monday.*", "mondayx.find_items")).toBe(false);
    expect(sameTool("integration.x", "integration_x")).toBe(true);
  });

  it("states come from tool rows: the found branch moved, the others are not this path", () => {
    const t = (tool: string, status: string, min: number) => ({ tool, status, proposedAt: new Date(Date.UTC(2026, 11, 10, 10, min)) });
    const reqs = [t("woocommerce.list_customer_orders", "completed", 1), t("monday.order_status", "completed", 2)];
    const sk = candidate({ steps, flow: "graph" });
    const p = skillProgress(sk, reqs, ["woocommerce.list_customer_orders", "monday.order_status"]);
    // The status read finished; whether it found the order is the model's to say (phase 1): no step is current yet.
    expect(p.current).toBeNull();
    // The hand-over stays possible (the status step's not-found exit); the other branches of the first step are not this path.
    expect([...p.skipped].sort()).toEqual(["ask", "refund"]);
    expect(p.complete).toBe(false);
    const block = renderActiveSkillBlock(sk, p.states, [], { current: p.current, skipped: p.skipped });
    expect(block).toContain("[not this path] Ask the customer");
    expect(block).toContain("[done] Look up the order's status");
    expect(block).toContain("(tools: the woocommerce tools)");
    // Only the first read moved: the next step on its way is current.
    const p1 = skillProgress(sk, [t("woocommerce.list_customer_orders", "completed", 1), t("monday.order_status", "proposed", 2)], []);
    expect(p1.current?.id).toBe("status");
  });

  it("a fork nobody chose yet has no current step; an approval waits; reaching the end completes", () => {
    const st = (pairs: Record<string, string>) => new Map(Object.entries(pairs));
    const s1 = graphNodeStatuses(steps, st({ find: "done" }));
    expect([...s1.values()].filter((v) => v === "current")).toEqual([]);
    const s2 = graphNodeStatuses(steps, st({ find: "done", refund: "awaiting_approval" }));
    expect(s2.get("refund")).toBe("waiting_approval");
    expect(s2.get("status")).toBe("skipped");
    // The status read is a fork too (found / not found): until the model's path shows, nothing is current.
    const s3 = graphNodeStatuses(steps, st({ find: "done", status: "done" }), { awaitingCustomer: true });
    expect(s3.get("tell")).toBe("not_reached");
    expect(graphRunComplete(steps, s3)).toBe(false);
    // On a line (no fork after the last read), the end comes next and the run is complete.
    const line: SkillGraph = {
      nodes: [node("start", "skill_start"), node("r", "intent", { integration: "monday", instruction: "Read it" }), node("e", "end")] as any,
      edges: [edge("start", "r", "next"), edge("r", "e", "found")],
    };
    const ls = compileGraph(line);
    const ended = graphNodeStatuses(ls, st({ r: "done" }));
    expect(ended.get("e")).toBe("current");
    expect(graphRunComplete(ls, ended)).toBe(true);
    expect(graphRunComplete(ls, graphNodeStatuses(ls, st({})))).toBe(false);
    const ask = graphNodeStatuses(steps, st({ find: "failed" }));
    expect(ask.get("find")).toBe("failed");
  });

  it("an ask-the-customer step waits for the customer", () => {
    const s = graphNodeStatuses(steps, new Map([["find", "done"], ["ask", "todo"]]), { awaitingCustomer: true });
    // No branch moved: nothing is current until the model's choice shows in a tool row.
    expect(s.get("ask")).toBe("not_reached");
    const linear: SkillGraph = {
      nodes: [node("start", "skill_start"), node("q", "ask_customer", { question: "Number?", fills: ["n"] }), node("e", "end")] as any,
      edges: [edge("start", "q", "next"), edge("q", "e", "answered")],
    };
    const ls = compileGraph(linear);
    expect(graphNodeStatuses(ls, new Map(), { awaitingCustomer: true }).get("q")).toBe("waiting_customer");
  });
});

describe("a run opened on the linear version finishes on it", () => {
  const legacy = [{ id: "s1", kind: "find", title: "Find", tools: ["woocommerce.list_customer_orders"] }];
  const flowSkill = candidate({ version: 5, flow: "graph", steps: compileGraph(FLOW), legacySteps: legacy as any, graphSince: 5 });
  const ctx = (run: any) => ({ candidates: [flowSkill], openRun: run, noSkillPolicy: "answer_from_knowledge" });
  const run = (v: number) => ({ id: "r1", skillId: "sk1", skillVersion: v, mode: "on" as const, currentStepId: "s1", missedTurns: 0, startedAt: new Date() });

  it("the version just before the flow keeps its run, on its linear steps", () => {
    const d = decideSkillTurn(ctx(run(4)), "sk1");
    expect(d.close).toBeNull();
    expect(d.active?.runId).toBe("r1");
    expect(d.active?.skill.steps).toEqual(legacy);
    expect(d.active?.skill.flow).toBe("steps");
    expect(linearRunView(flowSkill, { skillVersion: 4 })?.version).toBe(4);
    // Its step state is the linear rule's.
    const states = computeStepStates(d.active!.skill.steps, [{ tool: "woocommerce.list_customer_orders", status: "completed", proposedAt: new Date() }], []);
    expect(states[0].state).toBe("done");
  });

  it("an older version, or an edit of the flow, still ends the run as before", () => {
    expect(decideSkillTurn(ctx(run(3)), "sk1").close).toEqual({ runId: "r1", reason: "skill_changed" });
    const edited = candidate({ ...flowSkill, version: 6 });
    expect(decideSkillTurn({ candidates: [edited], openRun: run(5), noSkillPolicy: "answer_from_knowledge" }, "sk1").close).toEqual({ runId: "r1", reason: "skill_changed" });
    // A run on the current flow version continues on the flow.
    const same = decideSkillTurn(ctx(run(5)), "sk1");
    expect(same.active?.skill.flow).toBe("graph");
  });
});

describe("field keys and labels (2026-12-11)", () => {
  it("a label in Hebrew alone keeps its field: a key is made; the compiled text reads labels, never bare keys", () => {
    const g: any = {
      nodes: [
        node("start", "skill_start"),
        node("find", "intent", { integration: null, instruction: "Find {{f1}} by phone", extract: [{ key: "f1", label: "מספר הזמנה" }, { label: "סטטוס" }] }),
        node("ask", "ask_customer", { question: "What is {{f1}}?", fills: ["f1"] }),
        node("tell", "message", { text: "Order {{f1}}: {{find_f2}}" }),
        node("end", "end"),
      ],
      edges: [edge("start", "find", "next"), edge("find", "tell", "found"), edge("find", "ask", "not_found"), edge("ask", "find", "answered"), edge("tell", "end", "next")],
    };
    const { graph } = normalizeSkillGraph(g);
    expect(graph!.nodes[1].data.extract).toEqual([{ key: "f1", label: "מספר הזמנה" }, { key: "find_f2", label: "סטטוס" }]);
    expect(validateSkillGraph(graph!).errors).toEqual([]);
    const steps = compileGraph(graph!);
    const text = steps.map((x) => `${x.title} ${x.guidance}`).join("\n");
    expect(text).toContain("Find {{מספר הזמנה}} by phone");
    expect(text).toContain("Order {{מספר הזמנה}}: {{סטטוס}}");
    expect(text).toContain("It gives: מספר הזמנה.");
    expect(text).not.toMatch(/\{\{(f1|find_f2)\}\}/);
  });
});
