'use server';

import { revalidatePath } from 'next/cache';

import { isApiError } from '@/api/client/api-error';
import { serverApi } from '@/api/client/server-api';
import { signInIfSignedOut } from '@/api/client/signed-out';
import { igContentItemSchema } from '@/api/contracts/products';
import { productsEndpoints } from '@/api/endpoints/registry';
import { logger } from '@/observability/logger';

export type MatchDecision = 'confirm' | 'reject';
export type MatchRefusal = 'decided' | 'gone' | 'forbidden' | 'failed';
export type MatchResult =
  { readonly ok: true } | { readonly ok: false; readonly reason: MatchRefusal };

/**
 * Confirm or reject one product matched to an Instagram post. The page is
 * re-read either way: after a 409 someone else already decided, and the
 * screen should show what they chose rather than our stale buttons.
 */
export async function decideMatch(
  contentId: string,
  productId: string,
  action: MatchDecision,
): Promise<MatchResult> {
  try {
    await serverApi().post({
      endpoint: productsEndpoints.instagramMatch(contentId, productId),
      payload: igContentItemSchema,
      body: { action },
    });
    revalidatePath('/[locale]/studio/products/instagram', 'page');
    return { ok: true };
  } catch (cause) {
    await signInIfSignedOut(cause);
    if (!isApiError(cause)) {
      logger.warn('products.instagram_match_failed', { cause });
      return { ok: false, reason: 'failed' };
    }
    if (cause.status === 409) {
      revalidatePath('/[locale]/studio/products/instagram', 'page');
      return { ok: false, reason: 'decided' };
    }
    if (cause.status === 404) return { ok: false, reason: 'gone' };
    if (cause.status === 403) return { ok: false, reason: 'forbidden' };
    logger.warn('products.instagram_match_failed', { cause });
    return { ok: false, reason: 'failed' };
  }
}
