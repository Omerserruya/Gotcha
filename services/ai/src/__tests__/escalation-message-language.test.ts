/**
 * An employee's hand-over message starts in the business's language (2026-11-30, prod, Amazonas: the English default
 * on a Hebrew business, and a translation of it went out instead of the approved line).
 */
import { describe, it, expect, vi } from "vitest";
vi.mock("@chatcenter/shared", async (orig) => ({ ...((await orig()) as any) }));
import { escalationMessageFor, ESCALATION_MESSAGE, aiAgentCreationDefaults } from "../services/ai-agent-defaults";
import { HANDOFF_LINE } from "../services/reply-engine/engine";

describe("★ the hand-over message in the business's language", () => {
  it("the Hebrew default is the approved hand-over line, word for word", () => {
    expect(ESCALATION_MESSAGE.he).toBe(HANDOFF_LINE.he);
    expect(aiAgentCreationDefaults("he").escalationMessage).toBe(HANDOFF_LINE.he);
    expect(aiAgentCreationDefaults().escalationMessage).toBe(ESCALATION_MESSAGE.en);
  });
  it("a given message in the business's language is kept; one in another language is replaced", () => {
    expect(escalationMessageFor("he", "רגע, מעבירה לצוות שלנו.")).toBe("רגע, מעבירה לצוות שלנו.");
    expect(escalationMessageFor("he", "Let me connect you with a team member.")).toBe(HANDOFF_LINE.he);
    expect(escalationMessageFor("en", "Our team will take it from here.")).toBe("Our team will take it from here.");
    expect(escalationMessageFor("en", "מעבירים לצוות")).toBe(ESCALATION_MESSAGE.en);
    expect(escalationMessageFor("he", "")).toBe(HANDOFF_LINE.he);
  });
});
