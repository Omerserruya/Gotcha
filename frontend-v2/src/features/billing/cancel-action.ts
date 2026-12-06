'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';

import { billingWritesEnabled } from '@/api/client/billing-writes';
import { isApiError } from '@/api/client/api-error';
import { serverApi } from '@/api/client/server-api';
import { signInIfSignedOut } from '@/api/client/signed-out';
import { billingEndpoints } from '@/api/endpoints/registry';
import { logger } from '@/observability/logger';

export type CancelOutcome =
  | { readonly ok: true }
  /** BILLING_WRITES is off here (fail closed): refused before any call. */
  | {
      readonly ok: false;
      readonly reason: 'held' | 'forbidden' | 'no_subscription' | 'already_canceled' | 'failed';
    };

/**
 * Cancel from Billing (Omer 05.12: "cancel anytime"; PLAN.md 3.5). During a
 * trial it is immediate and charges nothing: the AI stops, the inbox and data
 * stay. After paying, the plan stays on to the period's end. A billing write,
 * so HELD unless `BILLING_WRITES=on` - dev's billing is the live account.
 */
export async function cancelSubscription(): Promise<CancelOutcome> {
  if (!billingWritesEnabled()) return { ok: false, reason: 'held' };
  try {
    await serverApi().post({
      endpoint: billingEndpoints.cancelSubscription(),
      body: {},
      payload: z.object({ ok: z.boolean() }).passthrough(),
    });
  } catch (cause) {
    await signInIfSignedOut(cause);
    if (isApiError(cause)) {
      if (cause.kind === 'authorization') return { ok: false, reason: 'forbidden' };
      if (cause.status === 404) return { ok: false, reason: 'no_subscription' };
      if (cause.status === 409) return { ok: false, reason: 'already_canceled' };
    }
    logger.warn('billing.cancel_failed', { cause });
    return { ok: false, reason: 'failed' };
  }
  revalidatePath('/[locale]/settings/billing', 'page');
  return { ok: true };
}
