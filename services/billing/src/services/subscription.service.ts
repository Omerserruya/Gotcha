/**
 * Subscription lifecycle.
 *
 *   Trial:     signup → TRIALING (card already tokenized) → first charge → ACTIVE
 *   Upgrade:   immediate, prorated, included credits topped up now
 *   Downgrade: DEFERRED via PendingSubscriptionChange (never mutate active sub)
 *   Volume:    a selector change on the same plan - up is immediate, down defers
 *   Cancel:    deferred to period end (resume clears it)
 *   Renew:     charge at period end → roll period + reset included credits
 *   Dunning:   charge fail → PAST_DUE → (handled by dunning.service) → SUSPENDED
 *
 * Commercial snapshot
 * -------------------
 * Renewal charges the SNAPSHOT price and grants the SNAPSHOT credit allowance,
 * not whatever the live Plan row currently says. That is what makes plan
 * versioning real: publishing a new version of `ai_workforce` changes what new
 * subscribers pay and leaves every existing subscription on the terms it agreed
 * to, until it is explicitly migrated. Subscriptions predating the snapshot
 * columns fall back to the live plan, so nothing breaks mid-migration.
 *
 * Entitlements are recomputed via materializeEntitlements() (plan defaults ⊕
 * overrides → TenantFeature). Included credits use rolloverIncluded() (expire
 * the old period, grant the new). Purchased credits are NEVER touched here.
 */
import { prisma, materializeEntitlements, rolloverIncluded, rolloverIncludedOnce, grantUnits, getBalance, expireDueLots, refreshUsdIlsRate } from "@chatcenter/shared";
import type { Subscription, SubscriptionStatus } from "@prisma/client";
import { ensureBillableEntity, getEntityIdForTenant, tenantsForEntity } from "./billable-entity.service";
import { getPlan, getActivePlanVersion, isUpgrade, assertSelectable } from "./plan.service";
import { quote, snapshotFor } from "./pricing.service";
import { currentPeriod, nextPeriod, periodKeyFor, creditMonthOf, addMonths } from "../lib/period";
import { emitBillingEvent } from "../lib/events";
import { chargeFor, chargeFigures, chargeRefusal, type ChargeFigures } from "./invoice.service";
import { unsuspendTenants } from "./tenant-status.service";
import { expireDuePocs, reconcileLiveEvaluations } from "./poc.service";
import { resolveDiscount, expireDueAssignments } from "./coupon.service";
import { chargeAmountFor, endDueConsoleTrials, markTrialEnded, sendTrialReminders, cancelConsoleTrial, ConsoleBillingRefusal } from "./console-billing.service";
import { MANUAL_EVENT_TYPES } from "./manual-edit.service";

const TRIAL_DAYS = parseInt(process.env.BILLING_TRIAL_DAYS || "14", 10);

async function recordEvent(
  subscriptionId: string,
  type: string,
  from: SubscriptionStatus | null,
  to: SubscriptionStatus | null,
  actor?: string,
  metadata?: Record<string, unknown>,
): Promise<void> {
  await prisma.subscriptionEvent.create({ data: { subscriptionId, type, fromStatus: from, toStatus: to, actor: actor ?? "system", metadata: (metadata ?? {}) as any } });
}

/** Grant/refresh the INCLUDED allowance for every tenant funded by the entity. */
async function grantIncludedForEntity(entityId: string, allowance: number, periodKey: string, expiresAt: Date, source: string): Promise<void> {
  const tenants = await tenantsForEntity(entityId);
  for (const t of tenants) await rolloverIncluded(t, periodKey, allowance, expiresAt, source);
}

async function materializeForEntity(entityId: string, actor?: string): Promise<void> {
  const tenants = await tenantsForEntity(entityId);
  for (const t of tenants) await materializeEntitlements(t, actor);
}

/**
 * The recurring price this subscription is actually on.
 *
 * The snapshot wins. A subscription created before the snapshot columns existed
 * has none, and falls back to its pinned plan version's price - which is still
 * its own version, not the newest one.
 */
export function contractedPrice(sub: { snapshotPrice: unknown }, plan: { basePrice: unknown } | null): number {
  if (sub.snapshotPrice != null) return Number(sub.snapshotPrice);
  return plan?.basePrice != null ? Number(plan.basePrice) : 0;
}

/** The recurring credit allowance this subscription is actually on. */
export function contractedCredits(sub: { snapshotIncludedCredits: number | null; creditsOverride?: number | null }, plan: { includedAiUnits: number } | null): number {
  // The console's monthly override (set only with a first charge date) wins over the plan's.
  if (sub.creditsOverride != null) return sub.creditsOverride;
  if (sub.snapshotIncludedCredits != null) return sub.snapshotIncludedCredits;
  return plan?.includedAiUnits ?? 0;
}

/** The default volume option keys for a plan, used when the customer picks none. */
async function defaultVolumeKeys(planId: string, plan: { chatVolumeEnabled: boolean; voiceVolumeEnabled: boolean }) {
  const options = await prisma.planVolumeOption.findMany({ where: { planId, isDefault: true, enabled: true } });
  return {
    chatVolumeOptionKey: plan.chatVolumeEnabled ? options.find((o) => o.channel === "CHAT")?.key ?? null : null,
    voiceVolumeOptionKey: plan.voiceVolumeEnabled ? options.find((o) => o.channel === "VOICE")?.key ?? null : null,
  };
}

