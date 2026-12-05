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

/** A discount on the plan's price (Omer 05.12): percent or a fixed amount, for N months or forever. */
export interface NewDiscount {
  readonly type: 'PERCENT' | 'FIXED';
  /** Percent 1 to 100, or the amount off in the plan's currency. */
  readonly value: number;
  /** 1, 2, 3, 6 or 12; null is forever. */
  readonly durationMonths: 1 | 2 | 3 | 6 | 12 | null;
}

/**
 * A paid selection: KEYS only - no price or currency (the route refuses any).
 * The trial and the discount are part of it: the server prices both, and the
 * screen draws only its answer.
 *
 * ★ PENDING Backend's contract (05.12): `trialDays`, `discount` and
 * `includedCreditsOverride` are the names asked for, not yet the route's.
 */
export interface PaidSelection {
  readonly planVersionId: string;
  readonly chatVolumeOptionKey: string | null;
  readonly voiceVolumeOptionKey: string | null;
  /** 0 to 90; 0 charges on the first day. The first charge is this many days from today. */
  readonly trialDays: number;
  readonly discount: NewDiscount | null;
}

/**
 * The server's quote for a selection (admin-pricing.ts:1125). A read in POST
 * form: it prices, it writes nothing. Its refusal codes say which part of
 * the selection is no longer valid.
 */
export async function quoteProvisioning(
  selection: PaidSelection,
): Promise<
  | { readonly ok: true; readonly quote: ProvisioningQuote }
  | { readonly ok: false; readonly reason: 'plan_gone' | 'volume_invalid' | 'failed' }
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
    const code = isApiError(cause) ? cause.developerMessage : undefined;
    if (code === 'plan_version_not_active' || code === 'plan_version_not_found') {
      return { ok: false, reason: 'plan_gone' };
    }
    if (code === 'volume_option_invalid' || code === 'volume_option_not_enabled') {
      return { ok: false, reason: 'volume_invalid' };
    }
    logger.warn('console.quote_failed', { cause });
    return { ok: false, reason: 'failed' };
  }
}

/**
 * Always a plan (Omer 05.12): the POC, credits given away with no plan, is
 * gone from creation.
 */
export type NewTenantBilling = {
  readonly mode: 'PAID_PLAN';
  readonly commercialNote?: string;
  /** Sent only when it differs from the plan's own credits a month. */
  readonly includedCreditsOverride?: number;
} & PaidSelection;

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
      readonly reason:
        'held' | 'slug_taken' | 'invalid' | 'invalid_billing' | 'forbidden' | 'failed';
    };

/**
 * Create an organization with its admin and its commercial decision
 * (system.ts:348): always a plan, with its trial and any discount. It
 * provisions a real subscription, so it is HELD unless `BILLING_WRITES=on`.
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
      if (cause.developerMessage === 'Invalid billing selection') {
        return { ok: false, reason: 'invalid_billing' };
      }
      if (cause.kind === 'validation') return { ok: false, reason: 'invalid' };
      if (cause.kind === 'authorization') return { ok: false, reason: 'forbidden' };
    }
    logger.warn('console.create_tenant_failed', { cause });
    return { ok: false, reason: 'failed' };
  }
}
