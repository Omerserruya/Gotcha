/**
 * Console billing: a plan with a first charge date that the system admin sets (2026-12-05, Omer).
 *
 * One key decides everything here: `Subscription.chargeDateSetAt`. It is written ONLY by the console's create and
 * edit-billing actions (provisionConsoleBilling below), never backfilled and never set by a scheduler. A subscription
 * without it runs today's code paths unchanged; every sweep in this file selects on it.
 *
 * What a console subscription does:
 *   - TRIALING until the first charge date; no card is needed before it.
 *   - At the date: charged when a card is on file. With none, it is NOT charged and NOT put into dunning: it stays
 *     TRIALING with `trialEndedAt` set, the AI gate stops the AI (trial_expired), and the account, inbox and data stay
 *     open. Never a lock. Adding a card charges the first period and the AI is back.
 *   - MONTHLY, or ANNUAL = the monthly price x 12 less the plan version's annualDiscountPercent, for a 12-month period.
 *   - A discount is a one-off coupon whose window starts at the first charge, so a trial never uses it up.
 *   - Cancel during the trial is immediate with no charge; after paying it is at period end (subscription.service).
 *   - Reminders before the date (4 days, 1 day, the day) and after it (AI stopped).
 */
import { prisma, rolloverIncludedOnce } from "@chatcenter/shared";
import type { Subscription } from "@prisma/client";
import { ensureBillableEntity, tenantsForEntity } from "./billable-entity.service";
import { quote, snapshotFor } from "./pricing.service";
import { addMonths, periodKeyFor, creditMonthOf } from "../lib/period";
import { emitBillingEvent } from "../lib/events";
import { createCoupon, assignCoupon } from "./coupon.service";
import { ICOUNT_CAPABILITIES } from "../providers/capabilities";
import { convertForCharge } from "./payment-quote.service";

// ─── Terms (pure) ───────────────────────────────────────────────────────────

export type ConsoleInterval = "MONTHLY" | "ANNUAL";
export type ConsoleDiscount = { type: "PERCENT" | "FIXED"; value: number; durationMonths: number | null };
export const DISCOUNT_DURATIONS = [1, 2, 3, 6, 12] as const;
export const MAX_TRIAL_DAYS = 365; // Omer via Supervisor 2026-12-05: room for a long first charge date
export const MAX_CREDITS_OVERRIDE = 1_000_000;
export const ISRAEL_TZ = "Asia/Jerusalem";

/** A refusal the routes return as `{ code }` with the given HTTP status. */
export class ConsoleBillingRefusal extends Error {
  constructor(public code: string, public status = 400, public detail?: Record<string, unknown>) {
    super(code);
  }
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/** What one charge costs for the interval: the month, or 12 months less the annual discount. */
export function chargeAmountFor(monthlyPrice: number, interval: ConsoleInterval, annualDiscountPercent: number): number {
  if (interval !== "ANNUAL") return round2(monthlyPrice);
  const pct = Math.min(100, Math.max(0, Number(annualDiscountPercent) || 0));
  return round2((monthlyPrice * 12 * (100 - pct)) / 100);
}

/** The charge after the discount, never below zero. */
export function discountedAmountFor(full: number, d: ConsoleDiscount | null): number {
  if (!d) return round2(full);
  if (d.type === "PERCENT") return round2((full * (100 - d.value)) / 100);
  return round2(Math.max(0, full - d.value));
}

/** Minutes east of UTC in Israel at `at` (DST aware, no library). */
function israelOffsetMinutes(at: Date): number {
  const part = new Intl.DateTimeFormat("en-US", { timeZone: ISRAEL_TZ, timeZoneName: "shortOffset" })
    .formatToParts(at)
    .find((p) => p.type === "timeZoneName")?.value ?? "GMT+2";
  const m = /GMT([+-])(\d{1,2})(?::(\d{2}))?/.exec(part);
  if (!m) return 120;
  return (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3] ?? 0));
}

/** The Israeli calendar date of `at`, as YYYY-MM-DD. */
export function israelDate(at: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: ISRAEL_TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
}

/** 23:59:59.999 in Israel on the given date: the first charge date runs to its end. */
export function israelEndOfDay(date: string): Date {
  const [y, mo, d] = date.split("-").map(Number);
  const guess = new Date(Date.UTC(y, mo - 1, d, 23, 59, 59, 999));
  return new Date(guess.getTime() - israelOffsetMinutes(guess) * 60_000);
}

