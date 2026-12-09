import 'server-only';

import { isApiError } from '@/api/client/api-error';
import { serverApi } from '@/api/client/server-api';
import { metaDeletionStatusSchema } from '@/api/contracts/channel-delete';
import { metaDeletionEndpoints } from '@/api/endpoints/registry';
import { logger } from '@/observability/logger';

/** The four statuses the route writes (Prisma DataDeletionRequest.status). */
export const DELETION_STATUSES = ['received', 'completed', 'no_data', 'failed'] as const;
export type DeletionStatus = (typeof DELETION_STATUSES)[number];

export type DeletionStatusRead =
  | { readonly kind: 'found'; readonly code: string; readonly status: DeletionStatus }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'unavailable'; readonly code: string };

/** The route's own shape for a code: 16 hex characters. Anything else is never sent. */
const CODE = /^[0-9A-F]{16}$/;

/**
 * `/data-deletion?code=`'s one read (GET, public, no side effect). An unknown status reads as
 * "received": the request exists, and nothing says it is done.
 */
export async function readDeletionStatus(raw: unknown): Promise<DeletionStatusRead> {
  const code = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
  if (!CODE.test(code)) return { kind: 'not_found' };
  try {
    const read = await serverApi().get({
      endpoint: metaDeletionEndpoints.status(code),
      payload: metaDeletionStatusSchema,
    });
    const status = (DELETION_STATUSES as readonly string[]).includes(read.status)
      ? (read.status as DeletionStatus)
      : 'received';
    return { kind: 'found', code, status };
  } catch (cause) {
    const status = isApiError(cause) ? cause.status : undefined;
    if (status === 404) return { kind: 'not_found' };
    logger.warn('data_deletion.status_failed', { status });
    return { kind: 'unavailable', code };
  }
}
