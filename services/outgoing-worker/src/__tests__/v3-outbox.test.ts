/**
 * Reply engine v3 outbox (2026-11-23): a reply already delivered is never sent twice, a failed try is
 * retried until the last one, the last failure alerts, and a delivered reply writes its own send row.
 * The send path itself is a double: processOutgoingMessage has its own tests.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const H = vi.hoisted(() => ({
  rows: [] as any[],
  audits: [] as any[],
  notified: [] as any[],
  reported: [] as any[],
  updates: [] as any[],
  events: [] as any[],
}));
vi.mock("@chatcenter/shared", async () => {
  const actual = await vi.importActual<any>("@chatcenter/shared");
  return {
    ...actual,
    prisma: {
      message: {
        findUnique: vi.fn(async () => H.rows.shift() ?? null),
        update: vi.fn(async (u: any) => { H.updates.push(u); return {}; }),
      },
      auditLog: { create: vi.fn(async (a: any) => { H.audits.push(a.data); return {}; }) },
    },
    notificationsQueue: { add: vi.fn(async (...a: any[]) => { H.notified.push(a); return {}; }) },
    reportOperationalFailure: (f: any) => { H.reported.push(f); },
    publishEvent: vi.fn(async (e: any) => { H.events.push(e); }),
  };
});
vi.mock("../workers/outgoing.worker", () => ({ processOutgoingMessage: vi.fn() }));

import { processV3Reply, alertV3SendFailed, markV3NotSent } from "../workers/v3-outbox";

const job = (attemptsMade = 0) =>
  ({
    name: "v3-reply",
    attemptsMade,
    opts: { attempts: 5 },
    data: { tenantId: "T", conversationId: "C", channel: "WHATSAPP", channelAccountId: "wa", recipientExternalId: "972500000000", body: "hi", messageType: "text", senderName: "AI Bot", messageId: "M", turnId: "TURN" },
  }) as any;

const created = new Date(1_000);
const deps = (send: () => Promise<void>, owner: () => Promise<any> = async () => null) => ({
  send: vi.fn(send),
  now: () => 1_750,
  alert: vi.fn(alertV3SendFailed),
  owner: vi.fn(owner),
  notSent: vi.fn(markV3NotSent),
});

beforeEach(() => {
  H.rows = [];
  H.audits = [];
  H.notified = [];
  H.reported = [];
  H.updates = [];
  H.events = [];
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});

describe("the v3 outbox send", () => {
  it("★ a row that already carries a provider id is not sent again", async () => {
    H.rows = [{ status: "SENT", externalMessageId: "wamid.1", createdAt: created }];
    const d = deps(async () => {});
    expect(await processV3Reply(job(2), d)).toBe("duplicate");
    expect(d.send).not.toHaveBeenCalled();
    expect(H.audits).toEqual([]);
  });

  it("a FAILED row with an id from an earlier try is sent again", async () => {
    H.rows = [{ status: "FAILED", externalMessageId: "old", createdAt: created }, { status: "SENT", externalMessageId: "wamid.2" }];
    const d = deps(async () => {});
    expect(await processV3Reply(job(1), d)).toBe("sent");
    expect(d.send).toHaveBeenCalledTimes(1);
  });

  it("delivered: one send row joined on turnId, with stageMs.send from the outbox write", async () => {
    H.rows = [{ status: "PENDING", externalMessageId: null, createdAt: created }, { status: "SENT", externalMessageId: "wamid.9" }];
    const d = deps(async () => {});
    expect(await processV3Reply(job(0), d)).toBe("sent");
    expect(H.audits).toHaveLength(1);
    expect(H.audits[0]).toMatchObject({
      action: "ai.reply_engine_v3_send",
      targetType: "conversation",
      targetId: "C",
      metadata: { turnId: "TURN", stageMs: { send: 750 }, outboxId: "M", providerMessageId: "wamid.9", attempt: 1 },
    });
    expect(d.alert).not.toHaveBeenCalled();
  });

  it("a failed try before the last is thrown back for BullMQ to retry, with no alert", async () => {
    H.rows = [{ status: "PENDING", externalMessageId: null, createdAt: created }, { status: "FAILED", externalMessageId: null, errorMessage: "timeout" }];
    const d = deps(async () => { throw new Error("WHATSAPP send failed - will retry"); });
    await expect(processV3Reply(job(3), d)).rejects.toThrow("will retry");
    expect(d.alert).not.toHaveBeenCalled();
    expect(H.audits).toEqual([]);
  });

  it("★ the fifth failed try alerts: log, Sentry, the admins' notification and a failure row", async () => {
    H.rows = [{ status: "PENDING", externalMessageId: null, createdAt: created }, { status: "FAILED", externalMessageId: null, errorMessage: "(#131000) Something went wrong" }];
    const d = deps(async () => { throw new Error("WHATSAPP send failed - will retry"); });
    expect(await processV3Reply(job(4), d)).toBe("failed");
    expect(d.alert).toHaveBeenCalledTimes(1);
    expect(H.reported[0]).toMatchObject({ domain: "action", service: "outgoing-worker", provider: "whatsapp", context: { turnId: "TURN", outboxId: "M", attempts: 5 } });
    expect(JSON.stringify(H.reported[0])).not.toContain("972500000000");
    expect(H.notified[0][1]).toMatchObject({ type: "tool.action_failed", tenantId: "T", data: { kind: "reply_send", reason: "(#131000) Something went wrong" }, metadata: { conversationId: "C" } });
    expect(H.audits[0]).toMatchObject({ action: "ai.reply_engine_v3_send_failed", metadata: { turnId: "TURN", outboxId: "M", attempts: 5 } });
  });

  it("a refusal the send path does not retry (no throw, FAILED) alerts at once", async () => {
    H.rows = [{ status: "PENDING", externalMessageId: null, createdAt: created }, { status: "FAILED", externalMessageId: null, errorMessage: "outside the 24h window" }];
    const d = deps(async () => {});
    expect(await processV3Reply(job(0), d)).toBe("failed");
    expect(d.alert).toHaveBeenCalledWith(expect.anything(), "outside the 24h window");
  });

  it("a row that is gone is not sent", async () => {
    const d = deps(async () => {});
    expect(await processV3Reply(job(0), d)).toBe("missing");
    expect(d.send).not.toHaveBeenCalled();
  });
});

describe("the v3 outbox ownership gate (the prod Alea bug)", () => {
  it("★ a team member took over between the turn and the send: no send, no alert, the row is marked not sent", async () => {
    H.rows = [{ status: "PENDING", externalMessageId: null, createdAt: created, metadata: { source: "ai_bot", engine: "v3" } }, { metadata: { source: "ai_bot", engine: "v3" } }];
    const d = deps(async () => {}, async () => "human");
    expect(await processV3Reply(job(0), d)).toBe("gated");
    expect(d.owner).toHaveBeenCalledWith("T", "C");
    expect(d.send).not.toHaveBeenCalled();
    expect(d.alert).not.toHaveBeenCalled();
    expect(H.notified).toEqual([]);
    expect(H.reported).toEqual([]);
    expect(H.audits).toEqual([]);
    expect(H.updates).toHaveLength(1);
    expect(H.updates[0]).toMatchObject({
      where: { id: "M" },
      data: { status: "FAILED", metadata: { source: "ai_bot", engine: "v3", sendError: { type: "AI_NOT_OWNER", retryable: false }, v3NotSent: { reason: "human", turnId: "TURN" } } },
    });
    expect(H.events[0]).toMatchObject({ event: "message:status", data: { messageId: "M", conversationId: "C", status: "FAILED" } });
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("[v3] outbox gated conv=C reason=human"));
  });

  it("gated on a later try too: an earlier try failed, then a person took over", async () => {
    H.rows = [{ status: "FAILED", externalMessageId: null, createdAt: created }, {}];
    const d = deps(async () => {}, async () => "assigned");
    expect(await processV3Reply(job(3), d)).toBe("gated");
    expect(d.send).not.toHaveBeenCalled();
    expect(d.alert).not.toHaveBeenCalled();
  });

  it("★ the handoff line is sent although the handover marked the conversation handed over", async () => {
    H.rows = [{ status: "PENDING", externalMessageId: null, createdAt: created, metadata: { source: "ai_bot", escalation: true } }, { status: "SENT", externalMessageId: "wamid.h" }];
    const d = deps(async () => {}, async () => "handed_over");
    expect(await processV3Reply(job(0), d)).toBe("sent");
    expect(d.send).toHaveBeenCalledTimes(1);
    expect(H.updates).toEqual([]);
  });

  it("the AI still owns it: sent as before", async () => {
    H.rows = [{ status: "PENDING", externalMessageId: null, createdAt: created }, { status: "SENT", externalMessageId: "wamid.o" }];
    const d = deps(async () => {});
    expect(await processV3Reply(job(0), d)).toBe("sent");
    expect(d.owner).toHaveBeenCalledTimes(1);
    expect(d.send).toHaveBeenCalledTimes(1);
  });

  it("a conversation that cannot be read is not sent: the read error goes back to BullMQ", async () => {
    H.rows = [{ status: "PENDING", externalMessageId: null, createdAt: created }];
    const d = deps(async () => {}, async () => { throw new Error("db down"); });
    await expect(processV3Reply(job(0), d)).rejects.toThrow("db down");
    expect(d.send).not.toHaveBeenCalled();
    expect(d.alert).not.toHaveBeenCalled();
  });

  it("on the last try a failed read is a final failure: alerted, never sent", async () => {
    H.rows = [{ status: "PENDING", externalMessageId: null, createdAt: created }];
    const d = deps(async () => {}, async () => { throw new Error("db down"); });
    expect(await processV3Reply(job(4), d)).toBe("failed");
    expect(d.send).not.toHaveBeenCalled();
    expect(d.alert).toHaveBeenCalledWith(expect.anything(), "ownership read failed: db down");
  });
});