function addDaysToDate(date: string, days: number): string {
  const [y, mo, d] = date.split("-").map(Number);
  const t = new Date(Date.UTC(y, mo - 1, d + days));
  return t.toISOString().slice(0, 10);
}

function daysBetweenDates(a: string, b: string): number {
  const [y1, m1, d1] = a.split("-").map(Number);
  const [y2, m2, d2] = b.split("-").map(Number);
  return Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86_400_000);
}

/**
 * The trial from `trialDays` or `firstChargeAt` (a date, YYYY-MM-DD). Days and date always agree in the answer.
 * 0 days: the first charge is now (Omer, 2026-12-05: the AI stays off until a card is added; no minimum).
 */
export function resolveTrial(input: { trialDays?: number | null; firstChargeAt?: string | null }, now: Date): { trialDays: number; firstChargeDate: string; trialEndsAt: Date } {
  const today = israelDate(now);
  const hasDays = input.trialDays !== undefined && input.trialDays !== null;
  const hasDate = !!input.firstChargeAt;
  let days: number;
  if (hasDate) {
    const date = String(input.firstChargeAt).slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) throw new ConsoleBillingRefusal("first_charge_invalid");
    days = daysBetweenDates(today, date);
    if (days < 0) throw new ConsoleBillingRefusal("first_charge_in_past");
    if (hasDays && Number(input.trialDays) !== days) throw new ConsoleBillingRefusal("trial_dates_disagree", 400, { trialDays: days, firstChargeAt: date });
  } else {
    days = hasDays ? Number(input.trialDays) : 14;
  }
  if (!Number.isInteger(days) || days < 0 || days > MAX_TRIAL_DAYS) throw new ConsoleBillingRefusal("trial_days_out_of_range", 400, { max: MAX_TRIAL_DAYS });
  const firstChargeDate = addDaysToDate(today, days);
  return { trialDays: days, firstChargeDate, trialEndsAt: days === 0 ? now : israelEndOfDay(firstChargeDate) };
}

/** Checks the discount against the interval and the charge it comes off. */
export function validateDiscount(d: ConsoleDiscount | null | undefined, interval: ConsoleInterval, fullAmount: number): ConsoleDiscount | null {
  if (!d) return null;
  if (d.type !== "PERCENT" && d.type !== "FIXED") throw new ConsoleBillingRefusal("discount_value_invalid");
  const v = Number(d.value);
  if (d.type === "PERCENT" && (!Number.isInteger(v) || v < 1 || v > 100)) throw new ConsoleBillingRefusal("discount_value_invalid", 400, { min: 1, max: 100 });
  if (d.type === "FIXED" && (!Number.isFinite(v) || v <= 0 || v >= fullAmount)) throw new ConsoleBillingRefusal("discount_value_invalid", 400, { max: fullAmount });
  const months = d.durationMonths ?? null;
  if (months !== null && !(DISCOUNT_DURATIONS as readonly number[]).includes(months)) throw new ConsoleBillingRefusal("discount_duration_invalid", 400, { allowed: [...DISCOUNT_DURATIONS, null] });
  // One charge covers a year: a shorter window would discount the whole year anyway.
  if (interval === "ANNUAL" && months !== null && months !== 12) throw new ConsoleBillingRefusal("discount_duration_invalid_for_annual", 400, { allowed: [12, null] });
  return { type: d.type, value: v, durationMonths: months };
}

export interface ConsoleBillingInput {
  tenantId?: string | null;
  planVersionId: string;
  billingInterval?: ConsoleInterval;
  chatVolumeOptionKey?: string | null;
  voiceVolumeOptionKey?: string | null;
  monthlyCreditsOverride?: number | null;
  trialDays?: number | null;
  firstChargeAt?: string | null;
  discount?: ConsoleDiscount | null;
  displayCurrency?: string;
}

/** The selected plan version, checked for the console (an ACTIVE catalogue or own custom plan; never POC/TRIAL). */
async function consolePlan(planVersionId: string, tenantId?: string | null) {
  const plan = await prisma.plan.findUnique({ where: { id: String(planVersionId ?? "") } });
  if (!plan) throw new ConsoleBillingRefusal("plan_not_found");
  if (plan.kind === "POC" || plan.kind === "TRIAL" || plan.key === "poc") throw new ConsoleBillingRefusal("poc_retired");
  if (plan.status !== "ACTIVE" || !plan.active) throw new ConsoleBillingRefusal("plan_not_active");
  if (plan.salesOnly || plan.basePrice == null) throw new ConsoleBillingRefusal("plan_not_active", 400, { reason: "sales_only" });
  if (plan.kind === "CUSTOM" && plan.tenantId && plan.tenantId !== (tenantId ?? null)) throw new ConsoleBillingRefusal("plan_not_found");
  return plan;
}

