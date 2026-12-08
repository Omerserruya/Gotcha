/**
 * A shorter draft says the same, or the longer one goes (2026-12-08, prod, audit cmxeo1s1: a 14-word draft was "far
 * longer than this business writes", the length re-ask came back as a 4-word sentence that said the opposite of an
 * owner rule, and it was sent). Length is style; a fact is not: the re-ask may drop words, never add a claim or turn a
 * "no" into a "yes". Lexical and deliberately simple; used only to choose between the two drafts of a length re-ask.
 */
import { contentStems } from "./newest-ask";

const NEG = /(?<![\p{L}])(?:ו?(?:לא|אין|אינו|אינה|אינם|אינן|אסור|בלי|ללא|אף\s+פעם)|no|not|none|never|cannot|can't|isn't|aren't|don't|doesn't|won't|without)(?![\p{L}])/giu;
const negations = (t: string) => (String(t ?? "").match(NEG) ?? []).length;
const numbers = (t: string) => new Set(String(t ?? "").match(/\d+(?:[.,]\d+)?/g) ?? []);

/** Why the shorter draft does not say what the longer one said, or null when it only says less. */
export function shortenChangesMeaning(longer: string, shorter: string): string | null {
  const nl = negations(longer), ns = negations(shorter);
  if (nl > 0 && ns === 0) return "negation_dropped";
  if (nl === 0 && ns > 0) return "negation_added";
  const a = numbers(longer);
  for (const n of numbers(shorter)) if (!a.has(n)) return "number_added";
  const had = contentStems(longer);
  const added = [...contentStems(shorter)].filter((s) => !had.has(s));
  return added.length ? `words_added:${added.slice(0, 3).join(",")}` : null;
}
