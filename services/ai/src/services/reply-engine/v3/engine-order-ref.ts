/** Shared by the engine and the order verification gate (no import cycle). */
/** The order number in her message: 5 to 12 digits standing alone (not a phone, not a price, not a date). */
export function orderNumberIn(text: string): string | null {
  const t = String(text ?? "");
  for (const m of t.matchAll(/(?<![\d.,:/\-+₪$])(\d{5,12})(?![\d.,:/\-%₪$])/g)) {
    const n = m[1];
    if (/^0(?:5\d|[23489])\d{6,7}$/.test(n) || /^972\d{8,9}$/.test(n)) continue;
    return n;
  }
  return null;
}
