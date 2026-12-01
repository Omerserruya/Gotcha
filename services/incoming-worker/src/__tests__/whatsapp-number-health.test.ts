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
    expect(numberHealthVerdict(withPayment, { state: "DEGRADED", webhookSubscribed: true })).toEqual({ canSend: "LIMITED", next: "DEGRADED", lastError: "There is an error with the payment method. This will block business initiated conversations." });
    expect(numberHealthVerdict(callingOnly, { state: "DEGRADED", webhookSubscribed: false }).next).toBe("DEGRADED");
    expect(numberHealthVerdict({ can_send_message: "BLOCKED", entities: [{ entity_type: "WABA", can_send_message: "BLOCKED" }] }, { state: "CONNECTED", webhookSubscribed: true }).canSend).toBe("BLOCKED");
  });
});

describe("★ the number's lastError tells the true reason (2026-12-01, prod: 5 DEGRADED numbers still said \"not reaching\" while inbound flowed)", () => {
  const sip = { error_code: 138024, error_description: "WhatsApp Business calling cannot use SIP because it is not enabled" };
  const PAY = "There is an error with the payment method. This will block business initiated conversations.";
  const VERIFY = "The business is not verified.";
  const payment = { can_send_message: "BLOCKED", entities: [{ entity_type: "PHONE_NUMBER", can_send_message: "AVAILABLE" }, { entity_type: "WABA", can_send_message: "BLOCKED", errors: [sip, { error_code: 141006, error_description: PAY }] }] };
  it("DEGRADED and subscribed: the \"not reaching\" sentence goes and Meta's own reason takes its place", async () => {
    const { numberHealthVerdict, NOT_REACHING_SENTENCE } = await import("../workers/channel-health.worker");
    const v = numberHealthVerdict(payment, { state: "DEGRADED", webhookSubscribed: true, lastError: NOT_REACHING_SENTENCE });
    expect(v.next).toBe("DEGRADED");
    expect(v.lastError).toBe(PAY);
    const noReason = numberHealthVerdict({ can_send_message: "LIMITED", entities: [{ entity_type: "BUSINESS", can_send_message: "LIMITED" }] }, { state: "DEGRADED", webhookSubscribed: true, lastError: NOT_REACHING_SENTENCE });
    expect(noReason).toMatchObject({ next: "DEGRADED", lastError: null });
  });
  it("a calling-only read: CONNECTED and the sentence cleared", async () => {
    const { numberHealthVerdict, NOT_REACHING_SENTENCE } = await import("../workers/channel-health.worker");
    const callingOnly = { can_send_message: "BLOCKED", entities: [{ entity_type: "PHONE_NUMBER", can_send_message: "BLOCKED", errors: [sip] }] };
    expect(numberHealthVerdict(callingOnly, { state: "DEGRADED", webhookSubscribed: true, lastError: NOT_REACHING_SENTENCE })).toEqual({ canSend: "AVAILABLE", next: "CONNECTED", lastError: null });
  });
  it("unsubscribed keeps the sentence (it is true); another writer's error is never touched", async () => {
    const { numberHealthVerdict, NOT_REACHING_SENTENCE } = await import("../workers/channel-health.worker");
    expect(numberHealthVerdict(payment, { state: "DEGRADED", webhookSubscribed: false, lastError: NOT_REACHING_SENTENCE }).lastError).toBeUndefined();
    expect(numberHealthVerdict(payment, { state: "DEGRADED", webhookSubscribed: true, lastError: "GOTCHA's access to this number needs renewing. Reconnect it." }).lastError).toBeUndefined();
  });
  it("its own Meta sentence from the last read follows Meta: replaced when the reason changes, cleared when it goes, kept when the same", async () => {
    const { numberHealthVerdict } = await import("../workers/channel-health.worker");
    const verify = { can_send_message: "LIMITED", entities: [{ entity_type: "BUSINESS", can_send_message: "LIMITED", errors: [{ error_code: 141010, error_description: VERIFY }] }] };
    expect(numberHealthVerdict(verify, { state: "DEGRADED", webhookSubscribed: true, lastError: PAY, healthSnapshot: payment }).lastError).toBe(VERIFY);
    expect(numberHealthVerdict({ can_send_message: "AVAILABLE", entities: [] }, { state: "DEGRADED", webhookSubscribed: true, lastError: PAY, healthSnapshot: payment })).toMatchObject({ next: "CONNECTED", lastError: null });
    expect(numberHealthVerdict(payment, { state: "DEGRADED", webhookSubscribed: true, lastError: PAY, healthSnapshot: payment }).lastError).toBeUndefined();
  });
});
