/**
 * Internal service-to-service endpoints (X-Internal-Key). Called by auth
 * (signup → start trial), by the AI runtime gate (trigger auto-purchase when
 * Units run low), and by ops (grandfather backfill, run billing cycle).
 */
import { Router } from "express";
import { prisma, grantUnits, getBalance } from "@chatcenter/shared";
import { requireInternalKey } from "../lib/internal-auth";
import { ensureBillableEntity, getEntityIdForTenant } from "../services/billable-entity.service";
import { createTrialSubscription } from "../services/subscription.service";
import { triggerAutoPurchase } from "../services/purchase.service";
import { accruePaygUsage } from "../services/payg.service";
import { backfillAllTenants, grandfatherTenant } from "../services/grandfather.service";
import { runBillingCycle } from "../services/subscription.service";
import { runDunning } from "../services/dunning.service";
import { refundCharge, applyChargeback, applyRefundConfirmation } from "../services/refund.service";
import { provisionPoc, PocProvisioningRefused, POC_FEATURE_DOMAINS } from "../services/poc.service";
import { auditTenantPlans } from "../services/tenant-plan-audit.service";
import {
  manualChangePlan,
  manualSetEndDate,
  manualSwitchToPoc,
  manualAddCredits,
  ManualEditRefused,
  OPEN_CHECKOUT_STATES,
} from "../services/manual-edit.service";
import {
  provisionPaidTenant,
  resolveAndValidatePlan,
  ProvisioningRefused,
} from "../services/paid-provisioning.service";
import { issueContinuationLink, revokeLinksForCheckout } from "../services/continuation-link.service";
import { activateManualContract, manualContractsForTenant, ManualContractRefused } from "../services/manual-contract.service";
import { emitBillingEvent } from "../lib/events";
import { onShopifyConnected } from "../services/shopify-post-install.service";
import { handleCommerceUninstall, grantCustomAppEntitlements, revokeCustomAppEntitlements } from "../services/provider-subscription.service";
import {
  getShopifyAccessSnapshot,
  serializeSnapshot,
} from "../services/shopify-billing-state.service";
import { provisionConsoleBilling, billingSummaries, ConsoleBillingRefusal, consoleQuote, publicQuote, defaultPlanVersionId, editQuoteContext } from "../services/console-billing.service";

const router = Router();
router.use("/internal/billing", requireInternalKey);

/**
 * Does this tenant have a checkout its customer could still complete?
 * Asked by auth before a tenant delete and after a manual status change:
 * checkouts are billing's table, so other services ask here instead of
 * reading it (architecture-rules.test).
 */
router.get("/internal/billing/open-checkout/:tenantId", async (req, res) => {
  try {
    const open = await prisma.pendingCheckout.findFirst({
      where: { tenantId: String(req.params.tenantId), status: { in: OPEN_CHECKOUT_STATES as any } },
      select: { id: true },
    });
    res.json({ open: !!open });
  } catch (err: any) {
    console.error("[billing] open-checkout check failed:", err?.message);
    res.status(500).json({ error: "open_checkout_check_failed" });
  }
});

router.post("/internal/billing/ensure-entity", async (req, res) => {
  const { tenantId } = req.body ?? {};
  if (!tenantId) return res.status(400).json({ error: "tenantId required" });
  const entityId = await ensureBillableEntity(tenantId);
  res.json({ entityId });
});

/** Signup completes here: card already tokenized → start the 14-day trial. */
router.post("/internal/billing/start-trial", async (req, res) => {
  const { tenantId, planKey, billingProfileId } = req.body ?? {};
  if (!tenantId || !planKey) return res.status(400).json({ error: "tenantId and planKey required" });
  try {
    const sub = await createTrialSubscription({ tenantId, planKey, billingProfileId });
    res.json({ ok: true, subscriptionId: sub.id });
  } catch (err: any) {
    res.status(400).json({ error: err?.message ?? "start_trial_failed" });
  }
});

/** Called by the AI runtime gate when balance crosses the auto-purchase threshold. */
router.post("/internal/billing/auto-purchase", async (req, res) => {
  const { tenantId, reason } = req.body ?? {};
  if (!tenantId) return res.status(400).json({ error: "tenantId required" });
  const result = await triggerAutoPurchase({ tenantId, reason });
  res.json(result);
});

