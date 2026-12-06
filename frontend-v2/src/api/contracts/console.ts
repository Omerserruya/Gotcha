import { z } from 'zod';

/**
 * The platform console - `/api/system/*` (auth `routes/system.ts`) and the
 * billing service's sysadmin routes. SYSTEM_ADMIN only: every route is behind
 * `requireSystemAdmin()` or `requirePlatformPermission()`, both of which
 * refuse any other role (packages/shared `rbac.ts:61`,
 * `platform-permission.ts:28`).
 */

/**
 * `TenantStatus` (packages/shared `schema.prisma:46`). Read as a string: a
 * status this build has not named is drawn as its code, not a rejected list.
 */
export const TENANT_STATUSES = [
  'PENDING_ADMIN_SETUP',
  'PENDING_ONBOARDING',
  'PENDING_PAYMENT',
  'ACTIVE',
  'SUSPENDED',
] as const;
export type TenantStatus = (typeof TENANT_STATUSES)[number];

/**
 * `PlanAccessState` (packages/shared `billing/tenant-plan-access.ts:36`): how
 * an organization holds the product right now - never empty, the bad states
 * included. A string here for the same reason as the status.
 */
export const PLAN_ACCESS_STATES = [
  'ACTIVE_PAID',
  'ACTIVE_POC',
  'ACTIVE_TRIAL',
  'ACTIVE_MANUAL_CONTRACT',
  'PENDING_PAYMENT',
  'SETUP_INCOMPLETE',
  'EXPIRED',
  'CONFLICTING',
  'MISSING',
] as const;
export type PlanAccessState = (typeof PLAN_ACCESS_STATES)[number];

const nullableString = z.string().nullable().catch(null).default(null);
const count = z.number().int().nonnegative().nullable().catch(null).default(null);

/**
 * A tenant's plan, as the console sees it (`resolveTenantPlanAccess`). The
 * route's `label` is English prose; the screen names the state in its own
 * words and keeps the label only for a state it does not know.
 */
export const planAccessSchema = z.object({
  state: z.string(),
  label: z.string().catch('').default(''),
  active: z.boolean().catch(false).default(false),
  planKey: nullableString,
  /** The detail route sends it; the list does not. */
  planName: nullableString,
  expiresAt: nullableString,
  /** A person has to decide something: no plan, two plans, ended, or half set up. */
  needsReview: z.boolean().catch(false).default(false),
});
export type PlanAccess = z.infer<typeof planAccessSchema>;

/**
 * A tenant's billing, for the console list (PLAN.md 3.7) - what Omer goes
 * through one by one to set first charge dates. `mode`: POC (a POC or trial
 * plan), PLAN (any other plan), NONE (no subscription). `firstChargeAt` is an
 * Israel date, set only by the console (`chargeDateSet`); a tenant never
 * edited runs as before. `aiStopped`: the date passed with no card.
 */
export const tenantBillingSchema = z.object({
  mode: z.string(),
  planName: nullableString,
  status: nullableString,
  interval: nullableString,
  monthlyCredits: count,
  creditsLeft: z.number().nullable().catch(null).default(null),
  hasCard: z.boolean().nullable().catch(null).default(null),
  chargeDateSet: z.boolean().catch(false).default(false),
  firstChargeAt: nullableString,
  trialEndsAt: nullableString,
  currentPeriodEnd: nullableString,
  aiStopped: z.boolean().catch(false).default(false),
});
export type TenantBilling = z.infer<typeof tenantBillingSchema>;

/**
 * One row of `GET /api/system/tenants` (system.ts:101). `_count` counts open
 * conversations and CONNECTED channels only - the route's own `where`s.
 */
export const tenantRowSchema = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  status: z.string(),
  isActive: z.boolean(),
  createdAt: z.string(),
  _count: z
    .object({ users: count, conversations: count, channelAccounts: count })
    .catch({ users: null, conversations: null, channelAccounts: null })
    .default({ users: null, conversations: null, channelAccounts: null }),
  /** Null when the resolver had no verdict - drawn as "plan unknown", never as fine. */
  planAccess: planAccessSchema.nullable().catch(null).default(null),
  /** The row's billing (PLAN.md 3.7). Null when billing could not be reached: "-", never "none". */
  billing: tenantBillingSchema.nullable().catch(null).default(null),
});
export type TenantRow = z.infer<typeof tenantRowSchema>;

/** `{ data, meta }` - `data` with a sibling, so the call is `raw`. */
export const tenantListSchema = z.object({
  data: z.array(tenantRowSchema),
  meta: z.object({ total: z.number().int().nonnegative() }).nullable().catch(null).default(null),
});

