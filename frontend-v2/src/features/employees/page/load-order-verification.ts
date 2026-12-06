import 'server-only';

import { serverApi } from '@/api/client/server-api';
import { orderVerificationReadSchema, type OrderVerificationRead } from '@/api/contracts/employees';
import { employeeEndpoints } from '@/api/endpoints/registry';
import { logger } from '@/observability/logger';

/** Neither field said: the section is not drawn, and nothing about it is saved. */
const UNSAID: OrderVerificationRead = { orderVerification: null, orderVerificationAvailable: null };

/**
 * Order verification (Backend 929aa4ce3): the setting and what carries the
 * code, from the employee's own read - the list route the page draws from
 * does not carry them. A failed read is the same as an older service: not
 * drawn, never "off".
 */
export async function loadOrderVerification(id: string): Promise<OrderVerificationRead> {
  return serverApi()
    .get({ endpoint: employeeEndpoints.detail(id), payload: orderVerificationReadSchema })
    .catch((cause: unknown) => {
      logger.warn('employees.order_verification_read_failed', { cause });
      return UNSAID;
    });
}
