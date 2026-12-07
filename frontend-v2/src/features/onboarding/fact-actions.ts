'use server';

import { isApiError } from '@/api/client/api-error';
import { serverApi } from '@/api/client/server-api';
import { signInIfSignedOut } from '@/api/client/signed-out';
import {
  factAnswerSchema,
  factCardsSchema,
  type FactAnswer,
  type FactCards,
  type FactVerdict,
} from '@/api/contracts/onboarding-v2';
import { onboardingEndpoints } from '@/api/endpoints/registry';
import { logger } from '@/observability/logger';

/**
 * Step 4's questions (onboarding A, 06.12). `absent`: a server without the
 * route (404) - the old review is drawn, never "couldn't read" (not released
 * is not unread). `unread`: a real failure.
 */
export type FactCardsRead =
  | { readonly ok: true; readonly facts: FactCards }
  | { readonly ok: false; readonly reason: 'absent' | 'unread' };

export async function readFactCards(): Promise<FactCardsRead> {
  try {
    const facts = await serverApi().get({
      endpoint: onboardingEndpoints.factCards(),
      payload: factCardsSchema,
    });
    return { ok: true, facts };
  } catch (cause) {
    await signInIfSignedOut(cause);
    if (isApiError(cause) && cause.status === 404) return { ok: false, reason: 'absent' };
    logger.warn('onboarding.fact_cards_read_failed', { cause });
    return { ok: false, reason: 'unread' };
  }
}

export type FactAnswerResult =
  | { readonly ok: true; readonly answer: FactAnswer }
  | {
      readonly ok: false;
      readonly reason:
        'text_required' | 'text_too_long' | 'card_not_found' | 'onboarding_done' | 'failed';
    };

/** The route's codes, in either case (house style is UPPERCASE; the proposal said lowercase). */
const REFUSED: Readonly<Record<string, Exclude<FactAnswerResult, { ok: true }>['reason']>> = {
  TEXT_REQUIRED: 'text_required',
  TEXT_TOO_LONG: 'text_too_long',
  CARD_NOT_FOUND: 'card_not_found',
  ONBOARDING_DONE: 'onboarding_done',
};

/** One answer to one card; a later answer replaces it. A correction's text is trimmed; the others send none. */
export async function answerFactCard(
  id: string,
  verdict: FactVerdict,
  text?: string,
): Promise<FactAnswerResult> {
  try {
    const answer = await serverApi().post({
      endpoint: onboardingEndpoints.factCardAnswer(id),
      body: verdict === 'corrected' ? { verdict, text: (text ?? '').trim() } : { verdict },
      payload: factAnswerSchema,
    });
    return { ok: true, answer };
  } catch (cause) {
    await signInIfSignedOut(cause);
    const code = isApiError(cause) ? cause.code?.toUpperCase() : undefined;
    const known = code ? REFUSED[code] : undefined;
    if (known) return { ok: false, reason: known };
    logger.warn('onboarding.fact_answer_failed', { verdict, cause });
    return { ok: false, reason: 'failed' };
  }
}