/**
 * `BillingProvisioningState` (schema.prisma:4054), from
 * `GET /api/system/tenants/:id/billing-provisioning` (system.ts:880) →
 * `{ data: status | null }` - null when no request was ever made.
 */
export const provisioningStatusSchema = z
  .object({
    id: z.string(),
    state: z.string(),
    mode: nullableString,
    attemptCount: z.number().int().catch(0).default(0),
    lastAttemptAt: nullableString,
    lastFailureCode: nullableString,
    lastFailureMessage: nullableString,
    /**
     * PENDING or FAILED_RETRYABLE (billing-provisioning.service.ts:285). An
     * unread answer offers Repair, as legacy did: a refused repair says why,
     * a hidden one says nothing.
     */
    canRepair: z.boolean().catch(true).default(true),
    canResend: z.boolean().catch(false).default(false),
  })
  .nullable();
export type ProvisioningStatus = z.infer<typeof provisioningStatusSchema>;

/** One member of a tenant, as the detail route selects it (system.ts:196). */
export const tenantMemberSchema = z.object({
  id: z.string(),
  name: z.string().catch('').default(''),
  email: z.string(),
  /** ADMIN · AGENT · SYSTEM_ADMIN (a role this build does not know is kept as sent). */
  role: z.string(),
  isActive: z.boolean().catch(true).default(true),
});
export type TenantMember = z.infer<typeof tenantMemberSchema>;

/**
 * One tenant - `GET /api/system/tenants/:id` (system.ts:172) → `{ data }`.
 * The route sends the whole Tenant row and more; the console reads what it
 * draws. `_count` here is unfiltered (all conversations, all channels).
 */
export const tenantDetailSchema = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  status: z.string(),
  isActive: z.boolean(),
  createdAt: z.string(),
  _count: z
    .object({
      users: count,
      conversations: count,
      messages: count,
      channelAccounts: count,
      departments: count,
    })
    .catch({
      users: null,
      conversations: null,
      messages: null,
      channelAccounts: null,
      departments: null,
    })
    .default({
      users: null,
      conversations: null,
      messages: null,
      channelAccounts: null,
      departments: null,
    }),
  channels: z
    .array(
      z.object({
        id: z.string(),
        channel: z.string(),
        displayName: nullableString,
        connectionStatus: z.string().catch('').default(''),
      }),
    )
    .catch([])
    .default([]),
  /** Always sent on the detail (system.ts:211), with `planName`. */
  planAccess: planAccessSchema,
  /**
   * The tenant's members (system.ts:196), oldest first. `undefined` when the
   * list could not be read: never drawn as "no members".
   */
  users: z.array(tenantMemberSchema).optional().catch(undefined),
});
export type TenantDetail = z.infer<typeof tenantDetailSchema>;

/**
 * A manual edit's answer (Backend's contract, 2026-10-23): `{ data: { before,
 * after, planAccess, warnings } }`. The screen re-reads the page after, so it
 * keeps only the warnings - codes the write succeeded WITH, said beside it.
 * Read leniently: a done write is never turned into "failed" by a field.
 */
export const manualEditSchema = z
  .object({ warnings: z.array(z.string()).catch([]).default([]) })
  .catch({ warnings: [] });

/** A count the route read before deleting; unreadable is `null`, said as nothing. */
const removedCount = z.number().int().nonnegative().nullable().catch(null).default(null);

/** What a delete removed, counted before the rows went (eraseTenant's `counts`). */
const DELETED_EMPTY = {
  users: null,
  conversations: null,
  messages: null,
  channelAccounts: null,
  contacts: null,
} as const;

/**
 * A deleted tenant (DELETE /api/system/tenants/:id, Backend 2026-10-23) →
 * `{ data: { ..., counts, identitiesDeleted, uploadFiles, uploadsRemoved,
 * uploadsLeftBehind, providerLeftovers } }`. The screen says what went, and
 * keeps what the operator must act on: what is still connected on a
 * provider's side, and the files left in storage (the tenant is deleted
 * either way). Lenient: a delete that happened is never reported as
 * "failed" by a field.
 */
export const deletedTenantSchema = z
  .object({
    counts: z
      .object({
        users: removedCount,
        conversations: removedCount,
        messages: removedCount,
        channelAccounts: removedCount,
        contacts: removedCount,
      })
      .catch(DELETED_EMPTY)
      .default(DELETED_EMPTY),
    identitiesDeleted: removedCount,
    uploadFiles: removedCount,
    providerLeftovers: z.array(z.string()).catch([]).default([]),
    uploadsRemoved: z.boolean().catch(true).default(true),
    uploadsLeftBehind: z.array(z.string()).catch([]).default([]),
  })
  .catch({
    counts: DELETED_EMPTY,
    identitiesDeleted: null,
    uploadFiles: null,
    providerLeftovers: [],
    uploadsRemoved: true,
    uploadsLeftBehind: [],
  });
