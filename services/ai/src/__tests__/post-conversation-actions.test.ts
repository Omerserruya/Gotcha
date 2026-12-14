/**
 * The durable record of what the post-conversation pipeline did (2026-12-13), in tool_execution_requests.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const upsert = vi.fn(async (_a: any) => ({}));
vi.mock("@chatcenter/shared", () => ({ prisma: { toolExecutionRequest: { upsert: (a: any) => upsert(a) } } }));

import {
  recordPostConversationAction,
  recordIntelIngest,
  recordVendorPatch,
  recordCloseActivity,
  reasonCode,
  postActionId,
  statusFromExecution,
  isNowhereReason,
  POST_ACTION_REASON_CODES,
} from "../services/post-conversation-actions.service";

beforeEach(() => upsert.mockClear());

const rows = () => upsert.mock.calls.map((c) => c[0].create);

describe("recording one action", () => {
  it("writes a post-conversation row with a display-safe payload, idempotent by (conversation, kind, key)", async () => {
    await recordPostConversationAction({
      tenantId: "t1", conversationId: "c1", phase: "post-chat", kind: "task", key: "send the quote", verb: "create_task",
      integration: "HubSpot", status: "completed", detail: { title: "x".repeat(300), fields: ["a"], dueAt: "2026-12-20T10:00:00Z" },
    });
    const call = upsert.mock.calls[0][0];
    expect(call.where.id).toBe(postActionId("c1", "task", "send the quote"));
    expect(call.create).toMatchObject({
      tenantId: "t1", conversationId: "c1", tool: "hubspot.create_task", status: "completed", error: null,
      proposedBy: { mode: "post-chat", system: "post-conversation" },
      args: { kind: "task", integration: "hubspot", detail: { fields: ["a"], dueAt: "2026-12-20T10:00:00.000Z" } },
    });
    expect(call.create.args.detail.title.length).toBe(140);
    // A retry overwrites the same row.
    expect(call.update.status).toBe("completed");
  });

  it("never throws", async () => {
    upsert.mockRejectedValueOnce(new Error("db down"));
    await expect(recordPostConversationAction({ tenantId: "t", conversationId: "c", phase: "post-call", kind: "note", verb: "create_note", integration: "internal", status: "failed" })).resolves.toBeUndefined();
  });

  it("free-text reasons become fixed codes, and every code is listed", () => {
    expect(reasonCode("policy requires approval (catalog=always)")).toBe("requires_approval");
    expect(reasonCode("no-crm-link")).toBe("no_crm_link");
    expect(reasonCode("hubspot_401: unauthorized")).toBe("crm_auth_failed");
    expect(reasonCode("Customer Dana 0501234567 exploded")).toBe("failed");
    for (const r of ["no-crm-adapter", "duplicate-pending", "no active channelAccount for channel X", "timeout", "429 rate"]) {
      expect(POST_ACTION_REASON_CODES).toContain(reasonCode(r) as any);
    }
  });

  it("an approval gate is awaiting approval; other skips are skipped", () => {
    expect(statusFromExecution({ ok: false, skipped: true, skipReason: "policy requires approval" })).toBe("proposed");
    expect(statusFromExecution({ ok: false, skipped: true, skipReason: "policy violation" })).toBe("skipped");
    expect(statusFromExecution({ ok: false })).toBe("failed");
    expect(isNowhereReason("no-crm-link")).toBe(true);
    expect(isNowhereReason("note-failed:x")).toBe(false);
  });
});

describe("the pipeline's lines", () => {
  const rec = (phase: "post-chat" | "post-call" = "post-chat") => (a: any) => recordPostConversationAction({ tenantId: "t1", conversationId: "c1", phase, ...a });

  it("the internal profile update names the fields that landed, and those waiting for review", async () => {
    await recordIntelIngest(rec(), { ok: true, written: 2, reviewed: 1, writtenKeys: ["budget", "city"], reviewedKeys: ["phone_type"] });
    expect(rows().map((r) => [r.status, r.args.detail.fields])).toEqual([["completed", ["budget", "city"]], ["proposed", ["phone_type"]]]);
    upsert.mockClear();
    await recordIntelIngest(rec(), { ok: true, written: 0, reviewed: 0 });
    expect(upsert).not.toHaveBeenCalled();
  });

  it("the vendor patch: no line without a CRM, a line per update and status change otherwise", async () => {
    await recordVendorPatch(rec(), "internal", { ok: false, outcome: "skipped", reason: "no-crm-link" }, { budget: 1 }, { to: "qualified" });
    expect(upsert).not.toHaveBeenCalled();
    await recordVendorPatch(rec(), "zoho", { ok: true, outcome: "update" }, { budget: 1, status: "qualified" }, { to: "qualified" });
    expect(rows().map((r) => [r.tool, r.args.kind, r.args.detail])).toEqual([
      ["zoho.update_contact", "crm_update", { fields: ["budget"] }],
      ["zoho.update_contact", "status_change", { statusTo: "qualified" }],
    ]);
  });

  it("the CRM close activity: a real attempt is a line; a skip is not", async () => {
    await recordCloseActivity("t1", "c1", "post-call", { status: "skipped", synced: false, reason: "no_crm_configured" });
    expect(upsert).not.toHaveBeenCalled();
    await recordCloseActivity("t1", "c1", "post-call", { status: "ok", synced: true, vendor: "salesforce" });
    expect(rows()[0]).toMatchObject({ tool: "salesforce.create_activity_note", status: "completed", proposedBy: { mode: "post-call" } });
  });
});
