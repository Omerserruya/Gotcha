/**
 * A WhatsApp number's state follows its health, read again on the health tick (2026-11-30, prod: all 8 numbers
 * DEGRADED with can_send_message BLOCKED from the read taken just after registration, while traffic flowed).
 */
import { describe, it, expect } from "vitest";
import { deriveNumberState } from "../workers/channel-health.worker";

describe("★ the number's state from its health now", () => {
  it("subscribed and sending: connected; limited: degraded with a warning; blocked or unsubscribed: degraded", () => {
    expect(deriveNumberState({ state: "DEGRADED", webhookSubscribed: true, canSendMessage: "AVAILABLE" })).toBe("CONNECTED");
    expect(deriveNumberState({ state: "DEGRADED", webhookSubscribed: true, canSendMessage: null })).toBe("CONNECTED");
    expect(deriveNumberState({ state: "CONNECTED", webhookSubscribed: true, canSendMessage: "LIMITED" })).toBe("DEGRADED");
    expect(deriveNumberState({ state: "CONNECTED", webhookSubscribed: true, canSendMessage: "BLOCKED" })).toBe("DEGRADED");
    expect(deriveNumberState({ state: "CONNECTED", webhookSubscribed: false, canSendMessage: "AVAILABLE" })).toBe("DEGRADED");
  });
  it("never moves a number in onboarding, waiting on the customer, failed or disconnected", () => {
    for (const state of ["ONBOARDING", "ACTION_REQUIRED", "FAILED", "DISCONNECTED"]) expect(deriveNumberState({ state, webhookSubscribed: true, canSendMessage: "AVAILABLE" }), state).toBeNull();
  });
});
