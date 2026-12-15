/**
 * A colour swatch for a product card's variant (card task c, 2026-12-09): the dot beside a colour chip.
 *
 * Which option is the colour: an option name that says colour, in the languages the widget already reads
 * (optionWords in the widget). The hex for a value, first found wins:
 *   1. the store's own override map (TenantSetting "cards:colour-swatches", value -> "#RRGGBB");
 *   2. the store's own swatch (Shopify optionValues.swatch.color; a Woo colour term whose description is a hex);
 *   3. a small dictionary of plain colour names, Hebrew and English (masculine and feminine forms).
 * A value it cannot read (a pattern, two colours, a marketing name) gets no swatch: the chip keeps its text only.
 */

export const COLOUR_OPTION = /colou?r|צבע|couleur|farbe/i;

const HEX = /^#?([0-9a-f]{6}|[0-9a-f]{3})$/i;

/** "#RRGGBB" from a hex the store wrote, or null. */
export function normalHex(v: unknown): string | null {
  const m = typeof v === "string" ? v.trim().match(HEX) : null;
  if (!m) return null;
  const h = m[1].length === 3 ? m[1].split("").map((c) => c + c).join("") : m[1];
  return `#${h.toUpperCase()}`;
}

const NAMES: Array<[string[], string]> = [
  [["שחור", "שחורה", "black"], "#111111"],
  [["לבן", "לבנה", "white"], "#FFFFFF"],
  [["אפור", "אפורה", "grey", "gray"], "#8E8E8E"],
  [["פחם", "גרפיט", "charcoal", "graphite"], "#3B3B3B"],
  [["כסף", "כסוף", "כסופה", "silver"], "#C0C0C0"],
  [["זהב", "זהוב", "זהובה", "gold"], "#C9A44C"],
  // One colour, though the Hebrew reads "gold and pink" (2026-12-15): the dictionary is read before the two-colour rule.
  [["זהב ורוד", "רוז גולד", "רוזגולד", "rose gold", "rosegold"], "#B76E79"],
  [["אדום", "אדומה", "red"], "#C62828"],
  [["בורדו", "יין", "burgundy", "wine", "maroon"], "#6D1A2B"],
  [["ורוד", "ורודה", "pink"], "#F2A6C0"],
  [["פוקסיה", "fuchsia", "magenta"], "#D1287A"],
  [["פודרה", "רוז", "powder", "rose", "blush"], "#E8C4C4"],
  [["אפרסק", "peach"], "#F6C1A0"],
  [["קורל", "coral"], "#F27A64"],
  [["כתום", "כתומה", "orange"], "#EF7D22"],
  [["טרקוטה", "terracotta"], "#C3613D"],
  [["חרדל", "mustard"], "#D1A12A"],
  [["צהוב", "צהובה", "yellow"], "#F5D33B"],
  [["ירוק", "ירוקה", "green"], "#2E7D32"],
  [["זית", "olive"], "#6B6B2A"],
  [["חאקי", "khaki"], "#A89A6A"],
  [["מנטה", "mint"], "#A8DCC6"],
  [["ליים", "lime"], "#B5D334"],
  [["טורקיז", "turquoise", "teal"], "#2BA8A0"],
  [["תכלת", "light blue", "sky blue", "baby blue"], "#9CCBEB"],
  [["כחול", "כחולה", "blue"], "#1E5AA8"],
  [["נייבי", "navy"], "#1B2541"],
  [["אינדיגו", "indigo"], "#3F3D8F"],
  [["ג'ינס", "גינס", "denim"], "#4F6E92"],
  [["סגול", "סגולה", "purple"], "#6A3D9A"],
  [["לילך", "לבנדר", "lilac", "lavender"], "#B9A3D6"],
  [["חום", "חומה", "brown"], "#6B4226"],
  [["שוקולד", "מוקה", "chocolate", "mocha"], "#4A2E22"],
  [["קאמל", "camel", "tan"], "#B98A55"],
  [["בז'", "בז", "beige"], "#D9C6A5"],
  [["ניוד", "nude"], "#DDB79E"],
  [["קרם", "שמנת", "cream", "ivory", "שנהב"], "#F3EBD8"],
  [["אוף וויט", "אוףוויט", "off white", "off-white"], "#F5F2EA"],
  [["אבן", "stone"], "#B7AFA3"],
];

const DICT = new Map<string, string>();
for (const [names, hex] of NAMES) for (const n of names) DICT.set(n, hex);

/** Words that only shade a colour ("כחול כהה", "light grey"): the base colour still names the dot. */
const SHADE = new Set(["כהה", "בהיר", "בהירה", "עמוק", "עמוקה", "dark", "light", "deep", "pale"]);

const norm = (s: string) => s.toLowerCase().replace(/[׳`’]/g, "'").replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();

/** The dictionary's hex for a plain colour name ("שחור", "כחול כהה", "Navy"), or null. Never for two colours. */
export function dictionaryHex(value: string): string | null {
  const v = norm(String(value ?? ""));
  if (!v) return null;
  // A name the dictionary holds is one colour even when it reads like two ("זהב ורוד", rose gold).
  const words = v.split(" ").filter((w) => !SHADE.has(w));
  const base = words.join(" ");
  if (DICT.has(v)) return DICT.get(v)!;
  if (words.length && DICT.has(base)) return DICT.get(base)!;
  return null;
}

/**
 * The swatch hex for one colour value. `override` and `store` are maps keyed by the value as the store wrote it
 * (compared case- and space-insensitively).
 */
export function swatchHex(value: string, override?: Record<string, unknown> | null, store?: Record<string, unknown> | null): string | null {
  const key = norm(String(value ?? ""));
  if (!key) return null;
  for (const map of [override, store]) {
    if (!map) continue;
    for (const [k, v] of Object.entries(map)) if (norm(k) === key) { const h = normalHex(v); if (h) return h; }
  }
  return dictionaryHex(value);
}

/** The index of the colour option among a product's option names, or -1. */
export function colourOptionIndex(optionNames: string[]): number {
  return (optionNames ?? []).findIndex((n) => COLOUR_OPTION.test(String(n ?? "")));
}