/**
 * Can a price in this currency be charged (2026-12-06)? iCount is sent ILS only (ICOUNT_CAPABILITIES.chargeCurrencies);
 * a price in another currency (the catalogue is USD) is charged in ILS at a frozen rate (payment-quote.service). So the
 * question is the payment path's own: an ILS price, or a price convertForCharge converts now (an approved USD to ILS
 * rate). Checking the price's currency against the charge currencies refused every USD plan (payment-attempt.service
 * says the same of its own check).
 */
export async function chargeableCurrency(currency: string, amount: string | number, now = new Date()): Promise<boolean> {
  const c = String(currency ?? "").toUpperCase();
  if ((ICOUNT_CAPABILITIES.chargeCurrencies as readonly string[]).includes(c)) return true;
  const n = Number(amount);
  try {
    await convertForCharge({ commercialAmount: Number.isFinite(n) && n > 0 ? n : 1, commercialCurrency: c, now });
    return true;
  } catch {
    return false;
  }
}

/** The server's price for a console selection: what Frontend shows, and what create and edit store. */
export async function consoleQuote(input: ConsoleBillingInput, now = new Date()) {
  const interval: ConsoleInterval = input.billingInterval ?? "MONTHLY";
  if (interval !== "MONTHLY" && interval !== "ANNUAL") throw new ConsoleBillingRefusal("interval_invalid");
  const plan = await consolePlan(input.planVersionId, input.tenantId);
  const override = input.monthlyCreditsOverride ?? null;
  if (override !== null && (!Number.isInteger(override) || override < 1 || override > MAX_CREDITS_OVERRIDE)) {
    throw new ConsoleBillingRefusal("credits_override_out_of_range", 400, { min: 1, max: MAX_CREDITS_OVERRIDE });
  }
  const q = await quote({
    planKey: plan.key,
    planVersion: plan.version,
    chatVolumeOptionKey: input.chatVolumeOptionKey ?? null,
    voiceVolumeOptionKey: input.voiceVolumeOptionKey ?? null,
    tenantId: input.tenantId ?? null,
    displayCurrency: input.displayCurrency,
  }).catch((e: any) => {
    const m = String(e?.message ?? "");
    if (m.startsWith("unknown_volume_option")) throw new ConsoleBillingRefusal("volume_option_invalid");
    if (m === "plan_not_available" || m.startsWith("unknown_plan")) throw new ConsoleBillingRefusal("plan_not_found");
    throw e;
  });
  const monthly = Number(q.monthlyPrice.minor) / 100;
  const annualDiscountPercent = interval === "ANNUAL" ? plan.annualDiscountPercent : 0;
  const fullAmount = chargeAmountFor(monthly, interval, plan.annualDiscountPercent);
  const trial = resolveTrial({ trialDays: input.trialDays, firstChargeAt: input.firstChargeAt }, now);
  const discount = validateDiscount(input.discount, interval, fullAmount);
  const discountEndsAt = discount?.durationMonths ? addMonths(trial.trialEndsAt, discount.durationMonths) : null;
  return {
    plan: { id: plan.id, key: plan.key, version: plan.version, name: plan.name, nameHe: plan.nameHe },
    interval,
    currency: q.currency,
    monthlyPrice: monthly.toFixed(2),
    fullAmount: fullAmount.toFixed(2),
    annualDiscountPercent,
    discountedAmount: discountedAmountFor(fullAmount, discount).toFixed(2),
    discount: discount ? { ...discount, endsAt: discountEndsAt ? israelDate(discountEndsAt) : null } : null,
    includedCredits: override ?? q.includedCredits,
    planIncludedCredits: q.includedCredits,
    trialDays: trial.trialDays,
    firstChargeAt: trial.firstChargeDate,
    trialEndsAt: trial.trialEndsAt.toISOString(),
    // The quote's own snapshot, used by provisioning (never read from the client).
    _snapshot: snapshotFor(q),
    _trialEndsAt: trial.trialEndsAt,
    _discount: discount,
  };
}

/** The public quote: the internals stripped. */
export function publicQuote(q: Awaited<ReturnType<typeof consoleQuote>>) {
  const { _snapshot, _trialEndsAt, _discount, ...rest } = q;
  return rest;
}

// ─── Provisioning: create and edit billing ──────────────────────────────────

const CONSOLE_COUPON_NOTE = "console:first-charge-discount";

