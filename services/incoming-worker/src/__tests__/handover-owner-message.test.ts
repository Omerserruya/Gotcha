/**
 * Per channel account, a hand-over in "message" mode says the owner's text in place of the engine's fixed line
 * (2026-11-30). A step's own hand-over message still wins (escalateToHuman reads it first).
 */
import { describe, it, expect, vi } from "vitest";
vi.mock("@chatcenter/shared", async (orig) => ({ ...((await orig()) as any) }));
import { withOwnerHandoverMessage, ENGINE_HANDOFF_LINES } from "@chatcenter/shared";
import { handoverCustomerLine, noPersonLineFor } from "../workers/v3-turn.worker";

const OWNER = "תודה! נציגה תחזור אלייך עד סוף היום.";
describe("★ the owner's hand-over message", () => {
  it("replaces the fixed line, keeps the statement before it, stands alone with no reply", () => {
    expect(withOwnerHandoverMessage(ENGINE_HANDOFF_LINES[0], OWNER)).toBe(OWNER);
    expect(withOwnerHandoverMessage(`ההזמנה עדיין במחסן. ${ENGINE_HANDOFF_LINES[0]}`, OWNER)).toBe(`ההזמנה עדיין במחסן. ${OWNER}`);
    expect(withOwnerHandoverMessage("", OWNER)).toBe(OWNER);
    expect(withOwnerHandoverMessage("ההזמנה עדיין במחסן.", OWNER)).toBe(`ההזמנה עדיין במחסן. ${OWNER}`);
  });
  it("only in message mode; inbox, none-yet and no setting keep the engine's line", () => {
    const line = `ההזמנה במחסן. ${ENGINE_HANDOFF_LINES[0]}`;
    expect(handoverCustomerLine({ mode: "message", message: OWNER }, line)).toBe(`ההזמנה במחסן. ${OWNER}`);
    expect(handoverCustomerLine({ mode: "inbox", message: OWNER }, line)).toBe(line);
    expect(handoverCustomerLine({ mode: "message", message: null }, line)).toBe(line);
    expect(handoverCustomerLine(undefined, line)).toBe(line);
  });
});

describe("★ \"none\": the worker never escalates; what the customer is told (2026-12-09)", () => {
  it("the no-person line in the reply's language; nothing when the brain failed", () => {
    expect(noPersonLineFor("ai_decided", `ההזמנה במחסן. ${ENGINE_HANDOFF_LINES[0]}`)).toBe("בצ'אט הזה אין מענה של נציג אנושי, אבל אני כאן ואשמח לעזור ככל שאפשר.");
    expect(noPersonLineFor("ai_decided", "A person from the team will continue with you here.")).toMatch(/^There's no live agent/);
    expect(noPersonLineFor("ai_service_failure", "x")).toBeNull();
  });
});

describe("★ \"none\" on the legacy path: escalateToHuman never escalates there (2026-12-09)", () => {
  it("the line unless the AI itself could not answer; an ask for a person is alerted", async () => {
    const { noPersonLineForCase, noPersonAlertForCase } = await import("../services/ai-bot.service");
    expect(noPersonLineForCase("customer_requested_human", "אני רוצה נציג")).toBe("בצ'אט הזה אין מענה של נציג אנושי, אבל אני כאן ואשמח לעזור ככל שאפשר.");
    expect(noPersonLineForCase("ai_decided", "I want a human")).toMatch(/^There's no live agent/);
    for (const c of ["ai_service_failure", "agent_paused", "billing_blocked:ai_units"]) expect(noPersonLineForCase(c, "x")).toBeNull();
    expect(noPersonAlertForCase("customer_requested_human")).toBe("asked_for_person");
    expect(noPersonAlertForCase("ai_decided")).toBeNull();
  });
});
