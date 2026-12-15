/**
 * Soft retire (2026-12-15, Supervisor): the website rescan supersedes an older scan's page document. The row and
 * its text stay (restorable); its vectors and chunks go, so no retrieval path reads it. Only a machine-made page
 * document no person edited: a person's document or correction is never retired.
 */
export const RETIRED_STATUS = "archived";

/** Why this document may not be retired, or null when it may. */
export function retirable(doc: { status: string; sourceType?: string; metadata: unknown }): string | null {
  const m = (doc.metadata && typeof doc.metadata === "object" && !Array.isArray(doc.metadata) ? doc.metadata : {}) as Record<string, any>;
  if (doc.status === RETIRED_STATUS) return "already_retired";
  if (m.origin !== "onboarding") return "not_generated";
  if (m.sourceType !== "url") return "not_a_page";
  if (m.manualEdit === true) return "edited_by_a_person";
  if (m.syncChangeKey) return "synced";
  return null;
}