// ── Trial ───────────────────────────────────────────────────────────────────

export async function createTrialSubscription(input: {
  tenantId: string;
  planKey: string;
  billingProfileId?: string;
  chatVolumeOptionKey?: string | null;
  voiceVolumeOptionKey?: string | null;
  actor?: string;
}): Promise<Subscription> {
  const entityId = await ensureBillableEntity(input.tenantId);
  // New subscribers always land on the plan key's ACTIVE version. Falling back
  // to version 1 would silently sign someone up to a retired revision.
  const plan = (await getActivePlanVersion(input.planKey)) ?? (await getPlan(input.planKey));
  if (!plan) throw new Error(`unknown plan ${input.planKey}`);

  // Mandatory card-on-file (tokenized + J5-verified on the PayPage) BEFORE the
  // trial starts. No card → no trial; the entity exists but stays unprovisioned
  // until a payment method is added. Skipped if a subscription already exists
  // (idempotent re-provision / plan change after the card is on file).
  const existing = await prisma.subscription.findUnique({ where: { billableEntityId: entityId } });
  if (!existing) {
    const profile = await prisma.billingProfile.findUnique({
      where: { billableEntityId: entityId },
      include: { paymentMethods: { where: { status: "ACTIVE" }, take: 1 } },
    });
    if (!profile || profile.paymentMethods.length === 0) {
      throw new Error("payment_method_required");
    }
  }

  const now = new Date();
  const trialEndsAt = new Date(now.getTime() + TRIAL_DAYS * 24 * 60 * 60 * 1000);
  const periodKey = periodKeyFor(now);

  // Default the volume selectors the plan actually offers, then price the whole
  // selection SERVER-SIDE and freeze it as the commercial snapshot.
  const defaults = await defaultVolumeKeys(plan.id, plan);
  const q = await quote({
    planKey: plan.key,
    planVersion: plan.version,
    chatVolumeOptionKey: input.chatVolumeOptionKey ?? defaults.chatVolumeOptionKey,
    voiceVolumeOptionKey: input.voiceVolumeOptionKey ?? defaults.voiceVolumeOptionKey,
    tenantId: input.tenantId,
  });
  const snapshot = snapshotFor(q);

  const sub = await prisma.subscription.upsert({
    where: { billableEntityId: entityId },
    create: {
      billableEntityId: entityId,
      billingProfileId: input.billingProfileId,
      planKey: plan.key,
      planVersion: plan.version,
      status: "TRIALING",
      enforcementEnabled: true,
      trialEndsAt,
      currentPeriodStart: now,
      currentPeriodEnd: trialEndsAt,
      billingInterval: plan.billingInterval,
      ...snapshot,
    },
    update: {
      billingProfileId: input.billingProfileId,
      planKey: plan.key,
      planVersion: plan.version,
      status: "TRIALING",
      enforcementEnabled: true,
      trialEndsAt,
      currentPeriodStart: now,
      currentPeriodEnd: trialEndsAt,
      billingInterval: plan.billingInterval,
      ...snapshot,
    },
  });

  await materializeForEntity(entityId, input.actor);
  await grantIncludedForEntity(entityId, q.includedCredits, periodKey, trialEndsAt, `trial:${plan.key}`);
  await recordEvent(sub.id, "trial_started", null, "TRIALING", input.actor, { planKey: plan.key, planVersion: plan.version, trialEndsAt });
  await emitBillingEvent({ type: "subscription.trial_started", tenantId: input.tenantId, data: { planKey: plan.key, trialEndsAt } });
  return sub;
}

// ── Activation / renewal (charge then roll period) ───────────────────────────

