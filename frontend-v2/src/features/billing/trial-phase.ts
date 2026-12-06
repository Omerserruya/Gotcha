/**
 * Where a trial stands, for the banner (Omer 05.12): from 4 days before its
 * end, the day before, the day itself, and after it (the AI has stopped).
 * The server derives it (PLAN.md 3.4: `aiState`, `trialDaysLeft`); this only
 * says which line. Nothing with a card on file, or in any other state.
 */
export type TrialPhase =
  | { readonly phase: 'days'; readonly days: number }
  | { readonly phase: 'tomorrow' }
  | { readonly phase: 'today' }
  | { readonly phase: 'ended' };

export function trialPhase(input: {
  readonly aiState?: string | null;
  readonly trialDaysLeft?: number | null;
  readonly hasCard?: boolean | null;
}): TrialPhase | null {
  if (input.aiState === 'stopped_trial_ended') return { phase: 'ended' };
  // A trial with a card is charged on the day: no banner, only the -1d notice by email.
  if (input.aiState !== 'trial_ending' || input.hasCard !== false) return null;
  const days = input.trialDaysLeft;
  if (days == null || days < 0) return null;
  if (days === 0) return { phase: 'today' };
  if (days === 1) return { phase: 'tomorrow' };
  return { phase: 'days', days };
}
