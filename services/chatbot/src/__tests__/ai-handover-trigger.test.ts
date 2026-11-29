/** "When the AI employee hands over to a person" (ai_handover, 2026-11-26, Omer: NE'A), in the automation catalogue. */
import { describe, it, expect } from "vitest";
import { TRIGGER_TYPES, normalizeTrigger, triggerAvailability } from "../lib/automation-catalog";

describe("★ ai_handover in the catalogue", () => {
  it("a known, live trigger type", () => {
    expect(TRIGGER_TYPES).toContain("ai_handover");
    expect(triggerAvailability("ai_handover", { voiceConnected: false })).toEqual({ available: true, reason: null });
  });
  it("its config: channels, one number, the employees; nothing else kept; absent is any", () => {
    // Since 2026-11-29 the one number is saved as the list of chosen accounts, which decides alone (the types go).
    expect(normalizeTrigger({ type: "ai_handover", config: { channels: ["WHATSAPP"], channelAccountId: "wa1", aiAgentIds: ["noa"], keywords: ["x"] } }))
      .toEqual({ type: "ai_handover", config: { channelAccountIds: ["wa1"], aiAgentIds: ["noa"] } });
    expect(normalizeTrigger({ type: "ai_handover", config: { channels: ["WHATSAPP"], aiAgentIds: ["noa"] } }))
      .toEqual({ type: "ai_handover", config: { channels: ["WHATSAPP"], aiAgentIds: ["noa"] } });
    expect(normalizeTrigger({ type: "ai_handover", config: {} })).toEqual({ type: "ai_handover", config: {} });
    expect(() => normalizeTrigger({ type: "ai_handover", config: { channelAccountId: 5 } })).toThrow();
  });
});
