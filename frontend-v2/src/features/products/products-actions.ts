'use server';

import { revalidatePath } from 'next/cache';

import { isApiError } from '@/api/client/api-error';
import { serverApi } from '@/api/client/server-api';
import { signInIfSignedOut } from '@/api/client/signed-out';
import { syncStartedSchema } from '@/api/contracts/products';
import { productsEndpoints } from '@/api/endpoints/registry';
import { logger } from '@/observability/logger';

export type SyncRefusal = 'no_store' | 'running' | 'too_soon' | 'forbidden' | 'failed';
export type SyncResult =
  { readonly ok: true } | { readonly ok: false; readonly reason: SyncRefusal };

/**
 * "Update now": the copy is read again from the store (POST, 202). Reads the
 * store, writes only GOTCHA's own copy; nothing is changed in the store.
 */
export async function syncProducts(): Promise<SyncResult> {
  try {
    await serverApi().post({
      endpoint: productsEndpoints.sync(),
      payload: syncStartedSchema,
      raw: true,
    });
    revalidatePath('/[locale]/studio/products', 'page');
    return { ok: true };
  } catch (cause) {
    await signInIfSignedOut(cause);
    logger.warn('products.sync_failed', { cause });
    if (!isApiError(cause)) return { ok: false, reason: 'failed' };
    if (cause.status === 409) return { ok: false, reason: 'no_store' };
    if (cause.status === 403) return { ok: false, reason: 'forbidden' };
    // 429 { reason: running | too_soon }: the envelope keeps `reason` (its `retryAfter` it does not).
    if (cause.status === 429) {
      return { ok: false, reason: cause.reason === 'running' ? 'running' : 'too_soon' };
    }
    return { ok: false, reason: 'failed' };
  }
}