/**
 * Called by the AI runtime when Unit consumption crosses 80/90/95/100%.
 * Emits owner alerts and attempts auto-purchase (which self-gates on policy +
 * monthly ceiling). The AI gate already blocked the turn if balance hit zero.
 */
router.post("/internal/billing/usage-threshold", async (req, res) => {
  const { tenantId, thresholds } = req.body ?? {};
  if (!tenantId) return res.status(400).json({ error: "tenantId required" });
  for (const t of (thresholds ?? []) as number[]) {
    if (t >= 100) await emitBillingEvent({ type: "credit.exhausted", tenantId, data: { pct: 100 } });
    else await emitBillingEvent({ type: "credit.threshold", tenantId, data: { pct: t } });
  }
  const autoPurchase = await triggerAutoPurchase({ tenantId, reason: "usage_threshold" });
  res.json({ ok: true, autoPurchase });
});

/**
 * Usage the wallet could not cover, reported by the AI runtime.
 *
 * Separate from usage-threshold on purpose. That one fires only when a
 * percentage boundary is crossed; a shortfall happens on every call once the
 * balance is gone, and folding it into a threshold report would bill only the
 * calls that happened to land on 80/90/95/100.
 */
router.post("/internal/billing/payg-accrue", async (req, res) => {
  const { tenantId, units } = req.body ?? {};
  if (!tenantId) return res.status(400).json({ error: "tenantId required" });
  const n = Number(units);
  if (!Number.isFinite(n) || n <= 0) return res.status(400).json({ error: "units must be a positive number" });
  const result = await accruePaygUsage({ tenantId, units: n });
  res.json({ ok: true, ...result });
});

router.post("/internal/billing/grandfather", async (req, res) => {
  const { tenantId } = req.body ?? {};
  if (tenantId) {
    await grandfatherTenant(tenantId);
    return res.json({ ok: true, tenantId });
  }
  const result = await backfillAllTenants();
  res.json({ ok: true, ...result });
});

/** Ops-initiated refund of a successful charge (claws back purchased Units). */
router.post("/internal/billing/refund", async (req, res) => {
  const { chargeId, amount, reason, actor } = req.body ?? {};
  if (!chargeId) return res.status(400).json({ error: "chargeId required" });
  // `actor` is who asked for the refund. Passed through so the audit entry
  // names a person rather than recording every refund as "system".
  const result = await refundCharge({ chargeId, amount, reason, actor });
  res.status(result.ok ? 200 : 400).json(result);
});

/**
 * Record a chargeback the bank has already made.
 *
 * Deliberately operator-initiated. The webhook that used to call this was
 * removed because it acted on invented event names from an unverified contract,
 * and could be triggered by anyone able to reach it - a stranger could suspend
 * a paying organization by posting JSON. Taking that away left no way to record
 * a real chargeback at all, which is its own problem: dispute windows are short.
 *
 * So it lives here instead, behind the internal key, where a person invokes it
 * after seeing the dispute in iCount. Same effect, no strangers.
 */
router.post("/internal/billing/chargeback", async (req, res) => {
  const { providerChargeRef, reason } = req.body ?? {};
  if (!providerChargeRef) return res.status(400).json({ error: "providerChargeRef required" });
  const result = await applyChargeback({ providerChargeRef: String(providerChargeRef), reason });
  // ok:false means no matching charge - worth a 404 rather than a silent 200,
  // since the operator has just told us something they believe happened.
  res.status(result.ok ? 200 : 404).json(result);
});

/**
 * Record a refund the provider made outside GOTCHA.
 *
 * For a refund issued directly in iCount. Reverses our state without calling
 * the provider again, which would attempt a second refund.
 */
router.post("/internal/billing/refund-confirmation", async (req, res) => {
  const { providerChargeRef, reason } = req.body ?? {};
  if (!providerChargeRef) return res.status(400).json({ error: "providerChargeRef required" });
  const result = await applyRefundConfirmation({ providerChargeRef: String(providerChargeRef), reason });
  res.status(result.ok ? 200 : 404).json(result);
});

