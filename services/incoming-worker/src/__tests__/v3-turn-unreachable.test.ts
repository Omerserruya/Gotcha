/**
 * The ai service not reached is not a failure to answer (2026-12-08, prod, Teva cmwv3njie: "היי אפשר רק שאלה?" arrived
 * in the second ai was recreated; "connect ECONNREFUSED 172.18.0.10:4006" handed the conversation to a person 0.26 s
 * later). The inbounds go back and the turn is tried again after 2, 4, 8, 15, 30 s; a person takes it only after that.
 * A real error from the brain, or a side effect already done, keeps the hand-over.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { fakeRedis } from "@chatcenter/shared/src/lib/__tests__/fake-v3-redis";

const H = vi.hoisted(() => ({ r: null as any }));
vi.mock("@chatcenter/shared/src/lib/redis", () => ({ getRedis: () => H.r, closeRedis: async () => undefined }));
vi.mock("../services/ai-bot.service", () => ({ buildSendContext: vi.fn(), escalateToHuman: vi.fn(), getBusinessHoursState: vi.fn() }));

import { pushPendingInbound, drainPendingInbounds, markV3SideEffect } from "@chatcenter/shared";
import { runV3TurnJob, processV3TurnJob, type V3TurnEffects } from "../workers/v3-turn.worker";
import { isTransportFailure, UNREACHABLE_BACKOFF_MS } from "../lib/transport-failure";

const job = (over: Record<string, unknown> = {}) => ({ tenantId: "T", conversationId: "C", aiAgentId: "A", messageId: "m1", enqueuedAt: 1000, ...over }) as any;
let clock = 5000;
/** axios's shape for a refused connection. */
const refused = () => Object.assign(new Error("connect ECONNREFUSED 172.18.0.10:4006"), { code: "ECONNREFUSED", isAxiosError: true });

function effects(brain: V3TurnEffects["brain"]) {
  const calls: Record<string, any[]> = { handoff: [], outbox: [] };
  return {
    calls,
    fx: {
      brain, stillOurs: async () => true, closedHours: async () => undefined, typing: async () => undefined,
      writeOutbox: async (a: any) => { calls.outbox.push(a); return "OUT1"; },
      handoff: async (a: any) => { calls.handoff.push(a); },
      awaitingApproval: async () => undefined, now: () => clock, timeoutMs: () => 10_000,
    } as any as V3TurnEffects,
  };
}

beforeEach(() => {
  H.r = fakeRedis(() => clock);
  clock = 5000;
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("★ isTransportFailure", () => {
  it("refused, reset, unresolved, fetch failed, 502/503: yes; a 500, a timeout from the brain, a plain error: no", () => {
    expect(isTransportFailure(refused())).toBe(true);
    expect(isTransportFailure({ code: "ECONNRESET" })).toBe(true);
    expect(isTransportFailure({ message: "getaddrinfo ENOTFOUND ai" })).toBe(true);
    expect(isTransportFailure(Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }))).toBe(true);
    expect(isTransportFailure({ response: { status: 502 } })).toBe(true);
    expect(isTransportFailure({ response: { status: 503 } })).toBe(true);
    expect(isTransportFailure({ response: { status: 500, data: { error: "ECONNREFUSED to the CRM" } }, message: "Request failed with status code 500" })).toBe(false);
    expect(isTransportFailure({ code: "ECONNABORTED", message: "timeout of 65000ms exceeded" })).toBe(false);
    expect(isTransportFailure(new Error("model failed"))).toBe(false);
  });
});

describe("★ the turn when the brain is not reached", () => {
  it("★ ECONNREFUSED: no hand-over; the inbound goes back and the job waits 2 s", async () => {
    await pushPendingInbound("C", "m1");
    const { fx, calls } = effects(async () => { throw refused(); });
    const out = await runV3TurnJob(job(), fx);
    expect(out).toEqual({ kind: "unreachable", ms: 2000, attempt: 1 });
    expect(calls.handoff).toEqual([]);
    expect(await drainPendingInbounds("C")).toEqual(["m1"]);
  });
  it("the waits grow: 2, 4, 8, 15, 30 s; after the fifth, a person takes it", async () => {
    expect([...UNREACHABLE_BACKOFF_MS]).toEqual([2000, 4000, 8000, 15000, 30000]);
    await pushPendingInbound("C", "m1");
    const { fx, calls } = effects(async () => { throw refused(); });
    expect(await runV3TurnJob(job({ unreachable: 3 }), fx)).toEqual({ kind: "unreachable", ms: 15000, attempt: 4 });
    expect(calls.handoff).toEqual([]);
    expect(await runV3TurnJob(job({ unreachable: 5 }), fx)).toEqual({ kind: "failed" });
    expect(calls.handoff).toHaveLength(1);
  });
  it("★ the next try reaches the brain: answered once, with the newer message folded in", async () => {
    await pushPendingInbound("C", "m1");
    const first = effects(async () => { throw refused(); });
    expect((await runV3TurnJob(job(), first.fx)).kind).toBe("unreachable");
    await pushPendingInbound("C", "m2");
    const seen: string[][] = [];
    const second = effects(async (input: any) => { seen.push(input.inboundIds); return { reply: "שלום", handoff: null, actions: [], auditId: "A" }; });
    clock += 2000;
    expect((await runV3TurnJob(job({ unreachable: 1 }), second.fx)).kind).toBe("replied");
    expect(seen).toEqual([["m1", "m2"]]);
    expect(second.calls.outbox).toHaveLength(1);
    expect(second.calls.handoff).toEqual([]);
  });
  it("a side effect already done: never tried again, a person takes it", async () => {
    await pushPendingInbound("C", "m1");
    const { fx, calls } = effects(async (input: any) => { await markV3SideEffect(input.turnId, "tool_write"); throw { code: "ECONNRESET", message: "socket hang up" }; });
    expect((await runV3TurnJob(job(), fx)).kind).toBe("failed");
    expect(calls.handoff).toHaveLength(1);
  });
  it("a real error from the brain (500): the hand-over as before", async () => {
    await pushPendingInbound("C", "m1");
    const { fx, calls } = effects(async () => { throw Object.assign(new Error("Request failed with status code 500"), { response: { status: 500 } }); });
    expect((await runV3TurnJob(job(), fx)).kind).toBe("failed");
    expect(calls.handoff).toHaveLength(1);
  });
  it("★ the processor requeues it with the wait and the try count", async () => {
    await pushPendingInbound("C", "m1");
    const { fx } = effects(async () => { throw refused(); });
    const requeue = vi.fn(async () => undefined);
    await processV3TurnJob({ id: "J1", data: job() } as any, undefined, fx, requeue as any);
    expect(requeue).toHaveBeenCalledWith(expect.objectContaining({ unreachable: 1 }), "J1-u1", 2000);
  });
});