/** Charge the plan price and, on success, activate + reset included Units. */
export async function activateOrRenew(subscriptionId: string, opts: { reason: "trial_end" | "renewal" } = { reason: "renewal" }): Promise<{ success: boolean }> {
  const sub = await prisma.subscription.findUnique({ where: { id: subscriptionId } });
  if (!sub) return { success: false };
  const plan = await getPlan(sub.planKey, sub.planVersion);
  if (!plan) return { success: false };
  const tenantId = (await tenantsForEntity(sub.billableEntityId))[0];

  const periodStart = new Date();
  // A console subscription billed yearly: one charge for 12 months (Omer, 2026-12-05). Every other subscription keeps
  // the monthly period it has today.
  const annual = !!sub.chargeDateSetAt && sub.billingInterval === "ANNUAL";
  const period = annual ? { start: periodStart, end: addMonths(periodStart, 12), key: periodKeyFor(periodStart) } : currentPeriod(periodStart);

  // Charge the CONTRACTED price - the snapshot the customer agreed to, not
  // whatever the live plan row says today. Sales-only / grandfathered plans
  // (no price) skip charging entirely. Annual: x12 less the plan version's annual discount.
  const price = annual ? chargeAmountFor(contractedPrice(sub, plan), "ANNUAL", plan.annualDiscountPercent) : contractedPrice(sub, plan);
  const currency = sub.snapshotCurrency ?? plan.currency;

  // A coupon discounts the CHARGE, never the contract: `price` above stays the
  // price the customer agreed to, and the discount is resolved per period so a
  // window that closed mid-subscription simply stops applying at the next
  // renewal. The same resolver feeds the billing page, which is what makes the
  // number shown there the number taken from the card.
  const discount = await resolveDiscount({ tenantId, listPrice: price, currency, at: periodStart });
  const payable = discount.net.minor / 100;

  if (payable > 0) {
    const res = await chargeFor({
      entityId: sub.billableEntityId,
      tenantId,
      type: "SUBSCRIPTION",
      amount: payable,
      currency,
      description: `${plan.name} subscription (${period.key})`,
      idempotencyKey: `sub:${subscriptionId}:${period.key}`,
      discount: discount.coupon
        ? {
            listAmount: discount.list.minor / 100,
            discountAmount: discount.discount.minor / 100,
            couponCode: discount.coupon.code,
          }
        : undefined,
    });
    if (res.outcomeUnknown) {
      // We do not know whether the customer was charged. PAST_DUE would put
      // them into the dunning ladder, and dunning retries - which would take
      // the money a second time if the first charge actually landed. The
      // subscription is left where it is, and a human reconciles.
      await recordEvent(subscriptionId, "renewal_outcome_unknown", sub.status, sub.status, "scheduler", {
        invoiceId: res.invoiceId,
        reason: res.failureCode,
      });
      await emitBillingEvent({
        type: "subscription.renewal_unknown",
        tenantId,
        data: { invoiceId: res.invoiceId, reason: res.failureCode },
      });
      return { success: false };
    }
    if (!res.success) {
      // A console trial's first charge that fails is not dunning: the trial ends, the AI stops, the account stays
      // open, and adding or fixing the card charges again (console-billing.service).
      if (sub.chargeDateSetAt && sub.status === "TRIALING") {
        await markTrialEnded(sub, new Date(), "charge_failed");
        return { success: false };
      }
      await prisma.subscription.update({ where: { id: subscriptionId }, data: { status: "PAST_DUE" } });
      await recordEvent(subscriptionId, "renewal_failed", sub.status, "PAST_DUE", "scheduler", { invoiceId: res.invoiceId });
      await emitBillingEvent({ type: "subscription.past_due", tenantId, data: { reason: res.failureCode } });
      return { success: false };
    }
  }

  await prisma.subscription.update({
    where: { id: subscriptionId },
    data: { status: "ACTIVE", currentPeriodStart: period.start, currentPeriodEnd: period.end, trialEndsAt: null, ...(sub.chargeDateSetAt ? { trialEndedAt: null } : {}) },
  });
  await unsuspendTenants(sub.billableEntityId);
  // Roll the period: EXPIRE the prior period's INCLUDED remainder (use-it-or-
  // lose-it, with an explicit EXPIRE ledger entry for auditability) and grant
  // the new period's allowance. Purchased credits are untouched, because they
  // are the customer's property and do not reset with the billing period.
  await rolloverIncluded(tenantId, period.key, contractedCredits(sub, plan), period.end, `plan:${plan.key}`);
  await recordEvent(subscriptionId, opts.reason === "trial_end" ? "activated" : "renewed", sub.status, "ACTIVE", "scheduler");
  await emitBillingEvent({ type: "subscription.activated", tenantId, data: { planKey: plan.key, periodEnd: period.end } });
  return { success: true };
}

// ── Plan change ──────────────────────────────────────────────────────────────

export interface ChangePlanInput {
  tenantId: string;
  targetPlanKey: string;
  /** Volume selector keys. Prices and credits are NEVER accepted from a client. */
  chatVolumeOptionKey?: string | null;
  voiceVolumeOptionKey?: string | null;
  actor?: string;
  /**
   * What the confirm showed (previewPlanChange): the exact gross and the rate
   * version. When given, an upgrade that would charge anything else is refused
   * with charge_amount_changed and nothing is charged.
   */
  expectedChargeAmount?: string;
  expectedFxRateVersion?: number;
}

export interface ChangePlanResult {
  applied: "immediate" | "scheduled";
  effectiveAt?: Date | null;
  monthlyPrice: string;
  currency: string;
  includedCredits: number;
}

/**
 * Change plan and/or volume selection.
 *
 * The client sends KEYS only. `quote()` re-derives price, credits and estimate
 * server-side from the catalog, so a tampered payload cannot buy AI Voice at
 * Foundation's price.
 *
 * Direction decides timing: anything that RAISES what the customer pays applies
 * immediately with a prorated charge; anything that LOWERS it is deferred to
 * period end, so a downgrade never takes away capability the customer has
 * already paid for.
 */
/**
 * What a change would do, read only: shared by changePlan and the preview so
 * the two can never decide differently.
 */