/** Ops/scheduler hook - process trials, renewals, pending changes, dunning. */
router.post("/internal/billing/run-cycle", async (_req, res) => {
  const cycle = await runBillingCycle();
  const dunning = await runDunning();
  res.json({ ok: true, cycle, dunning });
});

/**
 * Provision a card-less POC in full: an ENFORCED subscription, the operator's
 * credit budget, the expiry, and an explicit entitlement row for every feature
 * domain - enabled for the chosen ones, denied for the rest.
 *
 * The single POC entry point. Both callers - tenant creation and the per-tenant
 * console action - come through here, so a POC cannot exist with its money set
 * up and its features not, or the reverse.
 *
 * Idempotent: safe to call again for a repair or a correction.
 */
router.post("/internal/billing/setup-poc", async (req, res) => {
  const { tenantId, credits, expiresAt, features, note, actor } = req.body ?? {};
  if (!tenantId || typeof credits !== "number" || credits <= 0) {
    return res.status(400).json({ error: "tenantId and positive credits required" });
  }
  try {
    const result = await provisionPoc({
      tenantId,
      credits,
      expiresAt: expiresAt ? new Date(expiresAt) : null,
      features: Array.isArray(features) ? features : null,
      note: note ?? null,
      actor,
    });
    res.json({ ok: true, ...result });
  } catch (err: any) {
    const code = err instanceof PocProvisioningRefused ? err.code : "setup_poc_failed";
    res.status(400).json({ error: code, message: err?.message });
  }
});

/** The domains a POC's feature areas may be chosen from. */
router.get("/internal/billing/poc-feature-domains", async (_req, res) => {
  res.json({ ok: true, domains: POC_FEATURE_DOMAINS });
});

/**
 * Every tenant, grouped by how it holds access. Read-only by design: it
 * assigns nothing and grants nothing, because a tenant with no plan needs an
 * operator's decision, not an automatic one.
 */
router.get("/internal/billing/tenant-plan-audit", async (_req, res) => {
  const report = await auditTenantPlans();
  res.json({ ok: true, ...report });
});

/** SYSTEM_ADMIN console: top up credits (PURCHASED bucket - never expires). */
router.post("/internal/billing/grant-credits", async (req, res) => {
  const { tenantId, units, actor } = req.body ?? {};
  if (!tenantId || typeof units !== "number" || units <= 0) {
    return res.status(400).json({ error: "tenantId and positive units required" });
  }
  await grantUnits({ tenantId, bucket: "PURCHASED", grantType: "PROMO", units, source: `admin:${actor ?? "system"}` });
  res.json({ ok: true, balance: await getBalance(tenantId) });
});

/**
 * SYSTEM_ADMIN console: a manual plan, end-date, POC or credit edit that never
 * charges - see manual-edit.service for every way it keeps renewal from doing
 * so. The auth system console validates the body and audits the result; this
 * owns the billing rules. A refusal is a 409 with a code the console shows.
 */
router.post("/internal/billing/manual-edit", async (req, res) => {
  const b = req.body ?? {};
  const { tenantId, action, actor, reason } = b;
  if (!tenantId || typeof reason !== "string" || !reason.trim()) {
    return res.status(400).json({ error: "tenantId and reason required" });
  }
  const date = (v: unknown) => (typeof v === "string" ? new Date(v) : null);
  try {
    let result;
    if (action === "change_plan") {
      result = await manualChangePlan({
        tenantId, actor, reason,
        planVersionId: b.planVersionId,
        chatVolumeOptionKey: b.chatVolumeOptionKey ?? null,
        voiceVolumeOptionKey: b.voiceVolumeOptionKey ?? null,
        endsAt: date(b.endsAt),
      });
    } else if (action === "set_end_date") {
      result = await manualSetEndDate({ tenantId, actor, reason, endsAt: date(b.endsAt) as Date });
    } else if (action === "switch_to_poc") {
      result = await manualSwitchToPoc({
        tenantId, actor, reason,
        credits: b.pocCredits,
        expiresAt: date(b.pocExpiresAt) as Date,
        features: Array.isArray(b.pocFeatureAreas) ? b.pocFeatureAreas : [],
      });
    } else if (action === "add_credits") {
      result = await manualAddCredits({ tenantId, actor, reason, units: b.units });
    } else {
      return res.status(400).json({ error: "unknown_action" });
    }
    res.json({ ok: true, ...result });
  } catch (err: any) {
    if (err instanceof ManualEditRefused) {
      return res.status(409).json({ error: err.code, detail: err.detail ?? null });
    }
    console.error("[billing] manual edit failed:", err?.message ?? err);
    res.status(500).json({ error: "manual_edit_failed" });
  }
});