export type DeletedTenant = z.infer<typeof deletedTenantSchema>;

/**
 * A manual plan, date, POC or credit edit's answer (billing
 * `ManualEditResult`, through auth). The screen says the renewal plainly and
 * when access ends, from what the route answered: `renewal` "off" after every
 * plan or date edit, "unchanged" after credits. An unreadable renewal is
 * `null`: said as nothing, never guessed.
 */
export const manualBillingSchema = z
  .object({
    renewal: z.enum(['off', 'unchanged']).nullable().catch(null).default(null),
    after: z.object({ currentPeriodEnd: nullableString }).nullable().catch(null).default(null),
    warnings: z.array(z.string()).catch([]).default([]),
  })
  .catch({ renewal: null, after: null, warnings: [] });
export type ManualBilling = z.infer<typeof manualBillingSchema>;

/** The statuses a SYSTEM_ADMIN may set by hand (the route's enum). */
export const SETTABLE_STATUSES = [
  'ACTIVE',
  'PENDING_ONBOARDING',
  'PENDING_PAYMENT',
  'SUSPENDED',
] as const;
export type SettableStatus = (typeof SETTABLE_STATUSES)[number];

/**
 * About how many chat conversations an option's credits last (billing
 * 280bea284, `chatFigures`): (the plan's chat credits + the option's) / the
 * rate. Display only, never a limit (Omer 06.12). Monthly is whole, daily to
 * one decimal; the screen rounds both down.
 */
const chatFiguresSchema = z.object({ monthly: z.number(), daily: z.number() });

/**
 * A plan's volume option: KEY and daily volume - the route prices it
 * (`safeOption`). `dailyVolume` is the key's number, never a figure to show.
 * `estimate`: chat only; null for voice and from a billing that predates it.
 */
const volumeOptionSchema = z.object({
  key: z.string(),
  dailyVolume: z.number(),
  estimate: chatFiguresSchema.nullable().catch(null).default(null),
});

/**
 * Plans a paid plan can be given from - ACTIVE, PUBLIC, not sales-only
 * (billing `admin-pricing.ts:1085`) → `{ data }`. The picker's needs only:
 * the plan and its volume options by KEY. The route prices a choice itself
 * and takes keys alone.
 */
export const provisionablePlansSchema = z.array(
  z.object({
    id: z.string(),
    key: z.string(),
    name: z.string(),
    chatVolumeEnabled: z.boolean().catch(false).default(false),
    voiceVolumeEnabled: z.boolean().catch(false).default(false),
    chatOptions: z.array(volumeOptionSchema).catch([]).default([]),
    voiceOptions: z.array(volumeOptionSchema).catch([]).default([]),
    /**
     * The plan's own credits a month: the create form's prefill (AI Workforce
     * v4: 1,250, Omer 05.12). One version serves both periods (PLAN.md 1): the
     * period is chosen on the create, not by the plan.
     */
    includedCredits: z.number().int().nonnegative().nullable().catch(null).default(null),
  }),
);
export type ProvisionablePlan = z.infer<typeof provisionablePlansSchema>[number];

/**
 * A coupon (billing `coupon.service.ts:134` listCoupons) - `GET
 * /api/admin/coupons` → bare `{ coupons }`. `label` is the service's own
 * summary of the discount ("20% off").
 */
export const couponSchema = z.object({
  id: z.string(),
  code: z.string(),
  nameEn: z.string().catch('').default(''),
  nameHe: nullableString,
  /** `CouponDiscountType` (schema.prisma:3727): PERCENT · FIXED. */
  discountType: z.string(),
  percentOff: z.number().nullable().catch(null).default(null),
  amountOff: nullableString,
  currency: nullableString,
  defaultDurationMonths: z.number().int().nullable().catch(null).default(null),
  active: z.boolean(),
  maxRedemptions: z.number().int().nullable().catch(null).default(null),
  assignmentCount: z.number().int().catch(0).default(0),
  label: z.string().catch('').default(''),
});
export type Coupon = z.infer<typeof couponSchema>;
export const couponListSchema = z.object({ coupons: z.array(couponSchema) });

