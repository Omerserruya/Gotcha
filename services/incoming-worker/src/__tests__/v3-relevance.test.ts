/**
 * v3 queue path (2026-11-23): the inbound waits for its relevance label only ENGINE_V3_LABEL_WAIT_MS. A
 * label ready by then decides exactly as today; one still being made is "pending", then hidden or shown.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { relevanceWithoutWaiting, dispatchRelevance, v3LabelWaitMs } from "../services/v3-relevance";

const later = <T,>(ms: number, v: T) => new Promise<T>((r) => setTimeout(() => r(v), ms));
const label = (hidden: boolean) => ({ hidden, outcome: "labelled" as const, category: hidden ? "personal" : "business", ms: 1 });

function deps(waitMs = 20) {
  const states: string[] = [];
  return { states, setLabel: vi.fn(async (_c: string, s: string) => { states.push(s); }) as any, waitMs: () => waitMs };
}

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
});

describe("relevanceWithoutWaiting", () => {
  it("★ a label ready in time decides exactly as today, and nothing is written to Redis", async () => {
    const d = deps();
    expect(await relevanceWithoutWaiting("C", Promise.resolve(label(true)), d)).toEqual(label(true));
    expect(d.states).toEqual([]);
  });

  it("★ a slow label: the inbound goes on as not hidden, pending first, then hidden when it lands", async () => {
    const d = deps();
    const labelling = later(60, label(true));
    const r = await relevanceWithoutWaiting("C", labelling, d);
    expect(r).toMatchObject({ hidden: false, outcome: "pending" });
    expect(d.states).toEqual(["pending"]);
    await labelling;
    await new Promise((res) => setTimeout(res, 5));
    expect(d.states).toEqual(["pending", "hidden"]);
  });

  it("a slow label that fails: shown, as today's error is", async () => {
    const d = deps();
    const failing = later(40, null).then(() => { throw new Error("x"); });
    await relevanceWithoutWaiting("C", failing as any, d);
    await new Promise((res) => setTimeout(res, 60));
    expect(d.states).toEqual(["pending", "shown"]);
  });

  it("the wait: 300 ms by default, bounded", () => {
    expect(v3LabelWaitMs({})).toBe(300);
    expect(v3LabelWaitMs({ ENGINE_V3_LABEL_WAIT_MS: "0" })).toBe(0);
    expect(v3LabelWaitMs({ ENGINE_V3_LABEL_WAIT_MS: "99999" })).toBe(300);
  });
});

describe("dispatchRelevance: who waits for the label", () => {
  it("★ a brand-new conversation waits for its label in full, even on the queue path: a slow personal label hides it", async () => {
    const d = deps(20);
    const r = await dispatchRelevance("C", later(80, label(true)), { queuePath: true, newConversation: true }, d);
    expect(r).toEqual(label(true));
    expect(d.states).toEqual([]);
  });

  it("an existing conversation on the queue path goes on with a pending label", async () => {
    const d = deps(20);
    const r = await dispatchRelevance("C", later(80, label(true)), { queuePath: true, newConversation: false }, d);
    expect(r).toMatchObject({ hidden: false, outcome: "pending" });
    expect(d.states[0]).toBe("pending");
  });

  it("off the queue path: today's wait, always", async () => {
    const d = deps(20);
    expect(await dispatchRelevance("C", later(60, label(true)), { queuePath: false, newConversation: false }, d)).toEqual(label(true));
    expect(d.states).toEqual([]);
  });
});

describe("★ a new conversation's label that did not come in time (2026-11-26)", () => {
  it("★ pending, then the late label: the v3 turn's first write waits for it", async () => {
    const d = deps();
    const r = await dispatchRelevance("C", Promise.resolve({ hidden: false, outcome: "timeout" as const, category: null, ms: 8000, late: later(30, label(true)) }), { queuePath: true, newConversation: true }, d);
    expect(r.outcome).toBe("pending");
    await later(60, null);
    expect(d.states).toEqual(["pending", "hidden"]);
  });
  it("a label in time is as before; outside the v3 queue path a timeout is as before", async () => {
    const d = deps();
    expect(await dispatchRelevance("C", Promise.resolve(label(false)), { queuePath: true, newConversation: true }, d)).toEqual(label(false));
    const t = { hidden: false, outcome: "timeout" as const, category: null, ms: 8000, late: later(10, label(true)) };
    expect((await dispatchRelevance("C", Promise.resolve(t), { queuePath: false, newConversation: true }, d)).outcome).toBe("timeout");
    expect(d.states).toEqual([]);
  });
});