export async function decidePlanChange(input: ChangePlanInput) {
  const entityId = await getEntityIdForTenant(input.tenantId);
  if (!entityId) throw new Error("no billable entity");
  const sub = await prisma.subscription.findUnique({ where: { billableEntityId: entityId } });
  if (!sub) throw new Error("no subscription");

  await assertSelectable(input.targetPlanKey, input.tenantId);
  const target = (await getActivePlanVersion(input.targetPlanKey)) ?? (await getPlan(input.targetPlanKey));
  if (!target) throw new Error(`unknown plan ${input.targetPlanKey}`);

  const samePlan = sub.planKey === target.key;
  const defaults = await defaultVolumeKeys(target.id, target);
  // On the SAME plan, keep the current selection unless the caller changes it.
  // On a DIFFERENT plan, an unspecified selector falls back to that plan's
  // default rather than carrying over a key that may not exist there.
  const chatKey =
    input.chatVolumeOptionKey !== undefined
      ? input.chatVolumeOptionKey
      : samePlan
        ? sub.chatVolumeOptionKey
        : defaults.chatVolumeOptionKey;
  const voiceKey =
    input.voiceVolumeOptionKey !== undefined
      ? input.voiceVolumeOptionKey
      : samePlan
        ? sub.voiceVolumeOptionKey
        : defaults.voiceVolumeOptionKey;

  const q = await quote({
    planKey: target.key,
    planVersion: target.version,
    chatVolumeOptionKey: chatKey,
    voiceVolumeOptionKey: voiceKey,
    tenantId: input.tenantId,
  });

  const fromPlan = await getPlan(sub.planKey, sub.planVersion);
  const currentPrice = contractedPrice(sub, fromPlan);
  const newPrice = Number(q.monthlyPrice.minor) / 100;

  // "Up" means the customer will pay more - whether that came from a higher
  // tier or from a bigger volume selector on the same tier.
  const tierUp = samePlan ? false : await isUpgrade(sub.planKey, target.key, sub.planVersion, target.version);
  const goingUp = newPrice > currentPrice || (tierUp && newPrice >= currentPrice);

  // Charge the prorated difference FIRST. Granting the new plan's features and
  // credits on a failed charge would hand out paid entitlements to a declined
  // card. A TRIALING subscription has no money due yet, so it upgrades without
  // an immediate charge and the higher price lands at trial-end activation.
  const proration = Math.max(0, newPrice - currentPrice);
  const chargeDue = goingUp && proration > 0 && sub.status !== "TRIALING";
  return { entityId, sub, target, samePlan, chatKey, voiceKey, q, currentPrice, newPrice, goingUp, proration, chargeDue };
}

export interface PlanChangePreview {
  applied: "immediate" | "scheduled";
  /** The exact amount the card is charged now (VAT included), or null when nothing is charged now. */
  chargeNow: (Omit<ChargeFigures, "hasPaymentMethod"> & { vatIncluded: true }) | null;
  /** Why the charge would be refused, with the code the charge itself records. Then chargeNow is null. */
  refused: { code: "charge_not_priceable" | "charge_not_taxable"; reason: string } | null;
  /** False: the charge would fail no_payment_method. */
  hasPaymentMethod: boolean | null;
  /** True when a charge is due now and there is no card: change-plan refuses payment_method_required. */
  paymentMethodRequired: boolean;
  effectiveAt: string;
  newMonthly: { amount: string; currency: string };
}

/**
 * What change-plan would do and charge, with no side effect: the same
 * decision (decidePlanChange) and the same figures (chargeFigures) the change
 * itself uses. Reads only; never the provider.
 */
export async function previewPlanChange(input: ChangePlanInput, now = new Date()): Promise<PlanChangePreview> {
  const d = await decidePlanChange(input);
  const newMonthly = { amount: d.newPrice.toFixed(2), currency: d.q.currency };
  if (!d.goingUp) {
    return { applied: "scheduled", chargeNow: null, refused: null, hasPaymentMethod: null, paymentMethodRequired: false, effectiveAt: (d.sub.currentPeriodEnd ?? now).toISOString(), newMonthly };
  }
  if (!d.chargeDue) {
    return { applied: "immediate", chargeNow: null, refused: null, hasPaymentMethod: null, paymentMethodRequired: false, effectiveAt: now.toISOString(), newMonthly };
  }
  try {
    const { hasPaymentMethod, ...figures } = await chargeFigures({ entityId: d.entityId, amount: d.proration, currency: d.q.currency, now });
    return { applied: "immediate", chargeNow: { ...figures, vatIncluded: true }, refused: null, hasPaymentMethod, paymentMethodRequired: hasPaymentMethod === false, effectiveAt: now.toISOString(), newMonthly };
  } catch (err) {
    return { applied: "immediate", chargeNow: null, refused: chargeRefusal(err), hasPaymentMethod: null, paymentMethodRequired: false, effectiveAt: now.toISOString(), newMonthly };
  }
}

/** A Core charge is due and there is no card on file. Nothing was charged. */
export class PaymentMethodRequired extends Error {
  readonly code = "payment_method_required";
  constructor() { super("payment_method_required"); this.name = "PaymentMethodRequired"; }
}

export class ChargeAmountChanged extends Error {
  constructor() { super("charge_amount_changed"); this.name = "ChargeAmountChanged"; }
}

