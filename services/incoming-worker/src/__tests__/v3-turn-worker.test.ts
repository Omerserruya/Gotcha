/**
 * Reply engine v3 turn worker (2026-11-23): fairness, one turn per conversation, coalescing by draining,
 * the cancel protocol, the outbox, handoffs and a dead turn's recovery. Redis is an in-memory double that
 * runs the same scripts' semantics (packages/shared fake-v3-redis); the brain and every write are doubles.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { fakeRedis } from "@chatcenter/shared/src/lib/__tests__/fake-v3-redis";

const H = vi.hoisted(() => ({ r: null as any }));
vi.mock("@chatcenter/shared/src/lib/redis", () => ({ getRedis: () => H.r, closeRedis: async () => undefined }));
vi.mock("../services/ai-bot.service", () => ({ buildSendContext: vi.fn(), escalateToHuman: vi.fn(), getBusinessHoursState: vi.fn() }));

import {
  acquireConversationLock,
  acquireTenantSlot,
  createTurnRecord,
  drainPendingInbounds,
  markV3SideEffect,
  pushPendingInbound,
  readTurnRecord,
  releaseConversationLock,
  requestCancel,
  setActiveTurn,
  setTurnStage,
  markInboundInflight,
  clearInboundInflight,
  v3InflightKey,
  setV3Label,
} from "@chatcenter/shared";
import { runV3TurnJob, processV3TurnJob, V3BrainAborted, type V3TurnEffects, type V3BrainInput } from "../workers/v3-turn.worker";

const job = (over: Record<string, unknown> = {}) => ({ tenantId: "T", conversationId: "C", aiAgentId: "A", messageId: "m1", enqueuedAt: 1000, ...over }) as any;

let clock = 5000;
function effects(over: Partial<V3TurnEffects> = {}): V3TurnEffects & { calls: Record<string, any[]> } {
  const calls: Record<string, any[]> = { brain: [], outbox: [], handoff: [], approval: [], typing: [] };
  return {
    brain: async (input: V3BrainInput) => {
      calls.brain.push(input);
      return { reply: "שלום, איך אפשר לעזור?", handoff: null, actions: [], auditId: "AUD" };
    },
    stillOurs: async () => true,
    closedHours: async () => undefined,
    typing: async (...a: any[]) => {
      calls.typing.push(a);
    },
    writeOutbox: async (args: any) => {
      calls.outbox.push(args);
      return "OUT1";
    },
    handoff: async (args: any) => {
      calls.handoff.push(args);
    },
    awaitingApproval: async (...a: any[]) => {
      calls.approval.push(a);
    },
    now: () => clock,
    timeoutMs: () => 10_000,
    ...over,
    calls,
  } as any;
}

/** A brain that answers only when told to, or throws V3BrainAborted when its signal aborts. */
function heldBrain(answer: () => any = () => ({ reply: "ok", handoff: null })) {
  let release!: () => void;
  let started!: () => void;
  const startedP = new Promise<void>((r) => (started = r));
  const brain = (_input: V3BrainInput, signal: AbortSignal) =>
    new Promise<any>((resolve, reject) => {
      started();
      signal.addEventListener("abort", () => reject(new V3BrainAborted()));
      release = () => resolve(answer());
    });
  return { brain, started: startedP, release: () => release() };
}

