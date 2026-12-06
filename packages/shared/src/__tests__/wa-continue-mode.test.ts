/** ux.whatsapp.mode (2026-12-02, Omer: a per-business choice of how the website chat offers WhatsApp). */
import { describe, it, expect } from "vitest";
import { waHandoffMode } from "../lib/whatsapp-phone-handoff";
import { normalizeWhatsapp, normalizeWaContinueMode } from "../lib/shopify-chat-ux";

const ready = { codeAvailable: true, phoneHandoffOn: false, numberConnected: true, templateApproved: true, paymentBlocked: false };

describe("the served mode follows the business's choice", () => {
  it("button: the link always, even when the number is ready", () => {
    expect(waHandoffMode({ ...ready, phoneHandoffOn: true, choice: "button" })).toBe("code");
  });
  it("phone: phone when ready, else the link", () => {
    expect(waHandoffMode({ ...ready, choice: "phone" })).toBe("phone");
    expect(waHandoffMode({ ...ready, choice: "phone", templateApproved: false })).toBe("code");
    expect(waHandoffMode({ ...ready, choice: "phone", paymentBlocked: true })).toBe("code");
  });
  it("both: both when ready, else the link", () => {
    expect(waHandoffMode({ ...ready, choice: "both" })).toBe("both");
    expect(waHandoffMode({ ...ready, choice: "both", numberConnected: false })).toBe("code");
  });
  it("absent: as before (phoneHandoff decides); no number at all is off", () => {
    expect(waHandoffMode({ ...ready, phoneHandoffOn: true })).toBe("phone");
    expect(waHandoffMode(ready)).toBe("code");
    expect(waHandoffMode({ ...ready, codeAvailable: false, choice: "both" })).toBe("off");
  });
});

describe("the setting as saved", () => {
  it("only the three values", () => {
    expect(normalizeWaContinueMode("both")).toBe("both");
    expect(normalizeWaContinueMode("PHONE")).toBeNull();
    expect(normalizeWaContinueMode(null)).toBeNull();
  });
  it("set: kept, and phoneHandoff follows it", () => {
    expect(normalizeWhatsapp({ enabled: true, mode: "both" })).toMatchObject({ mode: "both", phoneHandoff: true });
    expect(normalizeWhatsapp({ enabled: true, mode: "button", phoneHandoff: true })).toMatchObject({ mode: "button", phoneHandoff: false });
  });
  it("a save without it keeps it; null or a bad value clears it; never set is absent", () => {
    const stored = normalizeWhatsapp({ enabled: true, mode: "phone" });
    expect(normalizeWhatsapp({ enabled: false }, stored)).toMatchObject({ mode: "phone", phoneHandoff: true });
    expect(normalizeWhatsapp({ mode: null }, stored).mode).toBeUndefined();
    expect(normalizeWhatsapp({ mode: "sms" }, stored).mode).toBeUndefined();
    expect(normalizeWhatsapp({ enabled: true })).not.toHaveProperty("mode");
  });
});
