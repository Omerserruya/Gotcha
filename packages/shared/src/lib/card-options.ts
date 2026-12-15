/**
 * The options a shopper named, on a product card (2026-12-15, Supervisor; demo2 repro: "יש את צמיד ME קישורים גם בזהב?
 * במידה 17", the bot confirmed gold 17, the card opened with nothing chosen). The reply engine passes
 * `{<attribute label>: <term>}` per product; this resolves it against the card's own options:
 *   - every option named, and one IN-STOCK variant has all those values: that variant is selected (selectedVariantId);
 *   - else the values it could match, keyed by the card's optionNames labels (selectedOptions), for the widget to
 *     pre-select; nothing matched: nothing.
 * Store words only: a label or a value the card does not have is dropped, never invented. Pure.
 */
export interface OptionCard {
  optionNames: string[];
  variants: Array<{ variantId: string; options: string[]; available: boolean }>;
}
export interface ChosenOptions { selectedVariantId?: string; selectedOptions?: Record<string, string> }

const norm = (s: unknown) => String(s ?? "").normalize("NFKC").toLowerCase().replace(/["'`׳״]/g, "").replace(/\s+/g, " ").trim();

/** The card's label for an asked label: the same words, or one inside the other (e.g. "color" / "Color name"). */
function labelOf(asked: string, names: string[]): string | null {
  const a = norm(asked);
  if (!a) return null;
  const exact = names.find((n) => norm(n) === a);
  if (exact) return exact;
  const near = names.filter((n) => { const k = norm(n); return k && (k.includes(a) || a.includes(k)); });
  return near.length === 1 ? near[0] : null;
}

/** The store's spelling of a value the card has, among the values its variants carry at this label's place or anywhere. */
function valueOf(term: string, values: string[]): string | null {
  const t = norm(term);
  if (!t) return null;
  return values.find((v) => norm(v) === t) ?? null;
}

export function chooseCardOptions(card: OptionCard | null | undefined, asked: unknown): ChosenOptions {
  if (!card || !asked || typeof asked !== "object" || Array.isArray(asked)) return {};
  const names = (card.optionNames ?? []).filter(Boolean);
  const variants = card.variants ?? [];
  if (!names.length || !variants.length) return {};
  const allValues = [...new Set(variants.flatMap((v) => v.options ?? []).filter(Boolean))];
  const picked: Record<string, string> = {};
  for (const [label, term] of Object.entries(asked as Record<string, unknown>).slice(0, 6)) {
    if (typeof term !== "string") continue;
    const name = labelOf(label, names);
    if (!name || picked[name]) continue;
    const idx = names.indexOf(name);
    // The values at this label's place first (variants list options in the card's order), then any the card has.
    const atPlace = [...new Set(variants.map((v) => v.options?.[idx]).filter((x): x is string => !!x))];
    const value = valueOf(term, atPlace) ?? valueOf(term, allValues);
    if (value) picked[name] = value;
  }
  const wanted = Object.values(picked);
  if (!wanted.length) return {};
  if (wanted.length === names.length) {
    const fits = variants.filter((v) => v.available && wanted.every((w) => (v.options ?? []).some((o) => norm(o) === norm(w))));
    if (fits.length === 1) return { selectedVariantId: String(fits[0].variantId) };
  }
  return { selectedOptions: picked };
}
