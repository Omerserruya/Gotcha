/**
 * A replay's audit rows say they are a replay (2026-11-30: replays of Teva's turn wrote adapter.err and ai.responded
 * rows into the real tenant's audit log, indistinguishable from live turns).
 */
import { describe, it, expect, vi } from "vitest";
const rows: any[] = [];
vi.mock("@chatcenter/shared", async (orig) => ({ ...((await orig()) as any), prisma: { auditLog: { create: vi.fn(async (a: any) => { rows.push(a.data); return {}; }) } } }));
import { platformPaidScope, auditLaneTag } from "../services/run-lane";
import { platformPaidScope as fromAiService } from "../services/ai.service";
import { logAudit } from "../services/audit.service";

describe("★ replay audit rows are tagged lane=replay", () => {
  it("one scope instance for ai.service and the audit writers", () => {
    expect(fromAiService).toBe(platformPaidScope);
  });
  it("inside a replay the tag is set; outside, and in other platform-paid runs, nothing", async () => {
    expect(auditLaneTag()).toEqual({});
    await platformPaidScope.run({ reason: "reply_engine_replay" }, async () => { expect(auditLaneTag()).toEqual({ lane: "replay" }); });
    await platformPaidScope.run({ reason: "conversation_classify" }, async () => { expect(auditLaneTag()).toEqual({}); });
  });
  it("logAudit writes the tag into the row's metadata in a replay only", async () => {
    rows.length = 0;
    await logAudit({ tenantId: "t1", actor: { type: "ai" }, action: "ai.responded", metadata: { model: "m" } } as any);
    await platformPaidScope.run({ reason: "reply_engine_replay" }, () => logAudit({ tenantId: "t1", actor: { type: "ai" }, action: "ai.responded", metadata: { model: "m" } } as any));
    await logAudit({ tenantId: "t1", actor: { type: "ai" }, action: "x" } as any);
    expect(rows[0].metadata).toEqual({ model: "m" });
    expect(rows[1].metadata).toEqual({ model: "m", lane: "replay" });
    expect(rows[2].metadata).toBeUndefined();
  });
});
