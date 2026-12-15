/** Brand voice: critique, don't copy (2026-12-15, Support item 4: a learned voice said "עד 5 מילים" and "אני מזכה אותך"). */
import { describe, it, expect } from "vitest";
import { criticisedVoice, voiceLineAllowed, VOICE_SYSTEM_PROMPT, VoiceSchema } from "../services/historical-intelligence/brand-voice.stage";

describe("brand voice critique", () => {
  it("a word limit is never a voice line", () => {
    for (const l of ["- תשובות קצרות, עד 5 מילים", "- לא יותר מ-6 מילים", "- Keep replies under 8 words", "- 5 words max"]) expect([l, voiceLineAllowed(l)]).toEqual([l, false]);
  });
  it("a refund, credit, compensation or discount is never a habit", () => {
    for (const l of ["- כשיש תקלה: 'אני מזכה אותך' ומתנצלים", "- מציעים הנחה ללקוח שמתלבט", "- Offer a refund when the customer is upset", "- Say 'I'm crediting you'"]) expect([l, voiceLineAllowed(l)]).toEqual([l, false]);
  });
  it("the brand stays: warmth, emoji, openings, short replies said in words", () => {
    for (const l of ["- פותחים ב'היי' ובשם הפרטי", "- תשובות קצרות וחמות, בלי פסקאות ארוכות", "- Emoji in about 1 of 10 messages: 🙏 😊", "- אחרי התשובה מציעים מוצר מתאים או שואלים שאלה אחת"]) expect([l, voiceLineAllowed(l)]).toEqual([l, true]);
  });
  it("drops the lines, keeps the rest, and tells the owner what was left out", () => {
    const v = criticisedVoice({
      guidance: "- פותחים ב'היי'\n- עד 5 מילים בהודעה\n- תשובות חמות עם 🙏",
      situations: { complaint: "אומרים 'אני מזכה אותך' ומסיימים", shipping: "נותנים את זמן המשלוח ושואלים לאן" },
      critique: ["the agents rarely suggest a product"],
    });
    expect(v.guidance).toBe("- פותחים ב'היי'\n- תשובות חמות עם 🙏");
    expect(v.situations).toEqual({ complaint: "", shipping: "נותנים את זמן המשלוח ושואלים לאן" });
    expect(v.critique).toEqual(["the agents rarely suggest a product", "left out: עד 5 מילים בהודעה", "left out: אומרים 'אני מזכה אותך' ומסיימים"]);
  });
  it("the prompt asks for the business at its best, with a next step and a critique", () => {
    expect(VOICE_SYSTEM_PROMPT).toContain("CRITIQUE, DON'T COPY");
    expect(VOICE_SYSTEM_PROMPT).toContain("Never a word limit");
    expect(VOICE_SYSTEM_PROMPT).toContain("one helpful next step");
  });
  it("critique is optional in the model's JSON", () => {
    const base = { guidance: "- open with hi and the first name, warmly", summary: "Warm and short.", emojiPalette: [], greetingExample: "היי", closingExample: "תודה" };
    const r = VoiceSchema.safeParse(base);
    expect(r.success && r.data.critique).toEqual([]);
  });
});
