/**
 * The create and quote routes' refusals (PLAN.md 3.6), each said as its own
 * sentence. Here, not in the server-action file: a 'use server' module may
 * export only async functions.
 */

/** The route's refusals (PLAN.md 3.6), each its own sentence. */
export const SELECTION_REFUSALS = [
  'plan_gone',
  'interval_invalid',
  'trial_invalid',
  'credits_invalid',
  'discount_invalid',
  'discount_annual',
  'not_chargeable',
  'failed',
] as const;
export type SelectionRefusal = (typeof SELECTION_REFUSALS)[number];

/** A route code → the sentence that says it; `null`: not one of these. */
export function selectionRefusal(code: string | undefined): SelectionRefusal | null {
  switch (code) {
    case 'plan_not_active':
    case 'plan_not_found':
      return 'plan_gone';
    case 'interval_invalid':
      return 'interval_invalid';
    case 'trial_days_out_of_range':
    case 'first_charge_in_past':
    case 'trial_dates_disagree':
      return 'trial_invalid';
    case 'credits_override_out_of_range':
      return 'credits_invalid';
    case 'discount_value_invalid':
    case 'discount_duration_invalid':
      return 'discount_invalid';
    case 'discount_duration_invalid_for_annual':
      return 'discount_annual';
    case 'currency_not_chargeable':
      return 'not_chargeable';
    default:
      return null;
  }
}
