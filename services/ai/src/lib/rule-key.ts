/** Case, punctuation and spacing aside: how two of an employee's rules are compared (onboarding fact-card rules). Pure. */
export function ruleKey(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[\p{P}\p{S}]+/gu, " ").replace(/\s+/g, " ").trim();
}