/** SYSTEM_ADMIN console: subscription + wallet snapshot for one tenant. */
router.get("/internal/billing/summary", async (req, res) => {
  const tenantId = String(req.query.tenantId || "");
  if (!tenantId) return res.status(400).json({ error: "tenantId required" });
  const entityId = await getEntityIdForTenant(tenantId);
  const subscription = entityId
    ? await prisma.subscription.findUnique({
        where: { billableEntityId: entityId },
        select: { planKey: true, status: true, enforcementEnabled: true, currentPeriodEnd: true, trialEndsAt: true },
      })
    : null;
  res.json({ ok: true, subscription, balance: await getBalance(tenantId) });
});

export default router;


// ── Paid-tenant provisioning (called by auth's Sysadmin tenant-creation) ─────

/**
 * Validate a plan + volume selection WITHOUT creating anything.
 *
 * Called before the tenant is created, so a bad selection fails while there is
 * still nothing to roll back. It also returns the server-computed commercial
 * summary, which is the only figure the Sysadmin UI is allowed to display.
 */
router.post("/internal/billing/validate-paid-plan", async (req, res) => {
  const { planVersionId, chatVolumeOptionKey, voiceVolumeOptionKey, billingInterval } = req.body ?? {};
  if (!planVersionId) return res.status(400).json({ error: "planVersionId required" });
  try {
    const plan = await resolveAndValidatePlan({
      planVersionId,
      chatVolumeOptionKey: chatVolumeOptionKey ?? null,
      voiceVolumeOptionKey: voiceVolumeOptionKey ?? null,
      billingInterval,
    });
    res.json({ ok: true, planKey: plan.key, planVersion: plan.version, planName: plan.name });
  } catch (err: any) {
    const code = err instanceof ProvisioningRefused ? err.code : "validation_failed";
    res.status(400).json({ error: code, message: err?.message });
  }
});

/**
 * Create the billing scaffolding for an already-created paid tenant.
 *
 * Returns the raw continuation token exactly once, for the caller to put in
 * one email. It is never persisted and never returned again.
 */
router.post("/internal/billing/provision-paid-tenant", async (req, res) => {
  const { tenantId, planVersionId, chatVolumeOptionKey, voiceVolumeOptionKey, billingInterval, commercialNote, actor, idempotencyKey } =
    req.body ?? {};
  if (!tenantId || !planVersionId) {
    return res.status(400).json({ error: "tenantId and planVersionId required" });
  }
  try {
    const result = await provisionPaidTenant({
      tenantId,
      planVersionId,
      chatVolumeOptionKey: chatVolumeOptionKey ?? null,
      voiceVolumeOptionKey: voiceVolumeOptionKey ?? null,
      billingInterval,
      commercialNote: commercialNote ?? null,
      actor: actor ?? null,
      idempotencyKey: idempotencyKey ?? undefined,
      rawRequest: req.body ?? {},
    });
    res.json({ ok: true, ...result });
  } catch (err: any) {
    const code = err instanceof ProvisioningRefused ? err.code : "provisioning_failed";
    res.status(400).json({ error: code, message: err?.message });
  }
});

/**
 * Console billing (2026-12-05, Omer): create or edit a tenant's billing with a first charge date the system admin
 * sets. The tenant service calls this from POST /api/system/tenants and PATCH /api/system/tenants/:id/billing.
 */