/**
 * One tenant's coupon assignment (coupon.service.ts:288) - `GET
 * /api/admin/coupons/tenants/:id` → bare `{ assignments }`. `live` is "is
 * discounting money right now": window open AND the coupon still active.
 * `status` is `TenantCouponStatus` (schema.prisma:3735).
 */
export const tenantCouponSchema = z.object({
  id: z.string(),
  code: z.string(),
  label: z.string().catch('').default(''),
  startsAt: z.string(),
  endsAt: nullableString,
  status: z.string(),
  live: z.boolean().catch(false).default(false),
});
export type TenantCoupon = z.infer<typeof tenantCouponSchema>;
export const tenantCouponsSchema = z.object({ assignments: z.array(tenantCouponSchema) });

/** The coupon routes' refusal codes (`refusal()`, admin-coupons.ts:42), each its own sentence. */
export const COUPON_REFUSALS = [
  'invalid_code',
  'name_required',
  'percent_out_of_range',
  'amount_required',
  'currency_required_for_fixed',
  'invalid_duration',
  'unknown_coupon',
  'coupon_inactive',
  'coupon_exhausted',
  'unknown_tenant',
  'already_assigned',
] as const;
export type CouponRefusalCode = (typeof COUPON_REFUSALS)[number];

/**
 * The quote for a selection - `POST /api/admin/pricing/provisioning/quote`
 * (PLAN.md 3.2) → `{ data }`. Every figure is the server's: the screen
 * computes no total, and what the operator approves is what provisioning
 * freezes. Per charge: monthly, or 12 months less `annualDiscountPercent`.
 * `discountedAmount` equals `fullAmount` with no discount; a discount's
 * `endsAt` null is forever. `chargeable` false: a currency that cannot be
 * charged yet - the create is refused.
 */
export const provisioningQuoteSchema = z.object({
  plan: z.object({ id: z.string(), name: z.string(), nameHe: nullableString }),
  interval: z.string(),
  currency: z.string(),
  monthlyPrice: z.string(),
  fullAmount: z.string(),
  annualDiscountPercent: z.number().catch(0).default(0),
  discountedAmount: z.string(),
  discount: z
    .object({ type: z.string(), value: z.number(), endsAt: nullableString })
    .nullable()
    .catch(null)
    .default(null),
  includedCredits: z.number(),
  trialDays: z.number().int(),
  firstChargeAt: z.string(),
  chargeable: z.boolean().catch(false).default(false),
  /**
   * About how many chat conversations the selection's credits last, the
   * credits override counted (billing 280bea284). Null from a billing that
   * predates it: the row is not drawn.
   */
  estimatedChatsMonthly: z.number().nullable().catch(null).default(null),
  estimatedChatsDaily: z.number().nullable().catch(null).default(null),
  /** An edit's quote only (PLAN.md 3.8): the tenant's billing today, the list's row. */
  current: tenantBillingSchema.nullable().catch(null).default(null),
});
export type ProvisioningQuote = z.infer<typeof provisioningQuoteSchema>;

/** `PATCH /api/system/tenants/:id/billing` (PLAN.md 3.8) → `{ data }`: what was set. */
export const tenantTermsSetSchema = z.object({
  status: nullableString,
  firstChargeAt: nullableString,
  trialDays: z.number().int().nullable().catch(null).default(null),
});

/** `GET /api/system/poc-feature-domains` (system.ts:1028) → `{ data: string[] }`. */
export const pocDomainsSchema = z.array(z.string());

/**
 * `POST /api/system/tenants` (system.ts:348) → 201 `{ data: { tenant,
 * admin, billing } }`. A 502 carries the same `data` with the tenant that WAS
 * created and its billing that was not - "repair, never create again".
 */
export const createdTenantSchema = z.object({
  tenant: z.object({ id: z.string(), name: z.string() }),
});

/**
 * A support session (auth `routes/support-sessions.ts` `view()`): a GOTCHA
 * admin working inside `tenantId` as its admin until `expiresAt`. Loose, and
 * only the fields the console and the banner draw are required.
 */
export const supportSessionSchema = z.looseObject({
  id: z.string().min(1),
  tenantId: z.string().min(1),
  tenantName: z
    .string()
    .nullish()
    .transform((name) => name ?? null),
  reason: z
    .string()
    .nullish()
    .transform((reason) => reason ?? null),
  startedAt: z.string().min(1),
  expiresAt: z.string().min(1),
});
export type SupportSession = z.infer<typeof supportSessionSchema>;

/** The `current` read: `{ data: null }` is no live session, never an unread one. */
export const currentSupportSessionSchema = supportSessionSchema.nullable();
