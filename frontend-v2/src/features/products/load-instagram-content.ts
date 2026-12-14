import 'server-only';

import { isApiError } from '@/api/client/api-error';
import { serverApi } from '@/api/client/server-api';
import {
  IG_CONTENT_KINDS,
  igContentPageSchema,
  type IgContentKind,
  type IgContentPage,
} from '@/api/contracts/products';
import { productsEndpoints } from '@/api/endpoints/registry';
import { logger } from '@/observability/logger';

export type IgContentRead =
  | { readonly ok: true; readonly page: IgContentPage }
  | { readonly ok: false; readonly reason: 'forbidden' | 'failed' };

/** `?kind=` as the screen takes it: one of the four, else all. */
export function kindOf(raw: string | undefined): IgContentKind | null {
  return IG_CONTENT_KINDS.find((kind) => kind === raw) ?? null;
}

/** One page of Instagram content with its matched products (F2.1). */
export async function loadInstagramContent(
  kind: IgContentKind | null,
  cursor: string | null,
): Promise<IgContentRead> {
  try {
    const page = await serverApi().get({
      endpoint: productsEndpoints.instagramContent(kind, cursor),
      payload: igContentPageSchema,
    });
    return { ok: true, page };
  } catch (cause) {
    if (isApiError(cause) && cause.status === 403) return { ok: false, reason: 'forbidden' };
    logger.warn('products.instagram_content_failed', { cause });
    return { ok: false, reason: 'failed' };
  }
}
