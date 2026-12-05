import type { TenantBilling } from '@/api/contracts/console';

/**
 * A tenant's billing in one word, for the list (Supervisor 05.12): from the
 * row's billing (PLAN.md 3.7), never from the plan resolver - which called a
 * POC and a tenant with no subscription "paid plan" alike. In order: the AI
 * stopped outranks everything; then none, canceled, unpaid, POC, a trial
 * (until its date), paying.
 */
export type BillingBadge =
  | { readonly kind: 'stopped' | 'none' | 'canceled' | 'dunning' | 'poc' | 'paying' | 'other' }
  | { readonly kind: 'trial'; readonly until: string | null };

export function billingBadge(billing: TenantBilling): BillingBadge {
  if (billing.aiStopped) return { kind: 'stopped' };
  if (billing.mode === 'NONE') return { kind: 'none' };
  if (billing.status === 'CANCELED') return { kind: 'canceled' };
  if (billing.status === 'PAST_DUE' || billing.status === 'SUSPENDED') return { kind: 'dunning' };
  if (billing.mode === 'POC') return { kind: 'poc' };
  if (billing.status === 'TRIALING') {
    return { kind: 'trial', until: billing.firstChargeAt ?? billing.trialEndsAt };
  }
  if (billing.status === 'ACTIVE') return { kind: 'paying' };
  return { kind: 'other' };
}
