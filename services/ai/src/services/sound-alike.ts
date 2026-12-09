/**
 * Hebrew letters that sound alike (2026-12-01, Smoovee by voice: the transcript wrote "טמי 4" for the store's "תמי 4",
 * and nothing matched it). The same idea as the index's soundKey (product-index.service, the VIVIENNE fix), within
 * one script and keeping every letter: ט/ת, כ/ק, ס/ש, א/ע and ו/ב are one letter here, and a final letter is its
 * plain form. Pure; a word with no Hebrew letter comes back as it is.
 */
const FOLD: Record<string, string> = { "ט": "ת", "ק": "כ", "ך": "כ", "ש": "ס", "ע": "א", "ב": "ו", "ם": "מ", "ן": "נ", "ף": "פ", "ץ": "צ" };

/** The word with each sound-alike letter as one letter: "טמי" and "תמי" are both "תמי". */
export function soundFold(word: string): string {
  return String(word ?? "").replace(/[טקךשעבםןףץ]/g, (ch) => FOLD[ch] ?? ch);
}

/** A form and its fold, for a matching set: only a Hebrew form of three letters or more gets a fold. */
export function withFold(forms: Iterable<string>): string[] {
  const out = new Set<string>();
  for (const f of forms) {
    out.add(f);
    if (f.length >= 3 && /[א-ת]/.test(f)) out.add(soundFold(f));
  }
  return [...out];
}

/** Each letter's sound-alike spellings ("ט" -> "ת"; "ק" at a word's end -> "ך" too). */
const ALT: Record<string, string[]> = { "ט": ["ת"], "ת": ["ט"], "כ": ["ק"], "ק": ["כ"], "ך": ["ק"], "ס": ["ש"], "ש": ["ס"], "א": ["ע"], "ע": ["א"], "ו": ["ב"], "ב": ["ו"] };

/**
 * The spellings a misheard Hebrew term may have in a text, for a text search that cannot fold ("contains"): the term
 * with its sound-alike letters swapped, the nearest first (one letter, then two), at most `max`. Never the term itself.
 * Empty for a term under three letters or with no Hebrew letter.
 */
export function soundVariants(term: string, max = 6): string[] {
  const t = String(term ?? "");
  if (t.length < 3 || !/[א-ת]/.test(t)) return [];
  const letters = [...t];
  const alts = letters.map((ch, i) => {
    const a = [...(ALT[ch] ?? [])];
    if (ch === "ק" && i === letters.length - 1) a.push("ך");
    return a;
  });
  const out: string[] = [];
  const seen = new Set<string>([t]);
  let frontier: string[][] = [letters];
  for (let depth = 0; depth < 2 && out.length < max; depth++) {
    const next: string[][] = [];
    for (const cur of frontier) {
      cur.forEach((_, i) => {
        if (cur[i] !== letters[i]) return;
        for (const a of alts[i]) {
          const v = [...cur];
          v[i] = a;
          const s = v.join("");
          if (seen.has(s)) continue;
          seen.add(s);
          next.push(v);
          if (out.length < max) out.push(s);
        }
      });
    }
    frontier = next;
  }
  return out;
}

const HE_WORD = /[א-ת]{3,}/g;
const PREFIX = /^[והבלמשכ]/;
const stems = (w: string): string[] => (PREFIX.test(w) && w.length > 3 ? [w, w.slice(1)] : [w]);

/**
 * A voice note's words that the business writes with a sound-alike letter (2026-12-09, Smoovee replay: the transcript
 * said "לטמי 4", the owner's rule and the knowledge said "תמי 4", and the model handed over as for an unknown device).
 * Each pair is a word of the customer's (or its stem without a one-letter prefix) that is absent from the business's
 * own text while a word with the same fold is in it. Pure; at most `max` pairs.
 */
export function heardAsWritten(said: string, businessText: string, max = 4): Array<{ heard: string; written: string }> {
  const own = new Set<string>();
  const byFold = new Map<string, string>();
  for (const w of String(businessText ?? "").match(HE_WORD) ?? []) for (const s of stems(w)) {
    own.add(s);
    if (!byFold.has(soundFold(s))) byFold.set(soundFold(s), s);
  }
  const out: Array<{ heard: string; written: string }> = [];
  for (const w of String(said ?? "").match(HE_WORD) ?? []) {
    if (stems(w).some((s) => own.has(s))) continue;
    for (const s of stems(w)) {
      const written = byFold.get(soundFold(s));
      if (written && written !== s && !out.some((p) => p.heard === s)) { out.push({ heard: s, written }); break; }
    }
    if (out.length >= max) break;
  }
  return out;
}

/** The turn note for those pairs (engine notes stay English). */
export function heardAsNote(pairs: Array<{ heard: string; written: string }>): string | undefined {
  if (!pairs.length) return undefined;
  return `## Spelling in the voice message\nThe transcript may mishear a letter that sounds alike. The business writes these words differently: ${pairs.map((p) => `"${p.heard}" is "${p.written}"`).join(", ")}. Read the rules, the knowledge and the store with the business's spelling; a rule or a fit that names that word applies.`;
}
