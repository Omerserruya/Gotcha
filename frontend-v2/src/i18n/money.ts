/**
 * An amount of money as text, the same everywhere (Supervisor, 05.12): the
 * symbol before the number in every language, no ".00" on a whole amount,
 * and the pair isolated left to right, so a Hebrew sentence never moves the
 * sign to the other side of the number. Intl's currency patterns differ by
 * locale and by runtime (server and browser ICU), so only the number and
 * the symbol are taken from it.
 */
const LRI = '⁦';
const PDI = '⁩';

export function moneyText(amount: number, currency: string, locale: string): string {
  const whole = Number.isInteger(amount);
  const number = new Intl.NumberFormat(locale, {
    minimumFractionDigits: whole ? 0 : 2,
    maximumFractionDigits: whole ? 0 : 2,
  }).format(amount);
  const symbol =
    new Intl.NumberFormat(locale, { style: 'currency', currency, currencyDisplay: 'narrowSymbol' })
      .formatToParts(0)
      .find((part) => part.type === 'currency')?.value ?? currency;
  return `${LRI}${symbol}${number}${PDI}`;
}
