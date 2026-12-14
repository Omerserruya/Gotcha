import 'server-only';

import { serverApi } from '@/api/client/server-api';
import { boughtTogetherSchema, type BoughtTogetherPartner } from '@/api/contracts/products';
import { productsEndpoints } from '@/api/endpoints/registry';
import { logger } from '@/observability/logger';

/** One open order lists a handful of products; past this many, the rest go unasked. */
export const BOUGHT_TOGETHER_MAX_PRODUCTS = 6;

/**
 * ★★ F4.1: WHAT IS BOUGHT WITH EACH PRODUCT OF THE OPEN ORDER, by the store's
 * product id. Read on the server, in parallel, for the one open order only.
 *
 * Never rejects, and a product with nothing to say is ABSENT from the map -
 * empty partners, a failed read, a 403 alike - so the screen draws nothing
 * for it rather than an empty box (Instagram-Team: "Hide the section then").
 * A failed read is logged; it is not the screen's to report.
 */
export async function loadBoughtTogether(
  productIds: readonly (string | null | undefined)[],
): Promise<ReadonlyMap<string, readonly BoughtTogetherPartner[]>> {
  const ids = [...new Set(productIds.filter((id): id is string => Boolean(id)))].slice(
    0,
    BOUGHT_TOGETHER_MAX_PRODUCTS,
  );
  if (ids.length === 0) return new Map();
  const api = serverApi();
  const read = await Promise.all(
    ids.map(async (id) => {
      try {
        const answer = await api.get({
          endpoint: productsEndpoints.boughtTogether(id),
          payload: boughtTogetherSchema,
        });
        // A product is never its own partner, whatever an answer says.
        const partners = answer.partners.filter((p) => p.productId !== id);
        return partners.length > 0 ? ([id, partners] as const) : null;
      } catch (cause) {
        logger.warn('customers.bought_together_failed', { cause });
        return null;
      }
    }),
  );
  return new Map(read.filter((entry) => entry !== null));
}
