/**
 * The hand_to_ai step's "outside the business hours: the bot keeps handling" (2026-11-29, Omer): the hand-over goes
 * as always, the team's alerts wait for the opening, and are dropped if a person took the conversation by then.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const H = vi.hoisted(() => ({ escalated: [] as any[], assigned: [] as any[] }));
vi.mock("../services/notifications-emit", () => ({
  emitEscalated: (i: any) => H.escalated.push(i),
  emitAssigned: (i: any) => H.assigned.push(i),
}));
vi.mock("@chatcenter/shared", async (orig) => ({ ...((await orig()) as any), prisma: {}, idleConversationQueue: { add: vi.fn() } }));

import { heldAlertUntil, scheduleDeferredAlert, runDeferredAlert, deferredAlertJobId, DEFERRED_ALERT_JOB } from "../services/deferred-alert";

const OPENS = new Date(Date.now() + 8 * 3600_000);
const closed = { configured: true, open: false, nextOpening: OPENS };
beforeEach(() => { H.escalated = []; H.assigned = []; });

describe("★ when the alerts wait", () => {
  it("★ open hours: never held, whatever the step says", () => {
    expect(heldAlertUntil("defer", { configured: true, open: true, nextOpening: null })).toBeNull();
    // Open now, with an opening later on the calendar: still never held.
    expect(heldAlertUntil("defer", { configured: true, open: true, nextOpening: OPENS })).toBeNull();
  });
  it("★ closed + handover (or nothing set): today's behaviour, the alert goes now", () => {
    expect(heldAlertUntil("handover", closed)).toBeNull();
    expect(heldAlertUntil(undefined, closed)).toBeNull();
  });
  it("★ closed + defer: held until the next opening", () => {
    expect(heldAlertUntil("defer", closed)).toEqual(OPENS);
  });
  it("hours not set, unreadable, or no opening ahead: the alert goes now (never held forever)", () => {
    expect(heldAlertUntil("defer", { configured: false, open: true, nextOpening: null })).toBeNull();
    expect(heldAlertUntil("defer", null)).toBeNull();
    expect(heldAlertUntil("defer", { configured: true, open: false, nextOpening: null })).toBeNull();
  });
});

describe("★ the held alert", () => {
  const job = (o: any = {}) => ({ type: DEFERRED_ALERT_JOB, tenantId: "t1", conversationId: "c1", handoverAt: "2026-11-29T22:00:00.000Z", escalation: { agentId: "noa", reason: "handoff" }, assignedUserId: "chani", channel: "WEBCHAT", ...o });
  const db = (conv: any, messages: any[] = []) => ({
    conversation: { findFirst: vi.fn(async () => conv) },
    message: { findMany: vi.fn(async (a: any) => messages.filter((m) => new Date(m.createdAt) > a.where.createdAt.gt)) },
  });
  it("scheduled once per conversation, at the opening", async () => {
    const queue = { add: vi.fn(async () => ({})) };
    await scheduleDeferredAlert({ tenantId: "t1", conversationId: "c1", at: OPENS, handoverAt: new Date(), escalation: { reason: "handoff" }, assignedUserId: null, channel: "WEBCHAT" }, queue);
    const [name, data, opts] = (queue.add.mock.calls[0] as any);
    expect(name).toBe(DEFERRED_ALERT_JOB);
    expect(data).toMatchObject({ type: DEFERRED_ALERT_JOB, conversationId: "c1" });
    expect(opts.jobId).toBe(deferredAlertJobId("c1"));
    expect(opts.delay).toBeGreaterThan(7 * 3600_000);
  });
  it("★ at the opening, nobody took it: the team's alert and the assignee's go", async () => {
    expect(await runDeferredAlert(job(), db({ status: "WAITING", isHandedOver: true, assignedAgentId: "chani" }, [{ senderName: "AI Bot", metadata: { source: "ai_bot" }, createdAt: "2026-11-29T23:00:00Z" }]))).toBe("sent");
    expect(H.escalated).toEqual([expect.objectContaining({ conversationId: "c1", reason: "handoff", agentId: "noa" })]);
    expect(H.assigned).toEqual([expect.objectContaining({ conversationId: "c1", userId: "chani" })]);
  });
  it("★ a person already wrote in it, or it is closed, or no longer handed over: nothing is sent", async () => {
    expect(await runDeferredAlert(job(), db({ status: "OPEN", isHandedOver: true, assignedAgentId: "chani" }, [{ senderName: "chani@nea.co.il", createdAt: "2026-11-30T06:00:00Z" }]))).toBe("dropped");
    expect(await runDeferredAlert(job(), db({ status: "OPEN", isHandedOver: true }, [{ senderName: "x", metadata: { source: "whatsapp_business_app" }, createdAt: "2026-11-30T06:00:00Z" }]))).toBe("dropped");
    expect(await runDeferredAlert(job(), db({ status: "CLOSED", isHandedOver: true }))).toBe("dropped");
    expect(await runDeferredAlert(job(), db({ status: "OPEN", isHandedOver: false }))).toBe("dropped");
    expect(await runDeferredAlert(job(), db(null))).toBe("dropped");
    expect(H.escalated).toEqual([]);
    expect(H.assigned).toEqual([]);
  });
  it("reassigned to someone else since: the team's alert goes, the old assignee's does not", async () => {
    await runDeferredAlert(job(), db({ status: "WAITING", isHandedOver: true, assignedAgentId: "other" }));
    expect(H.escalated).toHaveLength(1);
    expect(H.assigned).toEqual([]);
  });
});
