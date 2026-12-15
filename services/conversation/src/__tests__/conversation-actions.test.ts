/**
 * The customer card's after-conversation timeline (2026-12-13): request rows as card lines, and the summary state.
 */
import { describe, it, expect } from "vitest";
import { projectAction, summaryState, integrationOfTool, kindForLabel, SUMMARY_STALE_MS, teamQuestionAction, handoverAction, tagAction, cardAction, dedupeHandovers, type ConversationAction } from "../lib/conversation-actions";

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

describe("★ lines from other records (2026-12-15, Frontend contract)", () => {
  const names = new Map([["u1", "Dana"]]);
  const nameOf = (id: string) => names.get(id) ?? null;
  it("team_question: live, done, internal; the question from metadata.teamQuestion", () => {
    expect(teamQuestionAction({ id: "m1", createdAt: "2026-12-15T10:00:00Z", metadata: { systemEvent: "team_question", teamQuestion: "  Is the blue one back? " } })).toEqual({
      id: "tq_m1", phase: "live", kind: "team_question", status: "done", integration: "internal", labelKey: "team_question", tool: "team_question",
      detail: { question: "Is the blue one back?" }, at: "2026-12-15T10:00:00.000Z",
    });
    expect(teamQuestionAction({ id: "m2", createdAt: "2026-12-15T10:00:00Z", metadata: {} })).toBeNull();
  });
  it("★ handover: toName is the person who now drives (claimed or replied), never another actor", () => {
    expect(handoverAction({ id: "h1", toHandler: "human", actorUserId: "u1", reason: "takeover", at: "2026-12-15T10:00:00Z" }, nameOf)?.detail).toEqual({ handoverTo: "human", toName: "Dana" });
    expect(handoverAction({ id: "h1", toHandler: "human", actorUserId: "u1", reason: "human_replied", at: "2026-12-15T10:00:00Z" }, nameOf)?.detail).toEqual({ handoverTo: "human", toName: "Dana" });
    // A manager stopping the AI, or an escalation: the actor is not the target, and the table names no target.
    expect(handoverAction({ id: "h1", toHandler: "human", actorUserId: "u1", reason: "ai_stopped", at: "2026-12-15T10:00:00Z" }, nameOf)?.detail).toEqual({ handoverTo: "human", toName: null });
    expect(handoverAction({ id: "h1", toHandler: "human", actorUserId: "u1", reason: "escalation", at: "2026-12-15T10:00:00Z" }, nameOf)?.detail).toEqual({ handoverTo: "human", toName: null });
    expect(handoverAction({ id: "h2", toHandler: "human", actorUserId: null, at: "2026-12-15T10:00:00Z" }, nameOf)?.detail).toEqual({ handoverTo: "human", toName: null });
    expect(handoverAction({ id: "h3", toHandler: "ai_agent", at: "2026-12-15T10:00:00Z" }, nameOf)?.detail).toEqual({ handoverTo: "ai_agent" });
    expect(handoverAction({ id: "h4", toHandler: "weird", at: "2026-12-15T10:00:00Z" }, nameOf)).toBeNull();
    expect(handoverAction({ id: "h1", toHandler: "flow", at: "2026-12-15T10:00:00Z" }, nameOf)).toMatchObject({ phase: "live", kind: "handover", status: "done", integration: "internal" });
  });
  it("tag_added: the tag name, byName the person, null for the AI", () => {
    expect(tagAction({ key: "c_t", tagName: "VIP", addedBy: "u1", addedAt: "2026-12-15T10:00:00Z" }, nameOf)).toMatchObject({ kind: "tag_added", status: "done", detail: { tag: "VIP", byName: "Dana" } });
    expect(tagAction({ key: "c_t", tagName: "VIP", addedBy: "ai", addedAt: "2026-12-15T10:00:00Z" }, nameOf).detail).toEqual({ tag: "VIP", byName: null });
    expect(tagAction({ key: "c_t", tagName: "VIP", addedBy: "ai_agent", addedAt: "2026-12-15T10:00:00Z" }, nameOf).detail).toEqual({ tag: "VIP", byName: null });
    expect(kindForLabel("tagging_customer")).toBe("tag_added");
  });
  it("★ the AI's tag tool: one line, the tag from its own tag argument (it tags the store, not GOTCHA's tag tables)", () => {
    const row = (tool: string, args: any) => ({ id: "r9", conversationId: "c1", tool, status: "completed", args, proposedBy: { mode: "chat" }, proposedAt: "2026-12-15T10:00:00Z" });
    const opts = { includeLookups: false, fieldLabels: new Map(), approvalFor: () => undefined };
    expect(projectAction(row("shopify.add_tag", { customer_id: "gid://x", tag: " VIP " }), opts)).toMatchObject({ kind: "tag_added", detail: { tag: "VIP" } });
    expect(projectAction(row("shopify.add_tag", { customer_id: "gid://x" }), opts)?.detail).toEqual({});
    // A tag taken off is not a tag added.
    expect(projectAction(row("shopify.remove_tag", { customer_id: "gid://x", tag: "VIP" }), opts)).toMatchObject({ kind: "crm_update", detail: {} });
    // Nothing else of a live row's args comes out.
    expect(JSON.stringify(projectAction(row("shopify.add_tag", { customer_id: "gid://secret", tag: "VIP" }), opts))).not.toContain("secret");
  });
  it("card_sent: live, done, internal", () => {
    expect(cardAction({ id: "m9", messageType: "woo_product_carousel", createdAt: "2026-12-15T10:00:00Z" })).toMatchObject({ id: "card_m9", phase: "live", kind: "card_sent", status: "done", integration: "internal", tool: "woo_product_carousel" });
  });
  it("★ one hand-over, one line: the table row within 60 s drops the AI's tool line; a far one stays", () => {
    const tool = (id: string, at: string): ConversationAction => ({ id, phase: "live", kind: "handover", status: "done", integration: "internal", labelKey: "handing_to_team", tool: "escalate_to_human", detail: {}, at });
    const row = handoverAction({ id: "h1", toHandler: "human", actorUserId: "u1", at: "2026-12-15T10:00:30Z" }, nameOf)!;
    const out = dedupeHandovers([tool("r1", "2026-12-15T10:00:00Z"), row, tool("r2", "2026-12-15T11:00:00Z")]);
    expect(out.map((a) => a.id)).toEqual(["ho_h1", "r2"]);
    expect(dedupeHandovers([tool("r1", "2026-12-15T10:00:00Z")]).map((a) => a.id)).toEqual(["r1"]);
  });
});