router.post("/internal/billing/console-billing", async (req, res) => {
  const b = req.body ?? {};
  if (!b.tenantId || !b.actor || (b.action !== "create" && b.action !== "edit")) return res.status(400).json({ error: "tenantId, actor and action required", code: "bad_request" });
  try {
    const result = await provisionConsoleBilling({
      tenantId: String(b.tenantId), actor: String(b.actor), action: b.action,
      planVersionId: b.planVersionId, billingInterval: b.billingInterval, chatVolumeOptionKey: b.chatVolumeOptionKey ?? null,
      voiceVolumeOptionKey: b.voiceVolumeOptionKey ?? null, monthlyCreditsOverride: b.monthlyCreditsOverride ?? null,
      trialDays: b.trialDays ?? null, firstChargeAt: b.firstChargeAt ?? null, discount: b.discount ?? null,
    });
    res.json({ ok: true, ...result });
  } catch (err: any) {
    if (err instanceof ConsoleBillingRefusal) return res.status(err.status).json({ error: err.code, code: err.code, ...(err.detail ?? {}) });
    console.error("[billing][console] provisioning failed:", err?.message ?? err);
    res.status(500).json({ error: "provisioning_failed", code: "provisioning_failed" });
  }
});

/** The console quote for the tenant service: checks the terms before a tenant exists, and resolves the date. */
router.post("/internal/billing/console-quote", async (req, res) => {
  const b = req.body ?? {};
  try {
    const planVersionId = b.planVersionId || (b.defaultPlan ? await defaultPlanVersionId(b.tenantId ?? null) : "");
    if (!planVersionId) return res.status(400).json({ error: "plan_not_found", code: "plan_not_found" });
    const q = await consoleQuote({
      tenantId: b.tenantId ?? null, planVersionId, billingInterval: b.billingInterval ?? "MONTHLY",
      chatVolumeOptionKey: b.chatVolumeOptionKey ?? null, voiceVolumeOptionKey: b.voiceVolumeOptionKey ?? null,
      monthlyCreditsOverride: b.monthlyCreditsOverride ?? null, trialDays: b.trialDays ?? null, firstChargeAt: b.firstChargeAt ?? null, discount: b.discount ?? null,
    });
    const current = b.tenantId ? await editQuoteContext(String(b.tenantId), q) : undefined;
    res.json({ ok: true, data: { ...publicQuote(q), ...(b.tenantId ? { current } : {}) } });
  } catch (err: any) {
    if (err instanceof ConsoleBillingRefusal) return res.status(err.status).json({ error: err.code, code: err.code, ...(err.detail ?? {}) });
    res.status(500).json({ error: "quote_failed", code: "quote_failed" });
  }
});

/** The console list's billing columns, for the tenant service (no cross-service table reads). */
router.post("/internal/billing/billing-summaries", async (req, res) => {
  const ids = Array.isArray(req.body?.tenantIds) ? req.body.tenantIds.map(String) : [];
  res.json({ data: await billingSummaries(ids) });
});

/**
 * Issue a replacement continuation link.
 *
 * Reuses the SAME checkout and the SAME payment attempt: a resend is a new
 * envelope for the existing offer, not a new offer. Issuing revokes the prior
 * link inside one transaction, so at most one link is ever valid.
 */
router.post("/internal/billing/resend-payment-link", async (req, res) => {
  const { tenantId, actor } = req.body ?? {};
  if (!tenantId) return res.status(400).json({ error: "tenantId required" });

  const checkout = await prisma.pendingCheckout.findFirst({
    where: { tenantId, status: { in: ["PENDING", "AWAITING_PROVIDER", "TOKENIZED"] } },
    orderBy: { createdAt: "desc" },
  });
  if (!checkout) {
    // Resend reuses; it never creates. A tenant whose provisioning never
    // completed needs REPAIR, and conflating the two would hide a broken
    // provisioning behind a button that looks like it worked.
    return res.status(409).json({ error: "BILLING_PROVISIONING_INCOMPLETE" });
  }
  if (checkout.expiresAt.getTime() <= Date.now()) {
    // Deliberately not auto-reissued: a new expiry would be a new commercial
    // offer, and that is a decision, not a side effect of clicking resend.
    return res.status(409).json({ error: "PAYMENT_LINK_NOT_AVAILABLE", detail: "checkout_expired" });
  }

  // Rate limit, DB-backed so it holds across instances. Resend exists to
  // repair a lost email, not to be a send button.
  const cooldownSec = Number(process.env.PAYMENT_LINK_RESEND_COOLDOWN_SECONDS || 60);
  const recent = await prisma.paymentContinuationLink.findFirst({
    where: { checkoutId: checkout.id },
    orderBy: { createdAt: "desc" },
    select: { createdAt: true },
  });
  if (recent && Date.now() - recent.createdAt.getTime() < cooldownSec * 1000) {
    const retryAfter = Math.ceil((cooldownSec * 1000 - (Date.now() - recent.createdAt.getTime())) / 1000);
    return res.status(429).json({ error: "PAYMENT_LINK_RATE_LIMITED", retryAfterSeconds: retryAfter });
  }

  const link = await issueContinuationLink({
    checkoutId: checkout.id,
    tenantId,
    createdBy: actor ?? null,
  });

  res.json({
    ok: true,
    checkoutId: checkout.id,
    checkoutReference: checkout.reference,
    link,
    // The snapshot is reused verbatim - a resend never re-prices.
    summary: {
      planKey: checkout.planKey,
      planVersion: checkout.planVersion,
      amount: String(checkout.amount),
      currency: checkout.currency,
      includedCredits: checkout.snapshotIncludedCredits,
      expiresAt: link.expiresAt,
    },
  });
});

