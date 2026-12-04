/** Order verification codes (2026-12-04): sent in the store's name, never kept in the send log; the team's quiet alert. */
import { describe, it, expect } from "vitest";
import { fromHeader } from "../services/email-sender.worker";
import { renderTemplate } from "../services/templates";

describe("the code email's From", () => {
  it("★ the store's name on the platform's own address; the address is never the job's", () => {
    expect(fromHeader("GOTCHA <noreply@gotcha.co.il>", "Demo Store")).toEqual({ name: "Demo Store", address: "noreply@gotcha.co.il" });
    expect(fromHeader("noreply@gotcha.co.il", "Demo Store")).toEqual({ name: "Demo Store", address: "noreply@gotcha.co.il" });
  });
  it("no name: the configured sender as it is; header characters are taken out of a name", () => {
    expect(fromHeader("GOTCHA <noreply@gotcha.co.il>", undefined)).toBe("GOTCHA <noreply@gotcha.co.il>");
    expect(fromHeader("noreply@gotcha.co.il", "Evil\r\nBcc: x@y.z <a>")).toEqual({ name: "Evil Bcc: x@y.z a", address: "noreply@gotcha.co.il" });
  });
});

describe("the quiet hand-over's alert says what to do", () => {
  const ev: any = { id: "e1", type: "conversation.escalated", tenantId: "t1", data: { reason: "order_verification_undeliverable" }, metadata: { conversationId: "c1", timestamp: new Date().toISOString() } };
  it("Hebrew and English", () => {
    expect(renderTemplate(ev, "en")).toMatchObject({ title: "An order verification code could not be sent", body: "A customer asked for order details, and the verification code could not be delivered. Reply to them in the conversation." });
    expect(renderTemplate(ev, "he").body).toBe("לקוח ביקש פרטים על הזמנה, ולא ניתן היה לשלוח לו קוד אימות. אפשר לענות לו בשיחה.");
  });
  it("any other escalation reads as before", () => {
    expect(renderTemplate({ ...ev, data: { reason: "ai_decided" } }, "en").body).toBe("A conversation was escalated to a human. Reason: ai_decided.");
  });
});