export async function changePlan(input: ChangePlanInput): Promise<ChangePlanResult> {
  const { entityId, sub, target, samePlan, chatKey, voiceKey, q, goingUp, proration, chargeDue } = await decidePlanChange(input);

  const snapshot = snapshotFor(q);
  const priceString = snapshot.snapshotPrice;

  if (goingUp) {
    const periodKey = sub.currentPeriodStart ? periodKeyFor(sub.currentPeriodStart) : periodKeyFor(new Date());
    const periodEnd = sub.currentPeriodEnd ?? new Date();
    const tenantId = input.tenantId;

    if (chargeDue) {
      // The confirm's figure, held to: refused before anything is written when
      // the charge has moved since (a new rate, a changed price).
      let expectedGross: string | undefined;
      if (input.expectedChargeAmount !== undefined) {
        let now: ChargeFigures | null = null;
        try { now = await chargeFigures({ entityId, amount: proration, currency: q.currency }); } catch { now = null; }
        expectedGross = Number(input.expectedChargeAmount).toFixed(2);
        const moved = !now || now.gross !== expectedGross ||
          (input.expectedFxRateVersion !== undefined && now.fxRateVersion !== input.expectedFxRateVersion);
        // Unpriceable now: chargeFor refuses with its own code, as it always has.
        if (now && moved) throw new ChargeAmountChanged();
      }
      // Scope the idempotency key to the payment method that will be charged.
      // A failed attempt (no/declined card) must not permanently block a retry
      // after the customer adds a valid card; a double-click on the SAME card
      // stays idempotent because the key is identical.
      const billingProfile = await prisma.billingProfile.findUnique({
        where: { billableEntityId: entityId },
        include: { paymentMethods: { where: { status: "ACTIVE" }, orderBy: { isDefault: "desc" }, take: 1 } },
      });
      // No card: refused BEFORE any charge or invoice, with its own code
      // (split billing 2026-10-28). Reached through the charge it read as
      // upgrade_payment_failed:no_payment_method, which Shopify's reviewer took
      // for a failed off-platform payment. Core is GOTCHA's, nothing else.
      if (!billingProfile?.paymentMethods[0]) throw new PaymentMethodRequired();
      const pmKey = billingProfile.paymentMethods[0].id;
      const selection = [chatKey, voiceKey].filter(Boolean).join("+") || "base";
      const res = await chargeFor({
        entityId,
        tenantId,
        type: "SUBSCRIPTION",
        amount: proration,
        currency: q.currency,
        description: samePlan ? `${target.name} volume change (prorated)` : `Upgrade to ${target.name} (prorated)`,
        // A confirmed figure is part of the key: a re-preview at a new figure is a
        // new attempt, a double-click on the same one stays idempotent.
        idempotencyKey: `upgrade:${sub.id}:${periodKey}:${target.key}:${target.version}:${selection}:${pmKey}${expectedGross ? `:${expectedGross}` : ""}`,
        ...(expectedGross ? { expectedGross } : {}),
      });
      if (res.outcomeUnknown) {
        // The plan is NOT flipped - we cannot confirm they paid for it. But
        // telling them the payment failed would be worse than saying nothing:
        // they may have been charged, and "failed" invites them to try again.
        // Flagged for reconciliation, which can complete the upgrade once the
        // provider's own records settle it.
        await emitBillingEvent({
          type: "payment.reconciliation_required",
          tenantId,
          data: { invoiceId: res.invoiceId, context: "upgrade", targetPlan: target.key },
        });
        throw new Error("upgrade_payment_outcome_unknown");
      }
      // Moved between the check above and the charge: nothing was charged, and
      // it is not a failed payment; the screen asks again with the new figure.
      if (!res.success && res.failureCode === "charge_amount_changed") throw new ChargeAmountChanged();
      if (!res.success) {
        await emitBillingEvent({ type: "payment.failed", tenantId, data: { invoiceId: res.invoiceId, reason: res.failureCode, context: "upgrade", targetPlan: target.key } });
        throw new Error(`upgrade_payment_failed:${res.failureCode ?? "charge_failed"}`);
      }
    }

    // Payment settled (or nothing due) → now it is safe to flip the plan, write
    // the new commercial snapshot, recompute entitlements and top up credits.
    await prisma.subscription.update({
      where: { id: sub.id },
      data: { planKey: target.key, planVersion: target.version, billingInterval: target.billingInterval, ...snapshot },
    });
    await materializeForEntity(entityId, input.actor);
    const bal = await getBalance(tenantId);
    const delta = Math.max(0, q.includedCredits - bal.includedAllowance);
    if (delta > 0) {
      await grantUnits({
        tenantId, bucket: "INCLUDED", grantType: "PLAN", units: delta, periodKey,
        expiresAt: periodEnd, source: `upgrade:${target.key}`, includedAllowance: q.includedCredits,
      });
    }
    await recordEvent(sub.id, "plan_changed", sub.status, sub.status, input.actor, {
      from: sub.planKey, to: target.key, version: target.version, chatKey, voiceKey, kind: samePlan ? "volume_up" : "upgrade",
    });
    await emitBillingEvent({ type: "subscription.plan_changed", tenantId, data: { from: sub.planKey, to: target.key, when: "immediate" } });
    return { applied: "immediate", monthlyPrice: priceString, currency: q.currency, includedCredits: q.includedCredits };
  }

  // Going down → deferred to period end. The current plan, its features, its
  // limits and its credits all stay exactly as they are until then.
  const effectiveAt = sub.currentPeriodEnd ?? new Date();
  const changeType = samePlan ? "VOLUME_CHANGE" : "DOWNGRADE";
  await prisma.pendingSubscriptionChange.upsert({
    where: { subscriptionId: sub.id },
    create: {
      subscriptionId: sub.id, changeType, targetPlanKey: target.key, targetPlanVersion: target.version,
      targetChatVolumeKey: chatKey, targetVoiceVolumeKey: voiceKey, effectiveAt, createdBy: input.actor,
    },
    update: {
      changeType, targetPlanKey: target.key, targetPlanVersion: target.version,
      targetChatVolumeKey: chatKey, targetVoiceVolumeKey: voiceKey, effectiveAt, createdBy: input.actor, appliedAt: null,
    },
  });
  await recordEvent(sub.id, samePlan ? "volume_change_scheduled" : "downgrade_scheduled", sub.status, sub.status, input.actor, {
    to: target.key, chatKey, voiceKey, effectiveAt,
  });
  await emitBillingEvent({
    type: "subscription.plan_changed",
    tenantId: input.tenantId,
    data: { from: sub.planKey, to: target.key, when: "period_end", effectiveAt },
  });
  return { applied: "scheduled", effectiveAt, monthlyPrice: priceString, currency: q.currency, includedCredits: q.includedCredits };
}

