import 'server-only';

import { billingWritesEnabled } from '@/api/client/billing-writes';
import { serverApi } from '@/api/client/server-api';
import { subscriptionResponseSchema } from '@/api/contracts/billing';
import { billingEndpoints } from '@/api/endpoints/registry';
import { logger } from '@/observability/logger';

import { trialPhase, type TrialPhase } from './trial-phase';

/**
 * The trial banner's reading, on every product page: the subscription's
 * `aiState`, `trialDaysLeft` and `hasCard` (PLAN.md 3.4). A failed read, or a
 * person without billing access, draws no banner - never a wrong one.
 */
export async function loadTrial(): Promise<{
  readonly phase: TrialPhase;
  readonly endsAt: string;
  readonly live: boolean;
} | null> {
  try {
    const { subscription } = await serverApi().get({
      endpoint: billingEndpoints.subscription(),
      payload: subscriptionResponseSchema,
    });
    if (!subscription?.trialEndsAt) return null;
    const phase = trialPhase(subscription);
    return phase ? { phase, endsAt: subscription.trialEndsAt, live: billingWritesEnabled() } : null;
  } catch (cause) {
    logger.warn('billing.trial_unread', { cause });
    return null;
  }
}
