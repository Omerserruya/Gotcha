/**
 * Small talk in the employee's own voice (2026-12-08, dev demo ca8ac508: a plain "היי" got the generic
 * "היי, איך אפשר לעזור?" while every other turn spoke in the employee's persona; the micro prefix carried neither
 * the persona nor the learned voice).
 */
import { describe, it, expect } from "vitest";
import { buildV3MicroPrefix } from "../services/reply-engine/v3/prompt";

const base = { businessName: "Shop", agentName: "Dana", locale: "he" as const, feminine: true, banned: ["x"] };

describe("★ the micro prefix carries who the employee is", () => {
  it("the persona and the voice are in it, and the greeting is asked in that voice", () => {
    const p = buildV3MicroPrefix({ ...base, persona: "Dana, warm and close, calls every customer \"dear\" with a heart.", voice: "- Short warm lines" });
    expect(p).toContain("Who you are and how you talk: Dana, warm and close");
    expect(p).toContain("Voice (how this business really writes, follow it):\n- Short warm lines");
    expect(p).toMatch(/in your own voice above/);
    expect(p).toMatch(/not yours to copy/);
  });
  it("no persona and no voice: the prefix is as before (no empty sections)", () => {
    const p = buildV3MicroPrefix({ ...base });
    expect(p).not.toMatch(/Who you are|Voice \(|own voice|not yours to copy/);
    expect(p).toContain("היי, איך אפשר לעזור?");
  });
  it("a persona that is not text is ignored; a long one is clipped; byte-stable", () => {
    expect(buildV3MicroPrefix({ ...base, persona: { gender: "female" } })).not.toMatch(/Who you are/);
    const long = buildV3MicroPrefix({ ...base, persona: "א".repeat(2000) });
    expect(Math.max(...(long.match(/א+/g) ?? [""]).map((x) => x.length))).toBe(500);
    expect(buildV3MicroPrefix({ ...base, persona: "p" })).toBe(buildV3MicroPrefix({ ...base, persona: "p" }));
  });
});