beforeEach(() => {
  H.r = fakeRedis(() => clock);
  clock = 5000;
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("a turn", () => {
  it("★ answers every pending inbound in one brain call, writes the outbox, and frees lock and slot", async () => {
    await pushPendingInbound("C", "m1");
    await pushPendingInbound("C", "m2");
    const fx = effects();
    const out = await runV3TurnJob(job(), fx);
    expect(out).toEqual({ kind: "replied", outboxId: "OUT1" });
    expect(fx.calls.brain).toHaveLength(1);
    expect(fx.calls.brain[0]).toMatchObject({ tenantId: "T", conversationId: "C", aiAgentId: "A", inboundIds: ["m1", "m2"], pipelineMs: { queue: 4000, lock: 0 } });
    expect(fx.calls.outbox[0]).toMatchObject({ body: "שלום, איך אפשר לעזור?", part: 0, metadata: { engine: "v3", inboundIds: ["m1", "m2"], auditId: "AUD" } });
    expect(fx.calls.outbox[0].turnId).toBe(fx.calls.brain[0].turnId);
    expect(fx.calls.typing).toHaveLength(1);
    const rec = await readTurnRecord(fx.calls.brain[0].turnId);
    expect(rec).toMatchObject({ stage: "done", sideEffect: "send" });
    // Freed: another turn can take both at once.
    expect(await acquireConversationLock("C", "next")).toBe(true);
    expect(await acquireTenantSlot("T", "next", 1)).toBe(true);
  });

  it("a job whose inbounds an earlier turn already answered does nothing", async () => {
    const fx = effects();
    expect(await runV3TurnJob(job(), fx)).toEqual({ kind: "nothing" });
    expect(fx.calls.brain).toHaveLength(0);
  });

  it("the tenant's cap is full: the job waits, holding nothing", async () => {
    await pushPendingInbound("C", "m1");
    for (let i = 0; i < 5; i++) await acquireTenantSlot("T", `busy${i}`, 5);
    const fx = effects();
    expect(await runV3TurnJob(job(), fx)).toEqual({ kind: "wait", ms: 250, lockWaitFrom: undefined });
    expect(fx.calls.brain).toHaveLength(0);
    // Another tenant is not held up by this one.
    await pushPendingInbound("C2", "x1");
    expect((await runV3TurnJob(job({ tenantId: "OTHER", conversationId: "C2", messageId: "x1" }), effects())).kind).toBe("replied");
  });

  it("★ one turn per conversation: a locked conversation waits, and the wait is counted as stageMs.lock", async () => {
    await pushPendingInbound("C", "m1");
    await acquireConversationLock("C", "someone");
    const fx = effects();
    const first = await runV3TurnJob(job(), fx);
    expect(first).toEqual({ kind: "wait", ms: 200, lockWaitFrom: 5000 });
    // The slot it took was given back while it waits.
    for (let i = 0; i < 5; i++) expect(await acquireTenantSlot("T", `s${i}`, 5)).toBe(true);
    for (let i = 0; i < 5; i++) await H.r.zrem("v3:active:tenant:T", `s${i}`);
    // The other turn ends; the retry runs 700 ms after the first try.
    await releaseConversationLock("C", "someone");
    clock = 5700;
    expect((await runV3TurnJob(job({ lockWaitFrom: 5000 }), fx)).kind).toBe("replied");
    expect(fx.calls.brain[0].pipelineMs).toEqual({ queue: 4000, lock: 700 });
  });

  it("the conversation was taken by a person before the turn: no brain call, no reply", async () => {
    await pushPendingInbound("C", "m1");
    const fx = effects({ stillOurs: async () => false });
    expect(await runV3TurnJob(job(), fx)).toEqual({ kind: "gated" });
    expect(fx.calls.brain).toHaveLength(0);
    expect(fx.calls.outbox).toHaveLength(0);
  });
});

describe("the cancel protocol in a running turn", () => {
  it("★ a newer inbound cancels a turn with no side effect: aborted, and its inbounds go back in front", async () => {
    await pushPendingInbound("C", "m1");
    const b = heldBrain();
    const fx = effects({ brain: b.brain });
    const running = runV3TurnJob(job(), fx);
    await b.started;
    // The newer inbound, as v3-dispatch does it.
    await pushPendingInbound("C", "m2");
    expect(await requestCancel("C")).toBe("cancelled");
    expect(await running).toEqual({ kind: "cancelled" });
    expect(fx.calls.outbox).toHaveLength(0);
    expect(await drainPendingInbounds("C")).toEqual(["m1", "m2"]);
    expect(await acquireConversationLock("C", "next")).toBe(true);
  });

  it("★ a turn that already wrote is committed: it finishes, and the newer inbound waits for its own turn", async () => {
    await pushPendingInbound("C", "m1");
    let turnId = "";
    const b = heldBrain(() => ({ reply: "בקשת ההחלפה נשלחה לאישור", handoff: null, actions: [{ tool: "exchange", status: "pending_approval", approvalRequestId: "AR" }] }));
    const fx = effects({
      brain: async (input, signal) => {
        turnId = input.turnId;
        await markV3SideEffect(input.turnId, "approval");
        return b.brain(input, signal);
      },
    });
    const running = runV3TurnJob(job(), fx);
    await b.started;
    await pushPendingInbound("C", "m2");
    expect(await requestCancel("C")).toBe("committed");
    b.release();
    expect(await running).toEqual({ kind: "replied", outboxId: "OUT1" });
    expect(fx.calls.approval[0][3]).toEqual([{ tool: "exchange", status: "pending_approval", approvalRequestId: "AR" }]);
    expect((await readTurnRecord(turnId))?.sideEffect).toBe("approval");
    expect(await drainPendingInbounds("C")).toEqual(["m2"]);
  });

  it("a cancel that lands as the brain answers still wins: the reply is not written", async () => {
    await pushPendingInbound("C", "m1");
    const fx = effects({
      brain: async () => {
        await requestCancel("C");
        return { reply: "late", handoff: null };
      },
    });
    expect(await runV3TurnJob(job(), fx)).toEqual({ kind: "cancelled" });
    expect(fx.calls.outbox).toHaveLength(0);
    expect(await drainPendingInbounds("C")).toEqual(["m1"]);
  });

  it("shutdown past the grace period: the turn stops and its inbounds wait for the next process", async () => {
    await pushPendingInbound("C", "m1");
    const b = heldBrain();
    const ctl = new AbortController();
    const running = runV3TurnJob(job(), effects({ brain: b.brain, shutdown: ctl.signal }));
    await b.started;
    ctl.abort();
    expect(await running).toEqual({ kind: "cancelled" });
    expect(await drainPendingInbounds("C")).toEqual(["m1"]);
  });
});

describe("handoffs and failures", () => {
  it("★ the brain hands over: its reply is the customer line, word for word, and nothing else is written", async () => {
    await pushPendingInbound("C", "m1");
    const line = "בדקתי וזה דורש בדיקה של נציג. מעבירים אותך עכשיו לטיפול של נציג אנושי שימשיך מכאן.";
    const fx = effects({ brain: async () => ({ reply: line, handoff: { reason: "customer_requested_human", summary: "asked for a person" } }) });
    expect(await runV3TurnJob(job(), fx)).toEqual({ kind: "handoff" });
    expect(fx.calls.handoff[0]).toMatchObject({ case: "customer_requested_human", summary: "asked for a person", customerLine: line, aiAgentId: "A" });
    expect(fx.calls.outbox).toHaveLength(0);
  });

  it("the brain fails: a person takes it (ai_service_failure), as today", async () => {
    await pushPendingInbound("C", "m1");
    const fx = effects({ brain: async () => { throw new Error("502"); } });
    expect(await runV3TurnJob(job(), fx)).toEqual({ kind: "failed" });
    expect(fx.calls.handoff[0]).toMatchObject({ case: "ai_service_failure" });
    expect(fx.calls.handoff[0].customerLine).toBeUndefined();
  });

  it("the brain takes too long: aborted at the timeout and handed to a person", async () => {
    await pushPendingInbound("C", "m1");
    const b = heldBrain();
    const fx = effects({ brain: b.brain, timeoutMs: () => 30 });
    expect(await runV3TurnJob(job(), fx)).toEqual({ kind: "failed" });
    expect(fx.calls.handoff[0]).toMatchObject({ case: "ai_service_failure" });
  });

  it("taken by a person while the brain worked: the reply is dropped", async () => {
    await pushPendingInbound("C", "m1");
    let n = 0;
    const fx = effects({ stillOurs: async () => n++ === 0 });
    expect(await runV3TurnJob(job(), fx)).toEqual({ kind: "gated" });
    expect(fx.calls.outbox).toHaveLength(0);
  });
});

describe("recovery", () => {
  it("★ a turn that died with its process: the next turn answers its inbounds first", async () => {
    await createTurnRecord({ turnId: "DEAD", tenantId: "T", conversationId: "C", inboundIds: ["m0"] });
    await setTurnStage("DEAD", "brain");
    await setActiveTurn("C", "DEAD");
    await pushPendingInbound("C", "m1");
    const fx = effects();
    expect((await runV3TurnJob(job(), fx)).kind).toBe("replied");
    expect(fx.calls.brain[0].inboundIds).toEqual(["m0", "m1"]);
    expect((await readTurnRecord("DEAD"))?.stage).toBe("failed");
  });

  it("a dead turn that already reached the outbox is not answered twice", async () => {
    await createTurnRecord({ turnId: "DONE", tenantId: "T", conversationId: "C", inboundIds: ["m0"] });
    await setTurnStage("DONE", "outbox");
    await setActiveTurn("C", "DONE");
    await pushPendingInbound("C", "m1");
    const fx = effects();
    await runV3TurnJob(job(), fx);
    expect(fx.calls.brain[0].inboundIds).toEqual(["m1"]);
  });
});

/**
 * ★ dev 2026-11-23, conversation A: "היי", then "יש לכם משלוח חינם?" 0.4 s later. Relevance labelling took
 * 1.9 s and 3.5 s before each dispatch, so the 1 s wait (counted from the dispatch) never saw the second
 * message, and the second turn's brain call came back aborted (499) though nobody cancelled it: no reply.
 */
describe("dev burst, conversation A", () => {
  const key = v3InflightKey("T", "acc", "972500000001");

  it("★ the first turn waits while the second message is still on its way in, then answers both at once", async () => {
    // m1 dispatched (its own in-flight entry already cleared); m2 is still being labelled.
    await pushPendingInbound("C", "m1");
    await markInboundInflight(key, "wamid.2", undefined, clock);
    const fx = effects();
    const j1 = job({ inflightKey: key, enqueuedAt: clock });
    expect(await runV3TurnJob(j1, fx)).toEqual({ kind: "wait", ms: 200 });
    expect(fx.calls.brain).toHaveLength(0);
    // m2 reaches the queue 3.5 s later.
    clock += 900;
    await pushPendingInbound("C", "m2");
    await clearInboundInflight(key, "wamid.2");
    expect((await runV3TurnJob(j1, fx)).kind).toBe("replied");
    expect(fx.calls.brain).toHaveLength(1);
    expect(fx.calls.brain[0].inboundIds).toEqual(["m1", "m2"]);
  });

  it("the wait is bounded: past ENGINE_V3_INFLIGHT_MAX_MS the turn starts anyway", async () => {
    await pushPendingInbound("C", "m1");
    await markInboundInflight(key, "wamid.stuck", undefined, clock);
    clock += 6000;
    await markInboundInflight(key, "wamid.stuck", undefined, clock);
    expect((await runV3TurnJob(job({ inflightKey: key, enqueuedAt: clock - 6000 }), effects())).kind).toBe("replied");
  });

  it("★ the second turn's brain call comes back aborted though nobody cancelled it: tried once more, answering both", async () => {
    // Turn 1 runs for "היי" and is cancelled by the second message, exactly as dev logged.
    await pushPendingInbound("C", "m1");
    const b = heldBrain();
    const t1 = runV3TurnJob(job(), effects({ brain: b.brain }));
    await b.started;
    await pushPendingInbound("C", "m2");
    expect(await requestCancel("C")).toBe("cancelled");
    expect(await t1).toEqual({ kind: "cancelled" });

    // Turn 2: the brain's route answers 499 (an abort keyed to the wrong turn).
    let calls = 0;
    const fx = effects({
      brain: async (input) => {
        fx.calls.brain.push(input);
        if (calls++ === 0) throw new V3BrainAborted();
        return { reply: "כן, משלוח חינם מעל 200 ש״ח.", handoff: null };
      },
    });
    const j2 = { id: "v3-turn-m2", data: job({ messageId: "m2" }), updateData: vi.fn(), moveToDelayed: vi.fn() } as any;
    const requeued: any[] = [];
    await processV3TurnJob(j2, "tok", fx, async (data, jobId) => { requeued.push({ data, jobId }); });
    expect(requeued).toEqual([{ data: expect.objectContaining({ retries: 1, conversationId: "C" }), jobId: "v3-turn-m2-r1" }]);
    expect(fx.calls.outbox).toHaveLength(0);
    expect(fx.calls.handoff).toHaveLength(0);

    // The retry answers both messages in one reply.
    expect((await runV3TurnJob(requeued[0].data, fx)).kind).toBe("replied");
    expect(fx.calls.brain[1].inboundIds).toEqual(["m1", "m2"]);
    expect(fx.calls.outbox[0].body).toBe("כן, משלוח חינם מעל 200 ש״ח.");
  });

  it("★ a superseded turn always leaves one follow-up job behind, its own id (2026-12-14, test org IG: no reply at all)", async () => {
    await pushPendingInbound("C", "photo");
    const b = heldBrain();
    const j1 = { id: "v3-turn-photo", data: job({ messageId: "photo" }), updateData: vi.fn(), moveToDelayed: vi.fn() } as any;
    const requeued: any[] = [];
    const p1 = processV3TurnJob(j1, "tok", effects({ brain: b.brain }), async (data, jobId, delay) => { requeued.push({ data, jobId, delay }); });
    await b.started;
    // The photo's own dispatch: pushed again, the running turn cancelled; its job add (same id) is dropped by the queue.
    await pushPendingInbound("C", "photo");
    expect(await requestCancel("C")).toBe("cancelled");
    await p1;
    expect(requeued).toEqual([{ data: expect.objectContaining({ followUps: 1, conversationId: "C" }), jobId: "v3-turn-photo-c1", delay: 1500 }]);
    // The follow-up answers what was put back.
    const fx = effects();
    expect((await runV3TurnJob(requeued[0].data, fx)).kind).toBe("replied");
    expect(fx.calls.brain[0].inboundIds).toContain("photo");
  });

  it("the follow-up after another turn already answered: nothing pending, it ends; and follow-ups stop after five", async () => {
    const fx = effects();
    expect((await runV3TurnJob(job({ followUps: 1 }), fx)).kind).toBe("nothing");
    await pushPendingInbound("C", "m1");
    const b = heldBrain();
    const j = { id: "J", data: job({ followUps: 5 }), updateData: vi.fn(), moveToDelayed: vi.fn() } as any;
    const requeued: any[] = [];
    const p = processV3TurnJob(j, "tok", effects({ brain: b.brain }), async (data, jobId) => { requeued.push({ data, jobId }); });
    await b.started;
    await pushPendingInbound("C", "m2");
    await requestCancel("C");
    await p;
    expect(requeued).toHaveLength(0);
  });

  it("aborted again on the retry: a person takes it, never silence", async () => {
    await pushPendingInbound("C", "m1");
    const fx = effects({ brain: async () => { throw new V3BrainAborted(); } });
    expect(await runV3TurnJob(job({ retries: 1 }), fx)).toEqual({ kind: "failed" });
    expect(fx.calls.handoff[0]).toMatchObject({ case: "ai_service_failure" });
  });

  it("every outcome is logged, one line per job", async () => {
    const fx = effects();
    const j = { id: "J", data: job(), updateData: vi.fn(), moveToDelayed: vi.fn() } as any;
    await processV3TurnJob(j, "tok", fx);
    expect((console.log as any).mock.calls.map((c: any[]) => c.join(" ")).join("\n")).toMatch(/job=J conv=C outcome=nothing/);
  });
});

describe("the relevance label, not waited for at dispatch", () => {
  it("★ the label lands hidden while the brain works: the reply is not written, nothing is put back", async () => {
    await pushPendingInbound("C", "m1");
    await setV3Label("C", "pending");
    const fx = effects({
      brain: async () => {
        setTimeout(() => void setV3Label("C", "hidden"), 30);
        return { reply: "שלום", handoff: null };
      },
    });
    expect(await runV3TurnJob(job(), fx)).toEqual({ kind: "gated" });
    expect(fx.calls.outbox).toHaveLength(0);
    expect(fx.calls.handoff).toHaveLength(0);
    expect(await drainPendingInbounds("C")).toEqual([]);
  });

  it("the brain stopped because its own write was refused as hidden (a 499): silence, no retry", async () => {
    await pushPendingInbound("C", "m1");
    await setV3Label("C", "hidden");
    const fx = effects({
      brain: async (input) => {
        await markV3SideEffect(input.turnId, "tool_write").catch(() => undefined);
        throw new V3BrainAborted();
      },
    });
    expect(await runV3TurnJob(job(), fx)).toEqual({ kind: "gated" });
    expect(fx.calls.handoff).toHaveLength(0);
    expect(await drainPendingInbounds("C")).toEqual([]);
  });

  it("the label lands shown: answered as usual", async () => {
    await pushPendingInbound("C", "m1");
    await setV3Label("C", "pending");
    const fx = effects({
      brain: async () => {
        setTimeout(() => void setV3Label("C", "shown"), 30);
        return { reply: "שלום", handoff: null };
      },
    });
    expect((await runV3TurnJob(job(), fx)).kind).toBe("replied");
  });
});

describe("★ product cards (2026-11-24, prod: the v3 web chat answer came with no card)", () => {
  const CARD = { messageType: "woo_product", body: "סמובי אלכסה", metadata: { source: "ai_bot", commerce: { kind: "woo_commerce", products: [{ productId: "812" }] } } };
  it("the cards ride on the reply's outbox row; the turn itself writes no card", async () => {
    await pushPendingInbound("C", "m1");
    const fx = effects({ brain: async () => ({ reply: "לתמי 4 מתאים סמובי אלכסה.", handoff: null, actions: [], structuredMessages: [CARD] }) });
    expect(await runV3TurnJob(job(), fx)).toEqual({ kind: "replied", outboxId: "OUT1" });
    expect(fx.calls.outbox).toHaveLength(1);
    expect(fx.calls.outbox[0]).toMatchObject({ body: "לתמי 4 מתאים סמובי אלכסה.", part: 0, metadata: { engine: "v3", v3Cards: [CARD] } });
  });
  it("no cards: the row has no v3Cards; a hand-over writes no outbox row, so no card", async () => {
    await pushPendingInbound("C", "m1");
    const fx = effects();
    await runV3TurnJob(job(), fx);
    expect(fx.calls.outbox[0].metadata).not.toHaveProperty("v3Cards");
    await pushPendingInbound("C", "m2");
    const h = effects({ brain: async () => ({ reply: "x", handoff: { reason: "r" }, actions: [], structuredMessages: [CARD] }) });
    await runV3TurnJob(job({ messageId: "m2" }), h);
    expect(h.calls.outbox).toEqual([]);
    expect(JSON.stringify(h.calls.handoff)).not.toContain("woo_product");
  });
});

describe("★ quick replies (2026-12-03, web chat async parity)", () => {
  it("the engine's options ride on the reply's row as metadata.quickReplies; none, no field", async () => {
    await pushPendingInbound("C", "m1");
    const fx = effects({ brain: async () => ({ reply: "איזה סגנון: סניקרס או מגפיים?", handoff: null, actions: [], quickReplies: ["סניקרס", "מגפיים"] }) });
    await runV3TurnJob(job(), fx);
    expect(fx.calls.outbox[0].metadata).toMatchObject({ engine: "v3", quickReplies: ["סניקרס", "מגפיים"] });
    await pushPendingInbound("C", "m2");
    const none = effects();
    await runV3TurnJob(job({ messageId: "m2" }), none);
    expect(none.calls.outbox[0].metadata).not.toHaveProperty("quickReplies");
  });
});

describe("★ a \"none\" account's owner alert (2026-12-09)", () => {
  it("the engine answered in place of a hand-over: the owner is alerted, the reply still goes out, nothing is escalated", async () => {
    await pushPendingInbound("C", "m1");
    const alerts: any[] = [];
    const fx = effects({
      brain: async () => ({ reply: "בצ'אט הזה אין מענה של נציג אנושי, אבל אני כאן ואשמח לעזור ככל שאפשר.", handoff: null, ownerAlert: "asked_for_person", actions: [] }) as any,
      noPersonAlert: async (a) => { alerts.push(a); return true; },
    });
    const out = await runV3TurnJob(job(), fx);
    expect(out.kind).toBe("replied");
    expect(alerts).toEqual([{ tenantId: "T", conversationId: "C", kind: "asked_for_person", aiAgentId: "A", engine: "v3" }]);
    expect(fx.calls.handoff).toHaveLength(0);
  });
  it("a failing alert never stops the reply", async () => {
    await pushPendingInbound("C", "m1");
    const fx = effects({
      brain: async () => ({ reply: "x", handoff: null, ownerAlert: "damaged_item", actions: [] }) as any,
      noPersonAlert: async () => { throw new Error("db down"); },
    });
    expect((await runV3TurnJob(job(), fx)).kind).toBe("replied");
  });
});

describe("★ the team question (2026-12-15, Instagram-Team contract)", () => {
  it("the engine kept the conversation and asks the team: alerted, the reply goes out, nothing handed over", async () => {
    await pushPendingInbound("C", "m1");
    const asked: any[] = [];
    const fx = effects({
      brain: async () => ({ reply: "אבדוק את זה ואחזור אלייך", handoff: null, teamAsk: { question: "  האם הדגם הזה מגיע גם במידה 44? " }, actions: [] }) as any,
      teamQuestion: async (a) => { asked.push(a); return true; },
    });
    const out = await runV3TurnJob(job(), fx);
    expect(out.kind).toBe("replied");
    expect(asked).toEqual([{ tenantId: "T", conversationId: "C", question: "האם הדגם הזה מגיע גם במידה 44?", aiAgentId: "A", engine: "v3" }]);
    expect(fx.calls.handoff).toHaveLength(0);
  });
  it("no teamAsk, no call; a failing alert never stops the reply", async () => {
    await pushPendingInbound("C", "m1");
    const asked: any[] = [];
    expect((await runV3TurnJob(job(), effects({ brain: async () => ({ reply: "x", handoff: null, actions: [] }) as any, teamQuestion: async (a) => { asked.push(a); return true; } }))).kind).toBe("replied");
    expect(asked).toEqual([]);
    await pushPendingInbound("C", "m2");
    expect((await runV3TurnJob(job(), effects({ brain: async () => ({ reply: "x", handoff: null, teamAsk: "q?", actions: [] }) as any, teamQuestion: async () => { throw new Error("db down"); } }))).kind).toBe("replied");
  });
});

describe("★ the late-match schedule (2026-12-15)", () => {
  it("a reply whose picture match is late schedules one follow-up when the gate is on", async () => {
    process.env.ENGINE_V3_LATE_MATCH = "on";
    try {
      await pushPendingInbound("C", "m1");
      const scheduled: any[] = [];
      const fx = effects({ brain: async () => ({ reply: "רגע, בודקת", handoff: null, lateMatch: { pictureMessageId: "pic1", cacheKey: "k" }, actions: [] }) as any, scheduleLateMatch: async (j) => { scheduled.push(j); } });
      expect((await runV3TurnJob(job(), fx)).kind).toBe("replied");
      expect(scheduled).toEqual([expect.objectContaining({ tenantId: "T", conversationId: "C", aiAgentId: "A", pictureMessageId: "pic1", turnId: expect.any(String) })]);
    } finally { delete process.env.ENGINE_V3_LATE_MATCH; }
  });
  it("gate off: nothing scheduled", async () => {
    await pushPendingInbound("C", "m1");
    const scheduled: any[] = [];
    const fx = effects({ brain: async () => ({ reply: "x", handoff: null, lateMatch: { pictureMessageId: "pic1" }, actions: [] }) as any, scheduleLateMatch: async (j) => { scheduled.push(j); } });
    await runV3TurnJob(job(), fx);
    expect(scheduled).toEqual([]);
  });
});
