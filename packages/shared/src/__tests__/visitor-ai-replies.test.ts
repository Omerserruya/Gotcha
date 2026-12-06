import { describe, it, expect } from "vitest";
import { visitorAiReplies, AI_REPLIES_ROUTING_GRACE_MS } from "../lib/shopify-live-chat";

const now = 1_000_000_000;
const old = new Date(now - AI_REPLIES_ROUTING_GRACE_MS - 1);
const fresh = new Date(now - 1_000);

describe("visitorAiReplies (2026-12-02)", () => {
  it("a person or the team: false, whatever else holds", () => {
    for (const c of [{ isHandedOver: true }, { assignedAgentId: "u1" }, { handledBy: "human" }, { isHandedOver: true, handledBy: "ai_agent" }])
      expect(visitorAiReplies(c, old, now)).toBe(false);
  });
  it("an AI employee, a flow or an automation: true", () => {
    for (const c of [{ handledBy: "ai_agent" }, { handledBy: "awaiting_approval" }, { assignedAiAgentId: "e1" }, { chatbotNodeId: "n" }, { automationRunId: "r" }])
      expect(visitorAiReplies(c, old, now)).toBe(true);
  });
  it("nothing holds it: true before her first message and within the grace, false after", () => {
    expect(visitorAiReplies({}, null, now)).toBe(true);
    expect(visitorAiReplies({}, fresh, now)).toBe(true);
    expect(visitorAiReplies({ handledBy: null }, old, now)).toBe(false);
  });
});
