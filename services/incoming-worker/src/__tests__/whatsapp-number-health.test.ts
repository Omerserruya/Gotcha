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

describe("★ calling errors never block messaging (2026-12-01, prod: 8 numbers BLOCKED/LIMITED on 138024 alone)", () => {
  const sip = { error_code: 138024, error_description: "WhatsApp Business calling cannot use SIP because it is not enabled", possible_solution: "Enable SIP" };
  it("a calling-only read: AVAILABLE and CONNECTED; a payment error beside it keeps LIMITED; unsubscribed stays degraded", async () => {
    const { numberHealthVerdict } = await import("../workers/channel-health.worker");
    const callingOnly = { can_send_message: "BLOCKED", entities: [{ entity_type: "PHONE_NUMBER", can_send_message: "BLOCKED", errors: [sip] }, { entity_type: "WABA", can_send_message: "AVAILABLE" }] };
    expect(numberHealthVerdict(callingOnly, { state: "DEGRADED", webhookSubscribed: true })).toEqual({ canSend: "AVAILABLE", next: "CONNECTED" });
    const withPayment = { can_send_message: "LIMITED", entities: [{ entity_type: "WABA", can_send_message: "LIMITED", errors: [sip, { error_code: 141006, error_description: "There is an error with the payment method. This will block business initiated conversations." }] }] };
    expect(numberHealthVerdict(withPayment, { state: "DEGRADED", webhookSubscribed: true })).toEqual({ canSend: "LIMITED", next: "DEGRADED" });
    expect(numberHealthVerdict(callingOnly, { state: "DEGRADED", webhookSubscribed: false }).next).toBe("DEGRADED");
    expect(numberHealthVerdict({ can_send_message: "BLOCKED", entities: [{ entity_type: "WABA", can_send_message: "BLOCKED" }] }, { state: "CONNECTED", webhookSubscribed: true }).canSend).toBe("BLOCKED");
  });
});
