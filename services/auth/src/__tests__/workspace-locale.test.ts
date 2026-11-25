/**
 * The workspace language column holds "he" or "en" only (2026-11-25, prod locale report: "English" for GOTCHA,
 * "Hebrew" for Mineraz, written by the onboarding confirm step from the scan's language names).
 */
import { describe, it, expect } from "vitest";
import { normalizeWorkspaceLocale } from "../lib/workspace-locale";

describe("★ normalizeWorkspaceLocale", () => {
  it("the names the scan writes, codes and region codes", () => {
    for (const v of ["he", "HE", "he-IL", "iw", "Hebrew", "hebrew", "עברית"]) expect(normalizeWorkspaceLocale(v)).toBe("he");
    for (const v of ["en", "en-US", "English", "english", "אנגלית"]) expect(normalizeWorkspaceLocale(v)).toBe("en");
  });
  it("anything else is null, never a guess", () => {
    for (const v of ["", null, undefined, "French", "ar", "hello", "henna", "eng"]) expect(normalizeWorkspaceLocale(v)).toBeNull();
  });
});