/** Revoke every active link for a tenant's checkout, without reissuing. */
router.post("/internal/billing/revoke-payment-links", async (req, res) => {
  const { tenantId } = req.body ?? {};
  if (!tenantId) return res.status(400).json({ error: "tenantId required" });
  const checkout = await prisma.pendingCheckout.findFirst({
    where: { tenantId },
    orderBy: { createdAt: "desc" },
  });
  if (!checkout) return res.status(404).json({ error: "no_checkout" });
  const revoked = await revokeLinksForCheckout(checkout.id);
  res.json({ ok: true, revoked });
});


/**
 * Activate an externally settled contract.
 *
 * No provider call, no Charge row, no claim that an iCount transaction
 * occurred. Reuses the one activation boundary so the snapshot, the
 * amount match and the once-only credit grant all still apply.
 */
router.post("/internal/billing/activate-manual-contract", async (req, res) => {
  const { tenantId, amount, currency, externalReference, paymentSourceDescription, reason, actor } =
    req.body ?? {};
  if (!tenantId) return res.status(400).json({ error: "tenantId required" });
  try {
    const result = await activateManualContract({
      tenantId,
      amount: Number(amount),
      currency: String(currency ?? ""),
      externalReference: String(externalReference ?? ""),
      paymentSourceDescription: String(paymentSourceDescription ?? ""),
      reason: String(reason ?? ""),
      actor: actor ?? null,
    });
    res.json({ ok: true, ...result });
  } catch (err: any) {
    const code = err instanceof ManualContractRefused ? err.code : "manual_contract_failed";
    res.status(400).json({ error: code, message: err?.message });
  }
});

/** Manual contracts on record for a tenant, for billing history. */
router.get("/internal/billing/manual-contracts/:tenantId", async (req, res) => {
  const rows = await manualContractsForTenant(String(req.params.tenantId));
  res.json({
    data: rows.map((r) => ({
      id: r.id,
      amount: String(r.amount),
      currency: r.currency,
      externalReference: r.externalReference,
      paymentSource: r.manualPaymentSource,
      reason: r.manualReason,
      activated: Boolean(r.consumedByActivationAt),
      createdAt: r.createdAt,
    })),
  });
});

// ─── Shopify commerce lifecycle ───────────────────────────────────────────
//
// Called by services/ai, which owns the Shopify OAuth callback and the verified
// webhook handlers. The split is deliberate: services/ai decides WHO the store
// and workspace are (it holds the HMAC verification and the session), and
// billing decides what that means COMMERCIALLY. Neither reaches into the
// other's tables to answer the other's question.

/**
 * A Shopify store finished OAuth and was linked to a workspace.
 *
 * Returns what should happen next, and never an error the caller must act on:
 * OAuth has already succeeded by the time this is called, so a billing problem
 * here can change what the merchant is SHOWN and must never retract the
 * installation. The one exception is a cross-tenant claim, which is a 409 the
 * caller genuinely has to surface.
 */
