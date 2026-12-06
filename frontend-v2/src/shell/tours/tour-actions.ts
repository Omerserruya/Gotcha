'use server';

import { isApiError } from '@/api/client/api-error';
import { serverApi } from '@/api/client/server-api';
import { signInIfSignedOut } from '@/api/client/signed-out';
import { GUIDE_STATES, guidesSchema, type GuideState, type Guides } from '@/api/contracts/guides';
import { onboardingEndpoints } from '@/api/endpoints/registry';
import { logger } from '@/observability/logger';

import { TOUR_KEYS } from './tour-registry';

/**
 * The tours' seen state, in the person's own guides (`/api/onboarding/guides`).
 *
 * ★ Only the tours' own keys go out and come back: the map also holds the legacy app's.
 * ★ A failed read is no tour at all - never "unseen", which would replay every tour.
 */
export async function readTours(): Promise<
  { readonly ok: true; readonly guides: Guides } | { readonly ok: false }
> {
  try {
    const read = await serverApi().get({
      endpoint: onboardingEndpoints.guides(),
      payload: guidesSchema,
    });
    return {
      ok: true,
      guides: Object.fromEntries(
        Object.entries(read.guides).filter(([key]) => TOUR_KEYS.includes(key)),
      ),
    };
  } catch (cause) {
    await signInIfSignedOut(cause);
    logger.warn('tours.read_failed', { status: isApiError(cause) ? cause.status : undefined });
    return { ok: false };
  }
}

async function write(key: string, state: GuideState): Promise<boolean> {
  try {
    await serverApi().patch({
      endpoint: onboardingEndpoints.guides(),
      payload: guidesSchema,
      body: { feature: key, state },
    });
    return true;
  } catch (cause) {
    await signInIfSignedOut(cause);
    logger.warn('tours.write_failed', { status: isApiError(cause) ? cause.status : undefined });
    return false;
  }
}

/** One tour's state. A key or state that is not ours is refused here, never sent. */
export async function markTour(key: string, state: GuideState): Promise<{ readonly ok: boolean }> {
  if (!TOUR_KEYS.includes(key) || !GUIDE_STATES.includes(state)) return { ok: false };
  return { ok: await write(key, state) };
}

/**
 * "Take the tour again": every tour back to unseen, ONE AFTER ANOTHER - the route reads, merges
 * and writes the whole map, so two at once can lose one.
 */
export async function restartTours(): Promise<{ readonly ok: boolean }> {
  let ok = true;
  for (const key of TOUR_KEYS) {
    ok = (await write(key, 'unseen')) && ok;
  }
  return { ok };
}