/** Change only the chat/voice volume selection on the current plan. */
export async function changeVolume(input: {
  tenantId: string;
  chatVolumeOptionKey?: string | null;
  voiceVolumeOptionKey?: string | null;
  actor?: string;
}): Promise<ChangePlanResult> {
  const entityId = await getEntityIdForTenant(input.tenantId);
  if (!entityId) throw new Error("no billable entity");
  const sub = await prisma.subscription.findUnique({ where: { billableEntityId: entityId } });
  if (!sub) throw new Error("no subscription");
  return changePlan({ ...input, targetPlanKey: sub.planKey });
}

// ── Cancel / resume (deferred to period end) ─────────────────────────────────

export async function cancelSubscription(input: { tenantId: string; actor?: string }): Promise<{ status: string; effectiveAt: string | null; charged: boolean; cancelAtPeriodEnd?: boolean }> {
  const entityId = await getEntityIdForTenant(input.tenantId);
  if (!entityId) throw new Error("no billable entity");
  const sub = await prisma.subscription.findUnique({ where: { billableEntityId: entityId } });
  if (!sub) throw new Error("no subscription");
  if (sub.status === "CANCELED") throw new ConsoleBillingRefusal("already_canceled", 409);
  // A console trial (first charge date set in the console): immediate, with no charge (Omer, 2026-12-05).
  if (sub.chargeDateSetAt && sub.status === "TRIALING") return cancelConsoleTrial(sub, input.tenantId, input.actor);
  await prisma.subscription.update({ where: { id: sub.id }, data: { cancelAtPeriodEnd: true } });
  await prisma.pendingSubscriptionChange.upsert({
    where: { subscriptionId: sub.id },
    create: { subscriptionId: sub.id, changeType: "CANCEL", effectiveAt: sub.currentPeriodEnd ?? new Date(), createdBy: input.actor },
    update: { changeType: "CANCEL", targetPlanKey: null, effectiveAt: sub.currentPeriodEnd ?? new Date(), createdBy: input.actor, appliedAt: null },
  });
  await recordEvent(sub.id, "cancel_scheduled", sub.status, sub.status, input.actor, { effectiveAt: sub.currentPeriodEnd });
  await emitBillingEvent({ type: "subscription.canceled", tenantId: input.tenantId, data: { when: "period_end", effectiveAt: sub.currentPeriodEnd } });
  return { status: sub.status, cancelAtPeriodEnd: true, effectiveAt: sub.currentPeriodEnd ? sub.currentPeriodEnd.toISOString() : null, charged: false };
}

/**
 * Events that set a subscription's commercial terms. The latest one says who
 * set them: a customer or the billing cycle, or an operator by hand.
 */
const TERMS_EVENT_TYPES = [
  "trial_started", "activated", "renewed", "plan_changed", "checkout_activated", "manual_contract_activated",
  "downgrade_applied", "volume_change_applied", "upgrade_applied",
  ...MANUAL_EVENT_TYPES,
];

/** Thrown when a customer tries to resume terms an operator set by hand. */
export class ResumeRefused extends Error {
  constructor(readonly code: string) { super(code); this.name = "ResumeRefused"; }
}

