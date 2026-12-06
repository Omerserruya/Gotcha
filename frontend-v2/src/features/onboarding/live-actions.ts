'use server';

import { getLocale } from 'next-intl/server';

import { isApiError } from '@/api/client/api-error';
import { paymentPath } from '@/api/client/payment-path';
import { serverApi } from '@/api/client/server-api';
import { signInIfSignedOut } from '@/api/client/signed-out';
import { goLiveSchema, type GoLive } from '@/api/contracts/onboarding-v2';
import { onboardingEndpoints } from '@/api/endpoints/registry';
import { logger } from '@/observability/logger';

export type GoLiveResult =
  | {
      readonly ok: true;
      readonly live: GoLive;
      /** Set up, waiting on the plan's first payment: where it pays. `null`: nothing owed. */
      readonly payAt: string | null;
    }
  | { readonly ok: false; readonly reason: 'not_learned' | 'suspended' | 'no_admin' | 'failed' };

const GO_LIVE_REFUSED: Readonly<Record<string, 'not_learned' | 'suspended' | 'no_admin'>> = {
  NOT_LEARNED: 'not_learned',
  TENANT_SUSPENDED: 'suspended',
  NO_ACTIVE_ADMIN: 'no_admin',
};

/**
 * The one press: the first employee, made from what was learned, routed to
 * the connected channels, the workspace opened (Backend's /go-live). Sends
 * nothing to anyone. Idempotent: a second press updates the same employee.
 */
export async function goLive(employeeName: string): Promise<GoLiveResult> {
  const name = employeeName.trim();
  try {
    const live = await serverApi().post({
      endpoint: onboardingEndpoints.goLive(),
      body: { confirm: true, ...(name ? { employeeName: name } : {}) },
      payload: goLiveSchema,
      timeoutMs: 60_000,
    });
    return {
      ok: true,
      live,
      payAt: live.paymentRequired ? await paymentPath(await getLocale()) : null,
    };
  } catch (cause) {
    await signInIfSignedOut(cause);
    const known = isApiError(cause) && cause.code ? GO_LIVE_REFUSED[cause.code] : undefined;
    if (known) return { ok: false, reason: known };
    logger.warn('onboarding.go_live_failed', { cause });
    return { ok: false, reason: 'failed' };
  }
}