export async function hasCardForEntity(entityId: string): Promise<boolean> {
  const profile = await prisma.billingProfile.findUnique({
    where: { billableEntityId: entityId },
    select: { paymentMethods: { where: { status: "ACTIVE" }, select: { id: true }, take: 1 } },
  });
  return !!profile?.paymentMethods.length;
}

/** Revoke the console's own discount assignments for a tenant (an edit replaces it; a trial cancel ends it). */
async function revokeConsoleDiscounts(tenantId: string, actor?: string): Promise<void> {
  await prisma.tenantCoupon.updateMany({
    where: { tenantId, status: "ACTIVE", note: CONSOLE_COUPON_NOTE },
    data: { status: "REVOKED", revokedAt: new Date(), assignedBy: actor ?? undefined },
  });
}

async function placeDiscount(tenantId: string, d: ConsoleDiscount, startsAt: Date, currency: string, actor?: string): Promise<void> {
  const code = `CON-${tenantId.slice(-8).toUpperCase()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`.replace(/[^A-Z0-9_-]/g, "X");
  const coupon = await createCoupon({
    code,
    nameEn: d.type === "PERCENT" ? `${d.value}% off (console)` : `${d.value} ${currency} off (console)`,
    discountType: d.type,
    percentOff: d.type === "PERCENT" ? d.value : null,
    amountOff: d.type === "FIXED" ? d.value.toFixed(2) : null,
    currency: d.type === "FIXED" ? currency : null,
    defaultDurationMonths: d.durationMonths,
    maxRedemptions: 1,
    internalNote: `Set in the console for tenant ${tenantId}`,
    actor,
  });
  await assignCoupon({ tenantId, couponId: coupon.id, startsAt, durationMonths: d.durationMonths, note: CONSOLE_COUPON_NOTE, actor });
}

/**
 * Create or edit a tenant's billing from the console: a plan subscription in TRIALING until the first charge date.
 * Replaces whatever the tenant had (a POC, a plan, nothing). The current credit month keeps what it has; when the
 * tenant holds no live included credits, the plan's allowance is granted now.
 */
/**
 * The plan version when the console sends none (an edit that changes only the date or the discount): a tenant on a
 * plan keeps its plan key at that key's ACTIVE version; a POC or a tenant with nothing gets AI Workforce (Omer).
 */
export const DEFAULT_CONSOLE_PLAN_KEY = "ai_workforce";
export async function defaultPlanVersionId(tenantId: string | null | undefined): Promise<string> {
  let key = DEFAULT_CONSOLE_PLAN_KEY;
  if (tenantId) {
    const link = await prisma.billableEntityTenant.findUnique({ where: { tenantId }, select: { billableEntityId: true } });
    const sub = link ? await prisma.subscription.findUnique({ where: { billableEntityId: link.billableEntityId }, select: { planKey: true, trialPocTemplateKey: true } }) : null;
    if (sub && sub.planKey !== "poc" && !sub.trialPocTemplateKey) {
      const cur = await prisma.plan.findFirst({ where: { key: sub.planKey }, select: { kind: true } });
      if (cur && cur.kind !== "POC" && cur.kind !== "TRIAL") key = sub.planKey;
    }
  }
  const plan = await prisma.plan.findFirst({ where: { key, status: "ACTIVE", active: true }, orderBy: { version: "desc" }, select: { id: true } });
  if (!plan) throw new ConsoleBillingRefusal("plan_not_active", 400, { planKey: key });
  return plan.id;
}

/**
 * What an edit may not do to an existing subscription:
 *  - an unpaid debt (PAST_DUE, SUSPENDED) is not wiped by moving to a trial: collect it or cancel first;
 *  - a paid period is not charged twice: a paying plan's first charge date is on or after the day it is paid up to.
 * A CANCELED, TRIALING or POC subscription, or none at all, may take any valid date.
 */
export function editGuard(before: Pick<Subscription, "status" | "currentPeriodEnd" | "chargeDateSetAt"> | null, trialEndsAt: Date, now = new Date()): void {
  if (!before) return;
  if (before.status === "PAST_DUE" || before.status === "SUSPENDED") throw new ConsoleBillingRefusal("subscription_in_dunning", 409, { status: before.status });
  if (before.status === "ACTIVE" && before.currentPeriodEnd && before.currentPeriodEnd > now && israelDate(trialEndsAt) < israelDate(before.currentPeriodEnd)) {
    throw new ConsoleBillingRefusal("first_charge_before_paid_until", 400, { paidUntil: israelDate(before.currentPeriodEnd) });
  }
}

