/**
 * A workspace language as the column stores it: "he" or "en", nothing else (2026-11-25, the prod locale report:
 * GOTCHA's default_locale was "English" and Mineraz's "Hebrew", the scan's language names written through the
 * onboarding confirm step). A code, a region code, the English or the Hebrew name; anything else is null.
 */
export function normalizeWorkspaceLocale(v: unknown): "he" | "en" | null {
  const l = String(v ?? "").trim().toLowerCase();
  if (!l) return null;
  if (/^(he|iw)([-_].*)?$/.test(l) || l === "hebrew" || l === "עברית") return "he";
  if (/^en([-_].*)?$/.test(l) || l === "english" || l === "אנגלית") return "en";
  return null;
}
