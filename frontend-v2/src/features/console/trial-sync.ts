/*
 * A trial's two fields, its days and its first charge date, kept in step
 * (Omer 06.12). The same on create and on an existing tenant's edit, and
 * both count from today in Jerusalem, never from the tenant's creation.
 *
 *   days typed      the date is today + days
 *   date chosen     the days are the days from today to it
 *   either cleared  both are empty
 *   out of range    the field says so, and the other keeps its last good value
 */

/** The route's range (PLAN.md 3.6: `trial_days_out_of_range`, 0..365). */
export const MAX_TRIAL_DAYS = 365;
const DAY_MS = 86_400_000;

/** `YYYY-MM-DD` of the calendar day `days` after `today`. */
export const dayAfter = (today: string, days: number) =>
  new Date(Date.parse(`${today}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
/** Whole days from `today` to `date` (both `YYYY-MM-DD`). */
export const daysUntil = (today: string, date: string) =>
  Math.round((Date.parse(`${date}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / DAY_MS);

/** The days as typed, and the first charge date (`YYYY-MM-DD`, or empty). */
export interface TrialFields {
  readonly days: string;
  readonly date: string;
}

/** Days the route takes: a whole number, 0 to 365. */
export const trialDaysValid = (text: string) => {
  const days = Number(text);
  return text.trim() !== '' && Number.isInteger(days) && days >= 0 && days <= MAX_TRIAL_DAYS;
};

/** A first charge date the route takes: today to today + 365. */
export const chargeDateValid = (today: string, iso: string) =>
  iso >= today && iso <= dayAfter(today, MAX_TRIAL_DAYS);

export const trialFields = (today: string, days: number): TrialFields => ({
  days: String(days),
  date: dayAfter(today, days),
});

/** The days were typed. */
export function fromDays(today: string, text: string, before: TrialFields): TrialFields {
  if (text.trim() === '') return { days: '', date: '' };
  if (!trialDaysValid(text)) return { days: text, date: before.date };
  return { days: text, date: dayAfter(today, Number(text)) };
}

/** A date was chosen, or cleared (`''`); a day out of range changes nothing. */
export function fromDate(today: string, iso: string, before: TrialFields): TrialFields {
  if (iso === '') return { days: '', date: '' };
  if (!chargeDateValid(today, iso)) return before;
  return { days: String(daysUntil(today, iso)), date: iso };
}