export async function provisionConsoleBilling(input: ConsoleBillingInput & { tenantId: string; actor: string; action: "create" | "edit" }) {
  const now = new Date();
  if (!input.planVersionId) {
    if (input.action === "create") throw new ConsoleBillingRefusal("plan_not_found");
    input = { ...input, planVersionId: await defaultPlanVersionId(input.tenantId) };
  }
  const q = await consoleQuote(input, now);
  // The quote shows chargeable:false for a currency iCount cannot charge yet; setting it up would only fail later.
  if (!(await chargeableCurrency(q.currency, q.fullAmount, now))) throw new ConsoleBillingRefusal("currency_not_chargeable", 400, { currency: q.currency });
  const tenant = await prisma.tenant.findUnique({ where: { id: input.tenantId }, select: { id: true, status: true } });
  if (!tenant) throw new ConsoleBillingRefusal("tenant_not_found", 404);
  const entityId = await ensureBillableEntity(input.tenantId);
  const before = await prisma.subscription.findUnique({ where: { billableEntityId: entityId } });
  editGuard(before, q._trialEndsAt, now);
  const override = input.monthlyCreditsOverride ?? null;
  const fields = {
    planKey: q.plan.key,
    planVersion: q.plan.version,
    status: "TRIALING" as const,
    enforcementEnabled: true,
    trialEndsAt: q._trialEndsAt,
    trialEndedAt: null,
    currentPeriodStart: now,
    currentPeriodEnd: q._trialEndsAt,
    cancelAtPeriodEnd: false,
    billingInterval: q.interval,
    creditsOverride: override,
    chargeDateSetAt: now,
    chargeDateSetBy: input.actor,
    trialPocTemplateKey: null,
    ...q._snapshot,
  };
  const sub = await prisma.subscription.upsert({
    where: { billableEntityId: entityId },
    create: { billableEntityId: entityId, ...fields },
    update: fields,
  });
  // A scheduled cancel or downgrade from before no longer applies.
  await prisma.pendingSubscriptionChange.deleteMany({ where: { subscriptionId: sub.id, appliedAt: null } });

  // The discount: one-off, its window from the first charge.
  await revokeConsoleDiscounts(input.tenantId, input.actor);
  if (q._discount) await placeDiscount(input.tenantId, q._discount, q._trialEndsAt, q.currency, input.actor);

  // Credits: what the current month holds stays; a tenant with nothing live gets the allowance now.
  const credits = override ?? q.planIncludedCredits;
  for (const t of await tenantsForEntity(entityId)) {
    const live = await prisma.aiUnitLot.findFirst({
      where: { tenantId: t, bucket: "INCLUDED", unitsRemaining: { gt: 0 }, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
      select: { id: true },
    });
    if (!live) {
      const month = creditMonthOf(now, q._trialEndsAt > now ? q._trialEndsAt : null, now);
      await rolloverIncludedOnce(t, month.key, credits, month.end, `console:${q.plan.key}`);
    }
  }

  // Created from the console with a date: no payment page in front of the account.
  if (tenant.status === "PENDING_PAYMENT") {
    await prisma.tenant.update({ where: { id: input.tenantId }, data: { status: "PENDING_ADMIN_SETUP" } });
  }

  await prisma.subscriptionEvent.create({
    data: {
      subscriptionId: sub.id,
      type: input.action === "create" ? "console_trial_started" : "console_billing_set",
      fromStatus: before?.status ?? null,
      toStatus: "TRIALING",
      actor: input.actor,
      metadata: {
        planKey: q.plan.key, planVersion: q.plan.version, interval: q.interval, firstChargeAt: q.firstChargeAt,
        trialDays: q.trialDays, creditsOverride: override, discount: q._discount, before: before ? { planKey: before.planKey, planVersion: before.planVersion, status: before.status } : null,
      } as any,
    },
  });
  // Not emitted yet: the only trial_started text says "14-day trial, your card will be charged", which is wrong for a
  // console trial (any length, usually no card). Back on with the console text (org-creation-plan/reminder-copy.md 1).
  return { subscriptionId: sub.id, status: "TRIALING" as const, trialEndsAt: q.trialEndsAt, firstChargeAt: q.firstChargeAt, trialDays: q.trialDays, interval: q.interval, quote: publicQuote(q) };
}

// ─── The charge date and after ──────────────────────────────────────────────

/**
 * Console trials whose date has come, not yet ended. With a card: charged by `charge` (activateOrRenew; a failed
 * charge leaves the trial ended, never PAST_DUE). With none: `trialEndedAt` is set once and the "after" reminder goes.
 */
export async function endDueConsoleTrials(
  now: Date,
  charge: (subscriptionId: string) => Promise<unknown>,
): Promise<{ charged: number; stopped: number }> {
  const due = await prisma.subscription.findMany({
    where: { status: "TRIALING", chargeDateSetAt: { not: null }, trialEndedAt: null, trialEndsAt: { lte: now } },
  });
  let charged = 0;
  let stopped = 0;
  for (const s of due) {
    try {
      if (await hasCardForEntity(s.billableEntityId)) {
        await charge(s.id);
        charged++;
        continue;
      }
      await markTrialEnded(s, now, "no_card");
      stopped++;
    } catch (err: any) {
      console.error(`[billing][console] trial end failed for ${s.id}; continuing:`, err?.message ?? err);
    }
  }
  return { charged, stopped };
}

/** The trial reached its date and was not paid: the AI stops (the gate's trial_expired), the account stays open. */
export async function markTrialEnded(s: Pick<Subscription, "id" | "billableEntityId" | "trialEndsAt">, now: Date, why: "no_card" | "charge_failed"): Promise<void> {
  const r = await prisma.subscription.updateMany({ where: { id: s.id, trialEndedAt: null }, data: { trialEndedAt: now } });
  if (!r.count) return;
  await prisma.subscriptionEvent.create({ data: { subscriptionId: s.id, type: "trial_ended", fromStatus: "TRIALING", toStatus: "TRIALING", actor: "scheduler", metadata: { why, stage: "after" } as any } });
  for (const tenantId of await tenantsForEntity(s.billableEntityId)) {
    await emitBillingEvent({ type: "subscription.trial_ended", tenantId, data: { stage: "after", why, trialEndsAt: s.trialEndsAt } });
  }
}

/**
 * A card was added. A console trial already past its date is charged now; on success the discount window starts
 * at this charge (it never ran: nothing was charged).
 */
export async function chargeEndedConsoleTrial(entityId: string, charge: (subscriptionId: string) => Promise<{ success: boolean }>): Promise<{ success: boolean } | null> {
  const sub = await prisma.subscription.findUnique({ where: { billableEntityId: entityId } });
  if (!sub || !sub.chargeDateSetAt || sub.status !== "TRIALING" || !sub.trialEndsAt || sub.trialEndsAt > new Date()) return null;
  const now = new Date();
  for (const tenantId of await tenantsForEntity(entityId)) {
    const rows = await prisma.tenantCoupon.findMany({ where: { tenantId, status: "ACTIVE", note: CONSOLE_COUPON_NOTE }, include: { coupon: true } });
    for (const r of rows) {
      const months = r.coupon.defaultDurationMonths;
      await prisma.tenantCoupon.update({ where: { id: r.id }, data: { startsAt: now, endsAt: months ? addMonths(now, months) : null } });
    }
  }
  return charge(sub.id);
}

// ─── Cancel during the trial ────────────────────────────────────────────────

/** Immediate, no charge. The AI stops (CANCELED); the account, inbox and data stay open. */
export async function cancelConsoleTrial(sub: Subscription, tenantId: string, actor?: string) {
  const now = new Date();
  await prisma.subscription.update({ where: { id: sub.id }, data: { status: "CANCELED", trialEndsAt: now, cancelAtPeriodEnd: false, currentPeriodEnd: now } });
  await prisma.pendingSubscriptionChange.deleteMany({ where: { subscriptionId: sub.id, appliedAt: null } });
  await revokeConsoleDiscounts(tenantId, actor);
  await prisma.subscriptionEvent.create({ data: { subscriptionId: sub.id, type: "canceled_in_trial", fromStatus: sub.status, toStatus: "CANCELED", actor: actor ?? "system", metadata: {} as any } });
  await emitBillingEvent({ type: "subscription.canceled", tenantId, data: { when: "now", effectiveAt: now, charged: false } });
  return { status: "CANCELED" as const, effectiveAt: now.toISOString(), charged: false };
}

// ─── Reminders ──────────────────────────────────────────────────────────────

export type ReminderStage = "4d" | "1d" | "0d";
const STAGE_BEFORE_END_MS: Record<ReminderStage, number> = {
  // trialEndsAt is 23:59:59 in Israel: minus 15 hours is 09:00 on the day.
  "4d": (4 * 24 + 15) * 3_600_000,
  "1d": (24 + 15) * 3_600_000,
  "0d": 15 * 3_600_000,
};

/**
 * The reminder due now for a console trial, or null. Only the latest stage that is due goes (a missed earlier one is
 * not sent late). With a card on file only the day-before charge notice goes. Pure.
 */
export function reminderDue(t: { trialEndsAt: Date; trialDays: number | null }, hasCard: boolean, sent: Set<string>, now: Date): ReminderStage | null {
  if (now >= t.trialEndsAt) return null;
  const stages: ReminderStage[] = hasCard ? ["1d"] : ["0d", "1d", "4d"];
  for (const s of stages) {
    const at = t.trialEndsAt.getTime() - STAGE_BEFORE_END_MS[s];
    if (now.getTime() >= at) return sent.has(s) ? null : s;
  }
  return null;
}

/**
 * The stages already sent for THIS first charge date (2026-12-14, Smoovee: extended to 12-22 after its "0d" mail went
 * out, and the stage set, keyed by stage alone, held every reminder back before the new date). A reminder records the
 * date it was sent for; one from before that (no date) counts only if it went out inside that stage's window for the
 * current date, so a moved date re-arms 4d/1d/0d and an unchanged one never sends twice. Pure.
 */
export function sentStagesFor(events: Array<{ metadata: unknown; at: Date }>, trialEndsAt: Date): Set<string> {
  const end = trialEndsAt.getTime();
  const out = new Set<string>();
  for (const e of events) {
    const m = (e.metadata ?? {}) as Record<string, unknown>;
    const stage = String(m.stage ?? "") as ReminderStage;
    if (!(stage in STAGE_BEFORE_END_MS)) continue;
    const forDate = typeof m.trialEndsAt === "string" ? Date.parse(m.trialEndsAt) : NaN;
    if (Number.isFinite(forDate) ? forDate === end : e.at.getTime() >= end - STAGE_BEFORE_END_MS[stage] && e.at.getTime() < end) out.add(stage);
  }
  return out;
}

export async function sendTrialReminders(now = new Date()): Promise<number> {
  const subs = await prisma.subscription.findMany({
    where: { status: "TRIALING", chargeDateSetAt: { not: null }, trialEndedAt: null, trialEndsAt: { gt: now } },
    select: { id: true, billableEntityId: true, trialEndsAt: true },
  });
  let sent = 0;
  for (const s of subs) {
    try {
      const events = await prisma.subscriptionEvent.findMany({ where: { subscriptionId: s.id, type: "trial_reminder" }, select: { metadata: true, at: true } });
      const done = sentStagesFor(events as any[], s.trialEndsAt!);
      const hasCard = await hasCardForEntity(s.billableEntityId);
      const stage = reminderDue({ trialEndsAt: s.trialEndsAt!, trialDays: null }, hasCard, done, now);
      if (!stage) continue;
      await prisma.subscriptionEvent.create({ data: { subscriptionId: s.id, type: "trial_reminder", actor: "scheduler", metadata: { stage, hasCard, trialEndsAt: s.trialEndsAt!.toISOString() } as any } });
      const daysLeft = Math.max(0, daysBetweenDates(israelDate(now), israelDate(s.trialEndsAt!)));
      for (const tenantId of await tenantsForEntity(s.billableEntityId)) {
        await emitBillingEvent({ type: "subscription.trial_ending", tenantId, data: { stage, trialEndsAt: s.trialEndsAt, firstChargeAt: israelDate(s.trialEndsAt!), hasCard, daysLeft } });
      }
      sent++;
    } catch (err: any) {
      console.error(`[billing][console] reminder failed for ${s.id}; continuing:`, err?.message ?? err);
    }
  }
  return sent;
}

// ─── The merchant's view ────────────────────────────────────────────────────

export type AiState = "on" | "trial_ending" | "stopped_trial_ended" | "stopped_billing";

/** Derived, never stored. `aiAllowed` is the gate's answer (checkPaidAccess) for the billing denials. Pure. */
export function consoleBillingState(
  sub: Pick<Subscription, "status" | "trialEndsAt" | "chargeDateSetAt"> | null,
  hasCard: boolean,
  aiAllowed: boolean,
  now: Date,
): { aiState: AiState; trialDaysLeft: number | null; hasCard: boolean } {
  const trialing = sub?.status === "TRIALING" && !!sub.trialEndsAt;
  const trialDaysLeft = trialing && sub!.trialEndsAt! > now ? Math.max(0, daysBetweenDates(israelDate(now), israelDate(sub!.trialEndsAt!))) : trialing ? 0 : null;
  let aiState: AiState = "on";
  if (trialing && sub!.trialEndsAt! <= now) aiState = sub!.chargeDateSetAt ? "stopped_trial_ended" : aiAllowed ? "on" : "stopped_billing";
  else if (!aiAllowed) aiState = "stopped_billing";
  else if (trialing && sub!.chargeDateSetAt && sub!.trialEndsAt!.getTime() - now.getTime() <= STAGE_BEFORE_END_MS["4d"]) aiState = "trial_ending";
  return { aiState, trialDaysLeft, hasCard };
}

// ─── The console's list: mode, credits, card, first charge date ─────────────

export type BillingMode = "POC" | "PLAN" | "NONE";

/** One row per tenant for the console list (2026-12-05: Omer sets each org's first charge date from it). */
export async function billingSummaries(tenantIds: string[], now = new Date()) {
  const ids = [...new Set(tenantIds.filter(Boolean))].slice(0, 500);
  if (!ids.length) return [];
  const links = await prisma.billableEntityTenant.findMany({ where: { tenantId: { in: ids } }, select: { tenantId: true, billableEntityId: true } });
  const entityIds = [...new Set(links.map((l) => l.billableEntityId))];
  const [subs, profiles, lots] = await Promise.all([
    prisma.subscription.findMany({ where: { billableEntityId: { in: entityIds } } }),
    prisma.billingProfile.findMany({ where: { billableEntityId: { in: entityIds } }, select: { billableEntityId: true, paymentMethods: { where: { status: "ACTIVE" }, select: { id: true }, take: 1 } } }),
    prisma.aiUnitLot.groupBy({ by: ["tenantId"], where: { tenantId: { in: ids }, unitsRemaining: { gt: 0 }, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] }, _sum: { unitsRemaining: true } }),
  ]);
  const plans = subs.length ? await prisma.plan.findMany({ where: { OR: subs.map((s) => ({ key: s.planKey, version: s.planVersion })) }, select: { key: true, version: true, kind: true, includedAiUnits: true, name: true } }) : [];
  const planOf = new Map(plans.map((p) => [`${p.key}@${p.version}`, p]));
  const subOf = new Map(subs.map((s) => [s.billableEntityId, s]));
  const cardOf = new Map(profiles.map((p) => [p.billableEntityId, p.paymentMethods.length > 0]));
  const leftOf = new Map(lots.map((l) => [l.tenantId, Math.round(Number(l._sum.unitsRemaining ?? 0))]));
  const entityOf = new Map(links.map((l) => [l.tenantId, l.billableEntityId]));
  return ids.map((tenantId) => {
    const e = entityOf.get(tenantId);
    const s = e ? subOf.get(e) : undefined;
    const p = s ? planOf.get(`${s.planKey}@${s.planVersion}`) : undefined;
    const mode: BillingMode = !s ? "NONE" : p?.kind === "POC" || p?.kind === "TRIAL" || s.planKey === "poc" || s.trialPocTemplateKey ? "POC" : "PLAN";
    return {
      tenantId,
      mode,
      planKey: s?.planKey ?? null,
      planVersion: s?.planVersion ?? null,
      planName: p?.name ?? null,
      status: s?.status ?? null,
      interval: s?.billingInterval ?? null,
      monthlyCredits: s ? s.creditsOverride ?? s.snapshotIncludedCredits ?? p?.includedAiUnits ?? null : null,
      creditsLeft: leftOf.get(tenantId) ?? 0,
      hasCard: e ? cardOf.get(e) ?? false : false,
      chargeDateSet: !!s?.chargeDateSetAt,
      firstChargeAt: s?.chargeDateSetAt && s.trialEndsAt ? israelDate(s.trialEndsAt) : null,
      trialEndsAt: s?.trialEndsAt ?? null,
      currentPeriodEnd: s?.currentPeriodEnd ?? null,
      aiStopped: !!(s?.chargeDateSetAt && s.status === "TRIALING" && s.trialEndsAt && s.trialEndsAt <= now),
    };
  });
}

/**
 * For the edit screen's quote: refuse what an edit would refuse, and return the tenant's billing as it is now,
 * so the screen can show "today: ... / from <first charge date>: ..." from server figures only.
 */
export async function editQuoteContext(tenantId: string, q: Awaited<ReturnType<typeof consoleQuote>>, now = new Date()) {
  const link = await prisma.billableEntityTenant.findUnique({ where: { tenantId }, select: { billableEntityId: true } });
  const before = link ? await prisma.subscription.findUnique({ where: { billableEntityId: link.billableEntityId } }) : null;
  editGuard(before, q._trialEndsAt, now);
  const [current] = await billingSummaries([tenantId], now);
  return current ?? null;
}
