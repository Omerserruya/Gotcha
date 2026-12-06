'use server';

import { billingWritesEnabled } from '@/api/client/billing-writes';
import { isApiError } from '@/api/client/api-error';
import { serverApi } from '@/api/client/server-api';
import { signInIfSignedOut } from '@/api/client/signed-out';
import {
  createdTenantSchema,
  provisioningQuoteSchema,
  tenantTermsSetSchema,
  type ProvisioningQuote,
} from '@/api/contracts/console';
import { consoleEndpoints } from '@/api/endpoints/registry';
import { logger } from '@/observability/logger';

import { CUSTOM_APP_REFUSALS, type CustomAppRefusal } from './create-custom-app';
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
  /** 0 to 365, counted in Asia/Jerusalem; the server returns the first charge date. */
  readonly trialDays: number;
  readonly discount: NewDiscount | null;
}

/**
 * The terms as an existing tenant's edit sends them (PLAN.md 3.8): the plan
 * may be left out, and the tenant keeps its own (a POC or none gets AI
 * Workforce).
 */
export type TermsSelection = Omit<PaidSelection, 'planVersionId'> & {
  readonly planVersionId?: string;
};

export type QuoteResult =
  | { readonly ok: true; readonly quote: ProvisioningQuote }
  | { readonly ok: false; readonly reason: SelectionRefusal };

/** The code a refusal carries: the `code`, or the bare `{ error }` routes put it in. */
const codeOf = (cause: unknown) =>
  isApiError(cause) ? (cause.code ?? cause.developerMessage) : undefined;

/**
 * The server's quote for a selection (PLAN.md 3.2). A read in POST form: it
 * prices, it writes nothing. Its refusal codes say which part is not valid.
 * With `tenantId` it is an edit's quote (3.8): it adds the tenant's billing
 * today, and refuses what the edit would.
 */
export async function quoteProvisioning(
  selection: TermsSelection,
  tenantId?: string,
): Promise<QuoteResult> {
  try {
    const quote = await serverApi().post({
      endpoint: consoleEndpoints.quote(),
      body: tenantId ? { ...selection, tenantId } : selection,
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
  /**
   * The store's private Shopify app, pasted at create (Backend 06.12). Left
   * out entirely when there is none. Checked before anything is created; the
   * link is emailed to the owner once they accept the invite.
   * ★★ The secret goes one way: never logged, never read back.
   */
  readonly shopifyCustomApp?: NewCustomApp;
}

export interface NewCustomApp {
  /** `<name>.myshopify.com`, as `myshopifyOf` made it. */
  readonly shopDomain: string;
  readonly clientId: string;
  readonly clientSecret: string;
  /** https://admin.shopify.com/... ; valid 7 days (the route's default). */
  readonly installLink: string;
}

export type CreateTenantResult =
  | { readonly ok: true; readonly tenantId: string }
  /**
   * 502: the tenant WAS created and its billing setup did not complete. Not
   * a failure to create - "repair it on its page, never create it again".
   */
  | { readonly ok: false; readonly reason: 'setup_incomplete'; readonly tenantId: string | null }
  /** The Shopify block was refused: nothing was created. */
  | { readonly ok: false; readonly reason: 'custom_app'; readonly code: CustomAppRefusal }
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
      const code = codeOf(cause);
      // By code first: a store or client id in use must never read as "slug taken".
      if ((CUSTOM_APP_REFUSALS as readonly unknown[]).includes(code)) {
        return { ok: false, reason: 'custom_app', code: code as CustomAppRefusal };
      }
      if (cause.kind === 'conflict') return { ok: false, reason: 'slug_taken' };
      if (code === 'poc_retired') return { ok: false, reason: 'poc_retired' };
      const refused = selectionRefusal(code);
      if (refused) return { ok: false, reason: refused };
      if (cause.kind === 'validation') return { ok: false, reason: 'invalid' };
      if (cause.kind === 'authorization') return { ok: false, reason: 'forbidden' };
    }
    // ★★ Status and code alone: the request may carry the app's client secret.
    logger.warn('console.create_tenant_failed', {
      status: isApiError(cause) ? cause.status : undefined,
      code: codeOf(cause),
    });
    return { ok: false, reason: 'failed' };
  }
}

export type TenantTermsResult =
  | { readonly ok: true; readonly firstChargeAt: string | null }
  | {
      readonly ok: false;
      /** `unreachable`: billing was not reached, and nothing changed (502). */
      readonly reason: SelectionRefusal | 'held' | 'invalid' | 'forbidden' | 'unreachable';
    };

/**
 * An existing tenant's terms (Omer 05.12; PLAN.md 3.8): its plan, credits,
 * trial until a first charge date, and any discount. A POC or a tenant with
 * no plan moves onto a plan, TRIALING until the date; a paying tenant is not
 * charged before it. A billing write, so HELD unless `BILLING_WRITES=on`.
 */
export async function setTenantTerms(
  tenantId: string,
  terms: TermsSelection,
): Promise<TenantTermsResult> {
  if (!billingWritesEnabled()) {
    return { ok: false, reason: 'held' };
  }
  try {
    const set = await serverApi().patch({
      endpoint: consoleEndpoints.tenantTerms(tenantId),
      body: terms,
      payload: tenantTermsSetSchema.catch({ status: null, firstChargeAt: null, trialDays: null }),
    });
    return { ok: true, firstChargeAt: set.firstChargeAt };
  } catch (cause) {
    await signInIfSignedOut(cause);
    if (isApiError(cause)) {
      if (cause.status === 502) return { ok: false, reason: 'unreachable' };
      const refused = selectionRefusal(codeOf(cause));
      if (refused) return { ok: false, reason: refused };
      if (cause.kind === 'not_found') return { ok: false, reason: 'tenant_gone' };
      if (cause.kind === 'validation') return { ok: false, reason: 'invalid' };
      if (cause.kind === 'authorization') return { ok: false, reason: 'forbidden' };
    }
    logger.warn('console.tenant_terms_failed', { cause });
    return { ok: false, reason: 'failed' };
  }
}
