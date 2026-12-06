import { describe, expect, it } from 'vitest';

import { trialPhase } from './trial-phase';

/** Omer 05.12; PLAN.md 3.4: the server's aiState and trialDaysLeft, said as a line. */
const phase = (
  aiState: string | null,
  trialDaysLeft: number | null,
  hasCard: boolean | null = false,
) => trialPhase({ aiState, trialDaysLeft, hasCard });

describe('★★ where a trial stands', () => {
  it('trial_ending: the count, the day before, the day', () => {
    expect(phase('trial_ending', 4)).toEqual({ phase: 'days', days: 4 });
    expect(phase('trial_ending', 2)).toEqual({ phase: 'days', days: 2 });
    expect(phase('trial_ending', 1)).toEqual({ phase: 'tomorrow' });
    expect(phase('trial_ending', 0)).toEqual({ phase: 'today' });
  });

  it('★ stopped_trial_ended: ended, the AI has stopped', () => {
    expect(phase('stopped_trial_ended', null)).toEqual({ phase: 'ended' });
  });

  it('★ a card on file, or a card the route did not report: no banner before the end', () => {
    expect(phase('trial_ending', 1, true)).toBeNull();
    expect(phase('trial_ending', 1, null)).toBeNull();
  });

  it('on, stopped for billing, a state this build does not name, or no count: none', () => {
    expect(phase('on', 10)).toBeNull();
    expect(phase('stopped_billing', null)).toBeNull();
    expect(phase('something_new', 1)).toBeNull();
    expect(phase(null, 1)).toBeNull();
    expect(phase('trial_ending', null)).toBeNull();
  });
});
