/**
 * Reply engine v3 dispatch (2026-11-23): the inbound joins the pending list, a running turn is asked to
 * stop, and one job per inbound is queued, waiting 1 s when the message looks unfinished or arrives in a burst.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@chatcenter/shared", async () => {
  const actual = await vi.importActual<any>("@chatcenter/shared");
  return { ...actual, prisma: {} };
});

import { enqueueV3Turn, type V3DispatchDeps } from "../services/v3-dispatch";

function deps(pendingAfterPush = 1, running: "none" | "cancelled" | "committed" = "none") {
  const added: any[] = [];
  const d: V3DispatchDeps & { added: any[]; pushed: any[]; cancelled: string[]; cleared: any[] } = {
    added,
    pushed: [],
    cancelled: [],
    cleared: [],
    externalIdOf: async () => "wamid.1",
    clearInflight: async (key: string, member: string) => {
      d.cleared.push([key, member]);
    },
    push: vi.fn(async (c: string, m: string) => {
      d.pushed.push([c, m]);
      return pendingAfterPush;
    }) as any,
    cancel: vi.fn(async (c: string) => {
      d.cancelled.push(c);
      return running;
    }) as any,
    add: async (name, data, opts) => {
      added.push({ name, data, opts });
    },
    newestInbound: async () => "newest",
    now: () => 42,
    coalesceMs: () => 1000,
  };
  return d;
}

const base = { tenantId: "T", conversationId: "C", aiAgentId: "A", messageId: "m1", body: "מה שעות הפעילות שלכם?" };

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("enqueueV3Turn", () => {
  it("★ a finished question: pending, a cancel request for this conversation, a job keyed by the inbound, no wait", async () => {
    const d = deps();
    expect(await enqueueV3Turn(base, d)).toBe(true);
    expect(d.pushed).toEqual([["C", "m1"]]);
    expect(d.cancelled).toEqual(["C"]);
    expect(d.added).toHaveLength(1);
    expect(d.added[0]).toMatchObject({ name: "turn", data: { tenantId: "T", conversationId: "C", aiAgentId: "A", messageId: "m1", enqueuedAt: 42 }, opts: { jobId: "v3-turn-m1", delay: 0 } });
  });

  it("an unfinished line waits for a follow-up", async () => {
    const d = deps();
    await enqueueV3Turn({ ...base, body: "היי" }, d);
    expect(d.added[0].opts.delay).toBe(1000);
  });

  it("a burst (another inbound already pending) waits too, even when it reads finished", async () => {
    const d = deps(2);
    await enqueueV3Turn(base, d);
    expect(d.added[0].opts.delay).toBe(1000);
  });

  it("no message id (a flow's AI step): the conversation's newest inbound is answered", async () => {
    const d = deps();
    await enqueueV3Turn({ ...base, messageId: null }, d);
    expect(d.pushed).toEqual([["C", "newest"]]);
    expect(d.added[0].opts.jobId).toBe("v3-turn-newest");
  });

  it("no inbound at all: no turn, and the caller hears it was not taken", async () => {
    const d = { ...deps(), newestInbound: async () => null };
    expect(await enqueueV3Turn({ ...base, messageId: null }, d)).toBe(false);
    expect(d.added).toHaveLength(0);
  });

  it("a skill to start travels with the job", async () => {
    const d = deps();
    await enqueueV3Turn({ ...base, startSkillId: "SK" }, d);
    expect(d.added[0].data.startSkillId).toBe("SK");
  });

  it("★ the inbound is no longer in flight once it is pending, and the job carries the customer's in-flight key", async () => {
    const d = deps();
    await enqueueV3Turn({ ...base, channelAccountId: "acc", customerExternalId: "972500000001" }, d);
    expect(d.cleared).toEqual([["v3:inflight:T:acc:972500000001", "wamid.1"]]);
    expect(d.added[0].data.inflightKey).toBe("v3:inflight:T:acc:972500000001");
  });

  it("without the conversation's customer: no key, nothing cleared", async () => {
    const d = deps();
    await enqueueV3Turn(base, d);
    expect(d.cleared).toEqual([]);
    expect(d.added[0].data.inflightKey).toBeUndefined();
  });
});