export async function resumeSubscription(input: { tenantId: string; actor?: string }): Promise<void> {
  const entityId = await getEntityIdForTenant(input.tenantId);
  if (!entityId) throw new Error("no billable entity");
  const sub = await prisma.subscription.findUnique({ where: { billableEntityId: entityId } });
  if (!sub) throw new Error("no subscription");
  // A console manual edit turns renewal off on purpose and stores the plan's
  // list price as its snapshot. Resuming it would start charging that price on
  // the customer's click - a decision the operator made "no charge" for. The
  // operator changes it; the customer cannot undo it from here.
  const latest = await prisma.subscriptionEvent.findFirst({
    where: { subscriptionId: sub.id, type: { in: TERMS_EVENT_TYPES } },
    orderBy: { at: "desc" },
    select: { type: true },
  });
  if (latest && MANUAL_EVENT_TYPES.includes(latest.type)) throw new ResumeRefused("manual_subscription");
  await prisma.subscription.update({ where: { id: sub.id }, data: { cancelAtPeriodEnd: false } });
  await prisma.pendingSubscriptionChange.deleteMany({ where: { subscriptionId: sub.id, changeType: "CANCEL", appliedAt: null } });
  await recordEvent(sub.id, "resumed", sub.status, sub.status, input.actor);
  await emitBillingEvent({ type: "subscription.resumed", tenantId: input.tenantId, data: {} });
}

// ── Scheduler entrypoints ────────────────────────────────────────────────────

/** Apply downgrades / volume changes / cancels whose effectiveAt has passed. */
export async function applyDuePendingChanges(now = new Date()): Promise<number> {
  const due = await prisma.pendingSubscriptionChange.findMany({
    where: { appliedAt: null, effectiveAt: { lte: now } },
    include: { subscription: true },
  });
  let applied = 0;
  for (const change of due) {
    const sub = change.subscription;
    const tenantId = (await tenantsForEntity(sub.billableEntityId))[0];

    if (change.changeType === "CANCEL") {
      await prisma.subscription.update({ where: { id: sub.id }, data: { status: "CANCELED" } });
      await recordEvent(sub.id, "canceled", sub.status, "CANCELED", "scheduler");
    } else if (
      (change.changeType === "DOWNGRADE" || change.changeType === "VOLUME_CHANGE" || change.changeType === "UPGRADE") &&
      change.targetPlanKey
    ) {
      const target = await getPlan(change.targetPlanKey, change.targetPlanVersion ?? 1);
      if (target) {
        const period = currentPeriod(sub.currentPeriodEnd ?? now);
        // Re-quote at application time and write a FRESH snapshot: the terms
        // that take effect now are the ones the subscription is contracted to
        // from here on, and they must be recorded, not recomputed later.
        const q = await quote({
          planKey: target.key,
          planVersion: target.version,
          chatVolumeOptionKey: change.targetChatVolumeKey,
          voiceVolumeOptionKey: change.targetVoiceVolumeKey,
          tenantId,
        });
        await prisma.subscription.update({
          where: { id: sub.id },
          data: {
            planKey: target.key,
            planVersion: target.version,
            currentPeriodStart: period.start,
            currentPeriodEnd: period.end,
            billingInterval: target.billingInterval,
            ...snapshotFor(q),
          },
        });
        await materializeForEntity(sub.billableEntityId, "scheduler");
        await grantIncludedForEntity(sub.billableEntityId, q.includedCredits, period.key, period.end, `${change.changeType.toLowerCase()}:${target.key}`);
        await recordEvent(sub.id, `${change.changeType.toLowerCase()}_applied`, sub.status, sub.status, "scheduler", {
          to: target.key, chatKey: change.targetChatVolumeKey, voiceKey: change.targetVoiceVolumeKey,
        });
      }
    }
    await prisma.pendingSubscriptionChange.update({ where: { id: change.id }, data: { appliedAt: now } });
    applied++;
  }
  return applied;
}

/** Charge trials whose window ended; renew active subs whose period ended. */
/**
 * Renew one subscription without letting it take the others down.
 *
 * The sweep used to be a bare `for ... await activateOrRenew(...)`. One throw
 * anywhere in that chain abandoned every subscription after it in the list, and
 * because nothing above caught it either, it killed the process - which is
 * exactly what a disabled capability switch did in production: the service
 * crash-looped and the charge it was mid-way through was left PENDING for ever.
 *
 * A renewal that cannot proceed is ordinary: a missing card, a closed
 * capability, a rate nobody approved. Those are recorded on the charge and
 * retried by dunning. What must never happen is one of them deciding that
 * nobody else gets billed this month.
 *
 * Deliberately swallows and logs rather than collecting: the per-subscription
 * outcome already lives on its own Charge row, which is the thing anyone
 * investigating will actually read.
 */
async function renewInIsolation(subscriptionId: string, reason: "trial_end" | "renewal"): Promise<void> {
  try {
    await activateOrRenew(subscriptionId, { reason });
  } catch (err: any) {
    console.error(
      `[billing][cycle] ${reason} failed for subscription ${subscriptionId}; continuing with the rest:`,
      err?.message ?? err,
    );
  }
}

/**
 * Reset AI credits monthly inside billing periods longer than a month.
 *
 * Renewal grants a period's allowance once, at the period start. A period
 * longer than a month (an annual contract, a hand-set term) therefore stayed
 * on its first month's allowance until renewal - the dev wallet sat at 0 from
 * August on a one-year period. Each tick, every active subscription gets its
 * CURRENT credit month: the previous month's included remainder expires (not
 * carried over) and the monthly allowance is granted, once per tenant per
 * month (rolloverIncludedOnce). Purchased and promo credits are untouched.
 * The billing period and its charge are not changed. For a one-month period
 * the credit month is the period itself, already granted at renewal: no-op.
 */
