/** The owner's alert on a chat with no live agent (2026-12-09): its own wording, never "escalated to a human". */
import { describe, it, expect } from "vitest";
import { renderTemplate } from "../services/templates";
import { templateParams } from "../services/platform-whatsapp";

const ev = (reason: string) => ({ id: "e", type: "conversation.escalated", tenantId: "T", data: { reason }, metadata: { conversationId: "C" } }) as any;
describe("★ no-person alert wording", () => {
  it("a person asked for, a damaged item: titles in both languages, no hand-over claim", () => {
    expect(renderTemplate(ev("no_person:asked_for_person"), "he").title).toBe("לקוח ביקש לדבר עם נציג");
    expect(renderTemplate(ev("no_person:damaged_item"), "en").title).toBe("A customer reported a damaged item");
    expect(renderTemplate(ev("no_person:asked_for_person"), "en").body).not.toMatch(/escalated/i);
  });
  it("the WhatsApp alert reads the reason, not the code", () => {
    expect(templateParams("conversation.escalated", { reason: "no_person:damaged_item" }, "he").join()).not.toContain("no_person");
  });
});
