/**
 * v4's only fixed customer lines. PLACEHOLDERS: new customer copy needs Omer's approval (via the Supervisor) before
 * v4 goes "on" for any tenant. In shadow they are never sent.
 */
export const V4_COPY_PENDING_OMER = true;

/** After the guards failed twice: the safe answer (the owner question goes out beside it). */
export const SAFE_LINE: Record<"he" | "en", string> = {
  he: "אני בודקת את זה ואחזור אליכם כאן עם תשובה מדויקת.",
  en: "I'm checking this and will get back to you here with an exact answer.",
};

/** A hand-over the model could not write itself (its rewrite failed): a person continues, with the ETA. */
export function handoffLine(locale: "he" | "en", eta: { openNow: boolean; nextOpeningText: string | null }): string {
  if (locale === "he") {
    return eta.openNow || !eta.nextOpeningText
      ? "העברתי את זה לצוות שלנו, ומישהו יחזור אליכם כאן בהקדם."
      : `העברתי את זה לצוות שלנו, ומישהו יחזור אליכם כאן ${eta.nextOpeningText}.`;
  }
  return eta.openNow || !eta.nextOpeningText
    ? "I've passed this to our team, and someone will get back to you here shortly."
    : `I've passed this to our team, and someone will get back to you here ${eta.nextOpeningText}.`;
}

/** The model failed twice (Supervisor 12-19, the escalation audit): an honest line, never the canned hand-over. */
export const FAILURE_LINE: Record<"he" | "en", string> = {
  he: "רגע, בודקת ואחזור אליכם.",
  en: "One moment, I'm checking and will get back to you.",
};