router.post("/internal/billing/shopify/connected", async (req, res) => {
  const { tenantId, externalShopId, shopDomain, acquisitionSource, isDevelopmentStore } = req.body ?? {};
  if (!tenantId || !externalShopId) {
    return res.status(400).json({ error: "tenantId and externalShopId required" });
  }
  try {
    const result = await onShopifyConnected({
      tenantId: String(tenantId),
      externalShopId: String(externalShopId),
      shopDomain: shopDomain ? String(shopDomain) : null,
      acquisitionSource: acquisitionSource ? String(acquisitionSource) : null,
      isDevelopmentStore: isDevelopmentStore === true,
    });
    return res.json({ data: result });
  } catch (err: any) {
    if (err?.code === "COMMERCE_CONNECTION_CLAIMED_BY_ANOTHER_TENANT") {
      return res.status(409).json({ error: err.code, message: err.message });
    }
    // Anything else is ours, not the merchant's. Report it and let the caller
    // fall through to the ordinary connected screen.
    console.error(`[billing][shopify] connected hook failed: ${err?.message}`);
    return res.status(500).json({ error: "shopify_connected_hook_failed" });
  }
});

/**
 * A verified `app/uninstalled` for a Shopify store.
 *
 * Idempotent: an unknown or already-disconnected shop answers 200 with
 * `revoked: 0`. Shopify retries webhooks, and a retry must not be an error.
 */
/**
 * A store connected through a per-merchant custom app (2026-11-22): grant or revoke GOTCHA's own grant of
 * the four Shopify capabilities. No provider is called.
 */
router.post("/internal/billing/shopify/custom-app/grant", async (req, res) => {
  const tenantId = typeof req.body?.tenantId === "string" ? req.body.tenantId : "";
  if (!tenantId) return res.status(400).json({ error: "tenantId required" });
  const granted = await grantCustomAppEntitlements(tenantId, String(req.body?.by ?? "system"));
  return res.json({ data: { granted } });
});
router.post("/internal/billing/shopify/custom-app/revoke", async (req, res) => {
  const tenantId = typeof req.body?.tenantId === "string" ? req.body.tenantId : "";
  if (!tenantId) return res.status(400).json({ error: "tenantId required" });
  const revoked = await revokeCustomAppEntitlements(tenantId);
  return res.json({ data: { revoked } });
});

router.post("/internal/billing/shopify/uninstalled", async (req, res) => {
  // `tenantId` + `replaced` (App Review 132211): the workspace replaced this store; the lookup is
  // then that workspace's own connection only, never another workspace's row for the same domain.
  const { externalShopId, shopDomain, replaced, tenantId } = req.body ?? {};
  if (!externalShopId && !shopDomain) {
    return res.status(400).json({ error: "externalShopId or shopDomain required" });
  }

  // The id is preferred and the domain is the fallback, for one practical
  // reason: by the time this fires the access token is revoked, so there is no
  // way to look the id up from Shopify any more. The uninstall payload carries
  // it, but a redelivery of an older webhook may not, and a store that cannot
  // be identified would keep its entitlements forever.
  let shopId: string | null = externalShopId ? String(externalShopId) : null;
  if (!shopId && shopDomain) {
    const conn = await prisma.commerceConnection.findFirst({
      where: { platform: "SHOPIFY", shopDomain: String(shopDomain), ...(typeof tenantId === "string" && tenantId ? { tenantId } : {}) },
      orderBy: { installedAt: "desc" },
      select: { externalShopId: true },
    });
    shopId = conn?.externalShopId ?? null;
  }
  if (!shopId) {
    // Nothing known about this store. Idempotent success, not an error:
    // Shopify retries, and a 4xx here would produce a retry storm over a store
    // that was never connected in the first place.
    return res.json({ data: { tenantId: null, revoked: 0 } });
  }

  try {
    const result = await handleCommerceUninstall({ platform: "SHOPIFY", externalShopId: shopId, replaced: replaced === true });
    return res.json({ data: result });
  } catch (err: any) {
    // A 500 reaches the ai webhook, which answers Shopify 500 so the
    // uninstall is redelivered rather than lost (split billing 2026-10-28).
    console.error("[billing][uninstall] failed:", err?.message);
    return res.status(500).json({ error: "uninstall_failed" });
  }
});

/** Current Shopify billing state for a workspace. Read-only. */
router.get("/internal/billing/shopify/state/:tenantId", async (req, res) => {
  const snapshot = await getShopifyAccessSnapshot(String(req.params.tenantId));
  return res.json({ data: serializeSnapshot(snapshot) });
});
