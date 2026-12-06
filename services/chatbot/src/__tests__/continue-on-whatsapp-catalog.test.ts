/** "Continue on WhatsApp" in the automation catalogue (2026-11-27, item E). */
import { describe, it, expect } from "vitest";
import { validateAutomation, TRIGGER_NODE_TYPE, AUTOMATION_BRANCH_TYPES } from "../lib/automation-catalog";

const trigger = { type: "conversation_started", config: { channels: ["WEBCHAT"] } };
const graph = (after: any, mode: "phone" | "code" = "phone") => ({
  nodes: [{ id: "t", type: TRIGGER_NODE_TYPE, data: {} }, { id: "c", type: "continue_on_whatsapp", data: { mode } }, after],
  edges: [{ id: "e1", source: "t", target: "c" }, { id: "e2", source: "c", sourceHandle: "next", target: after.id }],
});
const codes = (g: any) => validateAutomation(trigger, g.nodes, g.edges).errors.map((e) => e.code);

describe("★ continue on WhatsApp step", () => {
  it("a template after it (phone) is allowed: the run is on WhatsApp now", () => {
    const g = graph({ id: "s", type: "send_message_template", data: { templateId: "tpl" } });
    expect(codes(g)).not.toContain("channel_not_supported");
    expect(codes(g)).not.toContain("template_only_after_whatsapp_continue");
  });
  it("a free-form message after it (phone) is refused: only a template reaches her", () => {
    expect(codes(graph({ id: "s", type: "send_message_text", data: { text: "hi" } }))).toContain("template_only_after_whatsapp_continue");
  });
  it("by link the run stays in the website chat: a text with the link is fine", () => {
    expect(codes(graph({ id: "s", type: "send_message_text", data: { text: "{{whatsapp_link}}" } }, "code"))).not.toContain("template_only_after_whatsapp_continue");
  });
  it("is a branching step with its three handles; a bad mode is refused", () => {
    expect(AUTOMATION_BRANCH_TYPES.has("continue_on_whatsapp")).toBe(true);
    const g = graph({ id: "s", type: "send_message_template", data: { templateId: "tpl" } });
    g.nodes[1].data.mode = "carrier-pigeon";
    expect(codes(g)).toContain("missing_config");
  });
});
