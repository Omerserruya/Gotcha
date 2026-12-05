'use server';

import { billingWritesEnabled } from '@/api/client/billing-writes';
import { isApiError } from '@/api/client/api-error';
import { serverApi } from '@/api/client/server-api';
import { signInIfSignedOut } from '@/api/client/signed-out';
import {
  createdTenantSchema,
  provisioningQuoteSchema,
  type ProvisioningQuote,
} from '@/api/contracts/console';
import { consoleEndpoints } from '@/api/endpoints/registry';
import { logger } from '@/observability/logger';

import { selectionRefusal, type SelectionRefusal } from './selection-refusals';

/** A discount on the plan's price (Omer 05.12): percent or a fixed amount, for N months or forever. */
export interface NewDiscount {
  readonly type: 'PERCENT' | 'FIXED';
  /** Percent 1 to 100, or the amount off in the plan's currency. */
  readonly value: number;
  /** 1, 2, 3, 6 or 12; null is forever. */
  readonly durationMonths: 1 | 2 | 3 | 6 | 12 | null;
}

/**
 * What a tenant starts on (PLAN.md 3.1): KEYS only - no price or currency
 * (the route refuses any). One plan version serves both periods. The trial
 * and the discount are part of it: the server prices both, and the screen
 * draws only its answer.
 */
export interface PaidSelection {
  readonly planVersionId: string;
  readonly billingInterval: 'MONTHLY' | 'ANNUAL';
  readonly chatVolumeOptionKey: string | null;
  readonly voiceVolumeOptionKey: string | null;
  /** 1 to 1,000,000; null is the plan's own. */
  readonly monthlyCreditsOverride: number | null;
  /** 0 to 90, counted in Asia/Jerusalem; the server returns the first charge date. */
  readonly trialDays: number;
  readonly discount: NewDiscount | null;
}

/** The code a refusal carries: the `code`, or the bare `{ error }` routes put it in. */
const codeOf = (cause: unknown) =>
  isApiError(cause) ? (cause.code ?? cause.developerMessage) : undefined;

/**
 * The server's quote for a selection (PLAN.md 3.2). A read in POST form: it
 * prices, it writes nothing. Its refusal codes say which part is not valid.
 */
export async function quoteProvisioning(
  selection: PaidSelection,
): Promise<
  | { readonly ok: true; readonly quote: ProvisioningQuote }
  | { readonly ok: false; readonly reason: SelectionRefusal }
> {
  try {
    const quote = await serverApi().post({
      endpoint: consoleEndpoints.quote(),
      body: selection,
      payload: provisioningQuoteSchema,
    });
    return { ok: true, quote };
  } catch (cause) {
    await signInIfSignedOut(cause);
    const reason = selectionRefusal(codeOf(cause));
    if (reason) return { ok: false, reason };
    logger.warn('console.quote_failed', { cause });
    return { ok: false, reason: 'failed' };
  }
}

/**
 * Always a plan (Omer 05.12; PLAN.md 3.1): `mode` is gone - a POC gets 400
 * `poc_retired`.
 */
export type NewTenantBilling = PaidSelection & { readonly commercialNote?: string };

export interface NewTenant {
  readonly name: string;
  readonly slug: string;
  readonly adminEmail: string;
  readonly adminName: string;
  /** The workspace's language - its emails and its onboarding. The route defaults to "he". */
  readonly locale: 'he' | 'en';
  readonly billing: NewTenantBilling;
}

export type CreateTenantResult =
  | { readonly ok: true; readonly tenantId: string }
  /**
   * 502: the tenant WAS created and its billing setup did not complete. Not
   * a failure to create - "repair it on its page, never create it again".
   */
  | { readonly ok: false; readonly reason: 'setup_incomplete'; readonly tenantId: string | null }
  | {
      readonly ok: false;
      /** A selection refusal (PLAN.md 3.6) is said as the quote says it. */
      readonly reason:
        SelectionRefusal | 'held' | 'slug_taken' | 'invalid' | 'poc_retired' | 'forbidden';
    };

/**
 * Create an organization with its admin and its commercial decision
 * (PLAN.md 3.1): always a plan, with its trial and any discount. The tenant
 * is ACTIVE and its subscription TRIALING until the first charge; no card is
 * asked for at create. A billing write, so HELD unless `BILLING_WRITES=on`.
 */
export async function createTenant(input: NewTenant): Promise<CreateTenantResult> {
  if (!billingWritesEnabled()) {
    return { ok: false, reason: 'held' };
  }
  try {
    const created = await serverApi().post({
      endpoint: consoleEndpoints.tenants(),
      body: input,
      payload: createdTenantSchema.catch({ tenant: { id: '', name: '' } }),
    });
    return { ok: true, tenantId: created.tenant.id };
  } catch (cause) {
    await signInIfSignedOut(cause);
    if (isApiError(cause)) {
      if (cause.status === 502) {
        const tenant = cause.errorData?.tenant as { id?: unknown } | undefined;
        return {
          ok: false,
          reason: 'setup_incomplete',
          tenantId: typeof tenant?.id === 'string' ? tenant.id : null,
        };
      }
      if (cause.kind === 'conflict') return { ok: false, reason: 'slug_taken' };
      const code = codeOf(cause);
      if (code === 'poc_retired') return { ok: false, reason: 'poc_retired' };
      const refused = selectionRefusal(code);
      if (refused) return { ok: false, reason: refused };
      if (cause.kind === 'validation') return { ok: false, reason: 'invalid' };
      if (cause.kind === 'authorization') return { ok: false, reason: 'forbidden' };
    }
    logger.warn('console.create_tenant_failed', { cause });
    return { ok: false, reason: 'failed' };
  }
}
