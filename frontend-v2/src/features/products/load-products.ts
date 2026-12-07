import 'server-only';

import { isApiError } from '@/api/client/api-error';
import { serverApi } from '@/api/client/server-api';
import { productIndexSchema, SEARCH_MAX, type ProductIndex } from '@/api/contracts/products';
import { productsEndpoints } from '@/api/endpoints/registry';
import { logger } from '@/observability/logger';

export type ProductsRead =
  | { readonly ok: true; readonly index: ProductIndex }
  | { readonly ok: false; readonly reason: 'forbidden' | 'failed' };

/** One page of the copy, searched or not. A failed read says so; it is never "no products". */
export async function loadProducts(q: string, cursor: string | null): Promise<ProductsRead> {
  try {
    const index = await serverApi().get({
      endpoint: productsEndpoints.index(q.trim().slice(0, SEARCH_MAX), cursor),
      payload: productIndexSchema,
      raw: true,
    });
    return { ok: true, index };
  } catch (cause) {
    if (isApiError(cause) && cause.status === 403) return { ok: false, reason: 'forbidden' };
    logger.warn('products.index_failed', { cause });
    return { ok: false, reason: 'failed' };
  }
}
