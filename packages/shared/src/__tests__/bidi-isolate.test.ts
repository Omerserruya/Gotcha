import { describe, it, expect } from "vitest";
import { isolateLtrRuns, isRtlText, bidiMode } from "../lib/bidi-isolate";

const L = "⁦", P = "⁩", M = "‎";

describe("number runs in an RTL plain-text message (2026-12-15, Omer: hours scrambled on WhatsApp)", () => {
  it("hours, dates, prices and phones are isolated in a Hebrew message", () => {
    expect(isolateLtrRuns("שעות הפעילות: א׳-ה׳ 09:30-22:00, שישי 09:00-15:00")).toBe(`שעות הפעילות: א׳-ה׳ ${L}09:30-22:00${P}, שישי ${L}09:00-15:00${P}`);
    expect(isolateLtrRuns("המשלוח יגיע ב-15.12, במחיר 299-399 ש״ח")).toBe(`המשלוח יגיע ב-${L}15.12${P}, במחיר ${L}299-399${P} ש״ח`);
    expect(isolateLtrRuns("אפשר להתקשר ל-050-1234567")).toBe(`אפשר להתקשר ל-${L}050-1234567${P}`);
    expect(isolateLtrRuns("בין 10 - 12 בבוקר")).toBe(`בין ${L}10 - 12${P} בבוקר`);
  });
  it("a single number, a link, an English message, and a run already marked are left as they are", () => {
    expect(isolateLtrRuns("המחיר 399 ש״ח")).toBe("המחיר 399 ש״ח");
    expect(isolateLtrRuns("הקישור: https://shop.example/p/12-34?v=1:2 ותודה 10-12")).toBe(`הקישור: https://shop.example/p/12-34?v=1:2 ותודה ${L}10-12${P}`);
    expect(isolateLtrRuns("Open Sun-Thu 09:30-22:00")).toBe("Open Sun-Thu 09:30-22:00");
    expect(isolateLtrRuns(`פתוח ${L}09:30-22:00${P}`)).toBe(`פתוח ${L}09:30-22:00${P}`);
    expect(isolateLtrRuns("מידה XS2-3")).toBe("מידה XS2-3");
  });
  it("the LRM fallback and the off switch", () => {
    expect(isolateLtrRuns("שישי 09:00-15:00", "lrm")).toBe(`שישי ${M}09:00-15:00${M}`);
    expect(isolateLtrRuns("שישי 09:00-15:00", "off")).toBe("שישי 09:00-15:00");
    expect(bidiMode({ BIDI_MARKS: "lrm" } as any)).toBe("lrm");
    expect(bidiMode({ BIDI_MARKS: "" } as any)).toBe("isolate");
    expect(isRtlText("10:00 פתוח")).toBe(true);
    expect(isRtlText("10:00 open")).toBe(false);
  });
});
