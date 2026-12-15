/**
 * The customer card's after-conversation timeline (2026-12-13): request rows as card lines, and the summary state.
 */
import { describe, it, expect } from "vitest";
import { projectAction, summaryState, integrationOfTool, kindForLabel, SUMMARY_STALE_MS } from "../lib/conversation-actions";

const none = { includeLookups: false, fieldLabels: new Map<string, string>(), approvalFor: () => undefined };
const at = new Date("2026-12-13T20:00:00.000Z");

describe("a request row as a line", () => {
  it("an after-close row carries its kind, integration and display-safe detail, field labels when known", () => {
    const a = projectAction({
      id: "pca_1", conversationId: "c1", tool: "hubspot.update_contact", status: "completed", error: null,
      proposedBy: { mode: "post-chat", system: "post-conversation" },
      args: { kind: "crm_update", integration: "hubspot", detail: { fields: ["budget", "timeline"], secret: "x" } },
      proposedAt: at, startedAt: at, completedAt: at,
    }, { ...none, fieldLabels: new Map([["budget", "Budget"]]) });
    expect(a).toEqual({
      id: "pca_1", phase: "after", kind: "crm_update", status: "done", integration: "hubspot", labelKey: "saving_customer",
      tool: "hubspot.update_contact", detail: { fields: [{ key: "budget", label: "Budget" }, { key: "timeline" }] }, at: at.toISOString(),
    });
  });

  it("a skipped after-close task keeps its title and reason code; a free-text error never goes out", () => {
    const base = {
      id: "pca_2", conversationId: "c1", tool: "internal.create_task", proposedBy: { mode: "post-call" },
      args: { kind: "task", integration: "internal", detail: { title: "Send the quote" } }, proposedAt: at,
    };
    expect(projectAction({ ...base, status: "skipped", error: "no_crm_connected" }, none)).toMatchObject({ status: "skipped", reason: "no_crm_connected", detail: { title: "Send the quote" } });
    expect(projectAction({ ...base, status: "failed", error: "Customer Dana 0501234567 not found" }, none)?.reason).toBeUndefined();
  });

  it("a live row: kind from its label, integration from its prefix, no detail, never its args", () => {
    const a = projectAction({
      id: "r1", conversationId: "c1", tool: "monday.create_item", status: "failed", error: "boom with a name",
      proposedBy: { mode: "chat" }, args: { name: "Dana" }, proposedAt: at,
    }, none);
    expect(a).toMatchObject({ phase: "live", integration: "monday", detail: {}, reason: "failed", status: "failed" });
    expect(JSON.stringify(a)).not.toContain("Dana");
  });

  it("live lookups only when asked", () => {
    const row = { id: "r2", conversationId: "c1", tool: "woocommerce.list_products", status: "completed", proposedBy: { mode: "chat" }, proposedAt: at };
    expect(projectAction(row, none)).toBeNull();
    expect(projectAction(row, { ...none, includeLookups: true })?.kind).toBe("lookup");
  });

  it("a live proposal awaiting approval links its pending approval", () => {
    const a = projectAction(
      { id: "r3", conversationId: "c1", tool: "shopify.process_refund", status: "proposed", proposedBy: { mode: "chat" }, proposedAt: at },
      { ...none, approvalFor: (c, t) => (c === "c1" && t === "shopify.process_refund" ? "ap1" : undefined) },
    );
    expect(a).toMatchObject({ status: "awaiting_approval", reason: "requires_approval", approvalId: "ap1", kind: "order_action" });
  });

  it("helpers", () => {
    expect(integrationOfTool("schedule_followup")).toBe("internal");
    expect(integrationOfTool("Zoho.create_task")).toBe("zoho");
    expect(kindForLabel("working")).toBe("tool");
  });
});

describe("the summary state", () => {
  it("done with its text; null when never started", () => {
    expect(summaryState({ finalSummary: " Asked about prices. ", completedAt: at }, null)).toEqual({ status: "done", text: "Asked about prices.", at: at.toISOString() });
    expect(summaryState(null, null)).toBeNull();
    expect(summaryState({ status: "running", meta: {} }, null)).toBeNull();
  });

  it("a chat run's claim: running while fresh, failed once stale", () => {
    const now = at.getTime();
    expect(summaryState({ meta: { postChatClaimAt: at.toISOString() } }, null, now + 1000)?.status).toBe("running");
    expect(summaryState({ meta: { postChatClaimAt: at.toISOString() } }, null, now + SUMMARY_STALE_MS + 1)).toMatchObject({ status: "failed", reason: "no_summary" });
  });

  it("a call's stage", () => {
    expect(summaryState(null, { stage: "CRM_WRITTEN", startedAt: at })?.status).toBe("running");
    expect(summaryState(null, { stage: "FAILED", finishedAt: at })).toMatchObject({ status: "failed", reason: "pipeline_failed" });
    expect(summaryState({ finalSummary: "Called back." }, { stage: "FAILED" })?.status).toBe("done");
  });
});
