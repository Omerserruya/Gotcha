/**
 * An Instagram DM with a text and two photos is three rows (channels/meta-attachments.ts) and must get ONE reply
 * that sees all three (2026-12-14, Instagram plan B0.2; Supervisor and Backend-Team).
 *
 * The race Backend-Team named: a text ending in "?" is queued with no coalescing wait, so its turn can be ready
 * before the photo jobs are picked up. The first row's job marks every row of the message in flight
 * (inflightMembers), so the turn waits, and then drains all three at once.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { fakeRedis } from "@chatcenter/shared/src/lib/__tests__/fake-v3-redis";

const H = vi.hoisted(() => ({ r: null as any }));
vi.mock("@chatcenter/shared/src/lib/redis", () => ({ getRedis: () => H.r, closeRedis: async () => undefined }));
vi.mock("../services/ai-bot.service", () => ({ buildSendContext: vi.fn(), escalateToHuman: vi.fn(), getBusinessHoursState: vi.fn() }));

import { pushPendingInbound, markInboundInflight, clearInboundInflight, v3InflightKey } from "@chatcenter/shared";
import { instagramInboundAdapter } from "@chatcenter/shared/src/channels/instagram.adapter";
import { splitPartIds, inflightMembers, isSplitContinuation } from "@chatcenter/shared/src/channels/meta-attachments";
import { runV3TurnJob, type V3TurnEffects } from "../workers/v3-turn.worker";

let clock = 5000;
function effects(): V3TurnEffects & { brains: any[] } {
  const brains: any[] = [];
  return {
    brains,
    brain: async (input: any) => { brains.push(input); return { reply: "יש במידה M", handoff: null, actions: [], auditId: "AUD" }; },
    stillOurs: async () => true,
    closedHours: async () => undefined,
    typing: async () => undefined,
    writeOutbox: async () => "OUT1",
    handoff: async () => undefined,
    awaitingApproval: async () => undefined,
    now: () => clock,
    timeoutMs: () => 10_000,
  } as any;
}

beforeEach(() => {
  H.r = fakeRedis(() => clock);
  clock = 5000;
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

const payload = {
  object: "instagram",
  entry: [{ messaging: [{ sender: { id: "igsid" }, recipient: { id: "biz" }, timestamp: 1760000000000, message: {
    mid: "m1", text: "יש את זה במידה M?",
    attachments: [{ type: "image", payload: { url: "https://cdn/1.jpg" } }, { type: "image", payload: { url: "https://cdn/2.jpg" } }],
  } }] }],
};

describe("a text and two photos in one Instagram DM", () => {
  it("★ the photos picked up after the text's turn is ready still give ONE turn with all three inbounds", async () => {
    const rows = instagramInboundAdapter.extractMessages(payload);
    const parts = splitPartIds(rows.map((r) => r.externalMessageId));
    const jobs = rows.map((r) => ({ externalMessageId: r.externalMessageId, partIds: parts.get(r.externalMessageId) }));
    expect(jobs.map((j) => j.externalMessageId)).toEqual(["m1", "m1#2", "m1#3"]);
    const key = v3InflightKey("T", "CA", "igsid");

    // Job 1 (the text) is picked up: it marks itself and its two siblings, then reaches the turn queue.
    for (const id of inflightMembers(jobs[0])) await markInboundInflight(key, id);
    await pushPendingInbound("C", "row-m1");
    await clearInboundInflight(key, "m1");

    // Its turn is ready before the photo jobs ran: it waits instead of answering the text alone.
    const fx = effects();
    const turn = { tenantId: "T", conversationId: "C", aiAgentId: "A", messageId: "row-m1", enqueuedAt: clock, inflightKey: key } as any;
    expect((await runV3TurnJob(turn, fx)).kind).toBe("wait");
    expect(fx.brains).toHaveLength(0);

    // The photo jobs run (each marks and clears only itself).
    for (const [i, j] of jobs.slice(1).entries()) {
      for (const id of inflightMembers(j)) await markInboundInflight(key, id);
      await pushPendingInbound("C", `row-m1#${i + 2}`);
      await clearInboundInflight(key, j.externalMessageId);
    }

    clock += 300;
    expect(await runV3TurnJob(turn, fx)).toEqual({ kind: "replied", outboxId: "OUT1" });
    expect(fx.brains).toHaveLength(1);
    expect(fx.brains[0].inboundIds).toEqual(["row-m1", "row-m1#2", "row-m1#3"]);
  });

  it("without the sibling marks the same timing answers the text alone (what the marks prevent)", async () => {
    const key = v3InflightKey("T", "CA", "igsid");
    await markInboundInflight(key, "m1");
    await pushPendingInbound("C", "row-m1");
    await clearInboundInflight(key, "m1");
    const fx = effects();
    await runV3TurnJob({ tenantId: "T", conversationId: "C", aiAgentId: "A", messageId: "row-m1", enqueuedAt: clock, inflightKey: key } as any, fx);
    expect(fx.brains[0].inboundIds).toEqual(["row-m1"]);
  });

  it("only the first row's job names the siblings; a single-attachment message names none", () => {
    expect(inflightMembers({ externalMessageId: "m1", partIds: ["m1#2", "m1#3"] })).toEqual(["m1", "m1#2", "m1#3"]);
    expect(inflightMembers({ externalMessageId: "m1#2" })).toEqual(["m1#2"]);
    expect(splitPartIds(["m1"]).size).toBe(0);
    expect(splitPartIds(["a#b", "x#2"]).size).toBe(0);
  });

  it("the second and later rows are continuations (a parked flow does not take them as its next answer)", () => {
    expect(["m1", "m1#2", "m1#10", "#2", "a#b"].map(isSplitContinuation)).toEqual([false, true, true, false, false]);
  });
});