export async function rollMonthlyCredits(now = new Date()): Promise<number> {
  const subs = await prisma.subscription.findMany({
    // A console trial gets its monthly credits too (until its date; then renewal owns it).
    where: {
      currentPeriodStart: { not: null, lte: now },
      OR: [{ status: "ACTIVE" }, { status: "TRIALING", chargeDateSetAt: { not: null }, trialEndedAt: null }],
    },
    select: { id: true, status: true, billableEntityId: true, planKey: true, planVersion: true, currentPeriodStart: true, currentPeriodEnd: true, snapshotIncludedCredits: true, creditsOverride: true },
  });
  let granted = 0;
  for (const sub of subs) {
    try {
      const month = creditMonthOf(sub.currentPeriodStart!, sub.currentPeriodEnd, now);
      if (sub.currentPeriodEnd && month.start >= sub.currentPeriodEnd) continue; // the period is over; renewal owns it
      // A console trial's first credit month belongs to provisioning: it kept the credits the tenant held, or granted
      // the allowance when there were none (console-billing.service). The roll starts with the next month.
      if (sub.status === "TRIALING" && month.start.getTime() === sub.currentPeriodStart!.getTime()) continue;
      // A POC has no monthly allowance: its credits are one grant that lasts to the POC end (expireDuePocs and the lot's
      // own expiry end them). Rolling it wiped that grant and granted 0 (2026-12-06, two orgs' AI silent for days).
      if (sub.planKey === "poc") continue;
      const plan = await getPlan(sub.planKey, sub.planVersion);
      const allowance = contractedCredits(sub, plan);
      // A 0 allowance would only expire what the tenant holds.
      if (!(allowance > 0)) continue;
      for (const tenantId of await tenantsForEntity(sub.billableEntityId)) {
        if (await rolloverIncludedOnce(tenantId, month.key, allowance, month.end, `plan:${sub.planKey}:monthly`)) granted++;
      }
    } catch (err: any) {
      console.error(`[billing][cycle] monthly credits failed for subscription ${sub.id}; continuing:`, err?.message ?? err);
    }
  }
  return granted;
}

export async function runBillingCycle(now = new Date()): Promise<{
  trials: number;
  renewals: number;
  pending: number;
  pocsExpired: number;
  lotsExpired: number;
}> {
  const pending = await applyDuePendingChanges(now);

  // Console trials (a first charge date set in the console) end on their own path: never charged without a card,
  // never PAST_DUE or dunning. Every other trial is untouched.
  await endDueConsoleTrials(now, (id) => renewInIsolation(id, "trial_end")).catch((err) =>
    console.warn("[billing][cycle] console trial end failed:", err?.message ?? err),
  );
  await sendTrialReminders(now).catch((err) => console.warn("[billing][cycle] trial reminders failed:", err?.message ?? err));
  const trials = await prisma.subscription.findMany({ where: { status: "TRIALING", trialEndsAt: { lte: now }, chargeDateSetAt: null } });
  for (const s of trials) await renewInIsolation(s.id, "trial_end");

  const renewals = await prisma.subscription.findMany({ where: { status: "ACTIVE", cancelAtPeriodEnd: false, currentPeriodEnd: { lte: now } } });
  for (const s of renewals) await renewInIsolation(s.id, "renewal");

  // AI credits reset every month, whatever the billing period's length.
  await rollMonthlyCredits(now).catch((err) =>
    console.warn("[billing][cycle] monthly credit reset failed:", err?.message ?? err),
  );

  // POCs never renew (cancelAtPeriodEnd=true keeps them out of the sweep
  // above); expiring them is their entire lifecycle.
  const pocsExpired = await expireDuePocs(now);

  // Credit lots carrying their own expiry - a package with a DAYS_AFTER_PURCHASE
  // or PERIOD_END policy, and trial/POC grants. `rolloverIncluded` only handles
  // the previous period's included allowance, so without this sweep an expiring
  // purchased lot would keep counting toward the balance forever.
  const { expiredLots } = await expireDueLots(now);

  // Live evaluations that are missing capabilities added to the catalog after
  // they were provisioned. Cheap (one indexed read per evaluation, and a write
  // only when something is genuinely absent) and it is what makes
  // PILOT_CAPABILITY_KEYS a promise that holds over time rather than at one
  // instant - see reconcileEvaluationCapabilities.
  await reconcileLiveEvaluations(now).catch((err) =>
    console.warn("[billing][cycle] evaluation capability reconcile failed:", err?.message ?? err),
  );

  // Coupon windows that have closed. Changes no money on its own - the
  // resolver already refuses an elapsed window - but it is what turns a
  // silently-stopped discount into an EXPIRED row with a date on it.
  await expireDueAssignments(now).catch((err) =>
    console.warn("[billing][cycle] coupon expiry sweep failed:", err?.message ?? err),
  );

  // Refresh the representative FX rate on the schedule, so a pricing page never
  // triggers an outbound request while rendering.
  await refreshUsdIlsRate(now).catch((err) =>
    console.warn("[billing][cycle] FX refresh failed:", err?.message ?? err),
  );

  return { trials: trials.length, renewals: renewals.length, pending, pocsExpired, lotsExpired: expiredLots };
}
