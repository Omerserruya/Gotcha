/** The employee's "offer to continue on WhatsApp" setting (2026-11-27, item E). */
import { describe, it, expect } from "vitest";
import { parseWhatsappContinue, readWhatsappContinue } from "../services/whatsapp-continue.service";

describe("★ whatsappContinue setting", () => {
  it("parses the three whens; the rule only with custom, trimmed; refuses the malformed", () => {
    expect(parseWhatsappContinue({ enabled: true, when: "on_handover", rule: "x" })).toEqual({ ok: true, value: { enabled: true, when: "on_handover" } });
    expect(parseWhatsappContinue({ enabled: true, when: "custom", rule: "  after a price question  " })).toEqual({ ok: true, value: { enabled: true, when: "custom", rule: "after a price question" } });
    for (const bad of [null, [], { enabled: "yes", when: "on_handover" }, { enabled: true, when: "always" }, { enabled: true, when: "custom" }, { enabled: true, when: "custom", rule: "x".repeat(501) }]) expect(parseWhatsappContinue(bad).ok).toBe(false);
  });
  it("reads leniently: off when missing or malformed", () => {
    expect(readWhatsappContinue(null)).toEqual({ enabled: false, when: "visitor_asks" });
    expect(readWhatsappContinue({ whatsappContinue: { enabled: true, when: "custom", rule: "r" } })).toEqual({ enabled: true, when: "custom", rule: "r" });
    expect(readWhatsappContinue({ whatsappContinue: { enabled: 1, when: "bogus" } })).toEqual({ enabled: false, when: "visitor_asks" });
  });
});
