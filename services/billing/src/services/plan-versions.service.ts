/**
 * Plan versions: create a DRAFT from the newest version of a key, and publish a DRAFT.
 *
 * The console routes (`/admin/pricing/plans/:key/versions`, `/admin/pricing/plans/:id/publish`) and the operator
 * script (`scripts/publish-plan-version.ts`) both call these, so a version made from a terminal is exactly the one
 * the console would have made. Every function takes the client to write with, so a caller can run the whole thing
 * inside one transaction (the script's --dry-run rolls it back). Auditing stays with the caller: it knows who acted.
 */
import { prisma } from "@chatcenter/shared";

/** The client to write with: `prisma` itself or a transaction client. */
export type PlanDb = Omit<typeof prisma, "$connect" | "$disconnect" | "$on" | "$transaction" | "$use" | "$extends">;

/**
 * Keep every copy of a plan's credit allowance in agreement.
 *
 * `plans.included_ai_units` is the total, and the only number this console asks
 * anyone for. Two rows repeat it: `config:credit_split`, which says how the
 * total is presented per channel, and `limit:included_ai_units`, which the
 * entitlement resolver reads. Both were written once at seed time and never
 * again - so an edited plan kept selling and GRANTING the seeded 2,000 credits
 * no matter what was typed here, because `quoteFor()` totals the split.
 *
 * Called at every site that writes an allowance. `voice` is the voice share of
 * the total; the rest is chat.
 */
export async function syncCreditRows(planId: string, total: number, voice?: number | null, db: PlanDb = prisma) {
  const existing = await db.planEntitlement.findUnique({
    where: { planId_entitlementKey: { planId, entitlementKey: "config:credit_split" } },
  });
  const previousVoice = Number((existing?.value as any)?.voice ?? 0) || 0;
  const safeTotal = Math.max(0, Math.round(Number(total) || 0));
  // An unspecified voice share keeps whatever the plan had, as far as the new
  // total allows. Shrinking the allowance below the old voice share must not
  // leave a negative chat allowance.
  const safeVoice = Math.min(safeTotal, Math.max(0, Math.round(Number(voice ?? previousVoice) || 0)));

  for (const row of [
    { key: "config:credit_split", valueType: "CONFIG", value: { chat: safeTotal - safeVoice, voice: safeVoice } },
    { key: "limit:included_ai_units", valueType: "COUNTER", value: { count: safeTotal } },
  ]) {
    await db.planEntitlement.upsert({
      where: { planId_entitlementKey: { planId, entitlementKey: row.key } },
      create: { planId, entitlementKey: row.key, valueType: row.valueType as any, value: row.value as any },
      update: { valueType: row.valueType as any, value: row.value as any },
    });
  }
  return { chat: safeTotal - safeVoice, voice: safeVoice };
}

/** What a new version may change; everything else is cloned from the source. Mirrors the route's body. */
export interface PlanVersionInput {
  name?: string;
  nameHe?: string;
  descriptionEn?: string;
  descriptionHe?: string;
  basePrice?: string | number | null;
  currency?: string;
  includedCredits?: number;
  voiceCredits?: number | null;
  annualDiscountPercent?: any;
  supportLevel?: string;
  chatVolumeEnabled?: boolean;
  voiceVolumeEnabled?: boolean;
  internalNote?: string | null;
}

export type CreatePlanVersionResult =
  | { ok: false; error: "unknown_plan" }
  | { ok: true; plan: { id: string; key: string; version: number; status: string; includedAiUnits: number }; fromVersion: number };

/**
 * Create a new DRAFT version of a plan key, cloned from its newest version.
 *
 * This is the ONLY way to change a live plan's commercial terms. The draft is
 * invisible to customers until published.
 */
export async function createPlanVersion(
  key: string,
  input: PlanVersionInput = {},
  actorId: string | null = null,
  db: PlanDb = prisma,
): Promise<CreatePlanVersionResult> {
  const source = await db.plan.findFirst({
    where: { key },
    orderBy: { version: "desc" },
    include: { entitlements: true, volumeOptions: true, estimations: { where: { active: true }, take: 1 } },
  });
  if (!source) return { ok: false, error: "unknown_plan" };

  const version = source.version + 1;
  const draft = await db.plan.create({
    data: {
      key,
      version,
      name: input.name ?? source.name,
      nameHe: input.nameHe ?? source.nameHe,
      descriptionEn: input.descriptionEn ?? source.descriptionEn,
      descriptionHe: input.descriptionHe ?? source.descriptionHe,
      billingInterval: source.billingInterval,
      basePrice: input.basePrice != null ? String(input.basePrice) : source.basePrice,
      currency: input.currency ?? source.currency,
      includedAiUnits: input.includedCredits ?? source.includedAiUnits,
      annualDiscountPercent: input.annualDiscountPercent ?? source.annualDiscountPercent,
      salesOnly: source.salesOnly,
      status: "DRAFT",
      kind: source.kind,
      tenantId: source.tenantId,
      sortOrder: source.sortOrder,
      recommended: false,
      supportLevel: input.supportLevel ?? source.supportLevel,
      dataRetentionDays: source.dataRetentionDays,
      autoPurchaseEligible: source.autoPurchaseEligible,
      creditPackagesEligible: source.creditPackagesEligible,
      // Carried forward deliberately: a new version that lost the rate
      // would stop pay-as-you-go for everyone on the plan, silently.
      paygPricePerCredit: source.paygPricePerCredit,
      chatVolumeEnabled: input.chatVolumeEnabled ?? source.chatVolumeEnabled,
      voiceVolumeEnabled: input.voiceVolumeEnabled ?? source.voiceVolumeEnabled,
      internalNote: input.internalNote ?? null,
    },
  });

  // Clone entitlements and volume options so the draft is editable in isolation.
  for (const e of source.entitlements) {
    await db.planEntitlement.create({
      data: { planId: draft.id, entitlementKey: e.entitlementKey, valueType: e.valueType, value: e.value as any },
    });
  }
  for (const o of source.volumeOptions) {
    await db.planVolumeOption.create({
      data: {
        planId: draft.id, key: o.key, channel: o.channel, dailyVolume: o.dailyVolume,
        businessDaysPerMonth: o.businessDaysPerMonth, monthlyVolume: o.monthlyVolume,
        creditsPerUnit: o.creditsPerUnit, additionalCredits: o.additionalCredits,
        additionalPrice: o.additionalPrice, currency: o.currency, isDefault: o.isDefault,
        sortOrder: o.sortOrder, enabled: o.enabled,
      },
    });
  }

  // A plan-scoped estimate belongs to the PLAN, not to one version of it. The
  // config is keyed by plan id, so without cloning it the new version silently
  // falls back to the global assumption and publishing quietly restates what
  // the pricing page says about this plan.
  const sourceEstimation = source.estimations[0];
  if (sourceEstimation) {
    await db.publicEstimationConfig.create({
      data: {
        scope: "PLAN",
        planId: draft.id,
        version: 1,
        active: true,
        chatCreditsPerEstimatedConversation: sourceEstimation.chatCreditsPerEstimatedConversation,
        voiceCreditsPerEstimatedCall: sourceEstimation.voiceCreditsPerEstimatedCall,
        businessDaysPerMonth: sourceEstimation.businessDaysPerMonth,
        effectiveFrom: sourceEstimation.effectiveFrom,
        internalNote: `Carried over from ${key} v${source.version}`,
        createdBy: actorId ?? undefined,
      },
    });
  }

  // The cloned split describes the SOURCE version's allowance. If this draft
  // was created with a different one, the split has to follow it or the draft
  // would quote the old number.
  await syncCreditRows(draft.id, draft.includedAiUnits, input.voiceCredits ?? null, db);

  return {
    ok: true,
    plan: { id: draft.id, key, version, status: draft.status, includedAiUnits: draft.includedAiUnits },
    fromVersion: source.version,
  };
}

export type PublishPlanVersionResult =
  | { ok: false; error: "unknown_plan" }
  | { ok: false; error: "not_a_draft"; status: string }
  | { ok: true; published: { id: string; key: string; version: number }; retired: number | null };

/**
 * Publish a draft: it becomes the ACTIVE version, the previous one is RETIRED.
 *
 * Retiring does NOT touch subscriptions - they keep pointing at the retired
 * version and keep their snapshot. That is what grandfathering means here.
 *
 * With `prisma` as the client the two updates run in their own transaction; with a transaction client they join it.
 */
export async function publishPlanVersion(
  draftId: string,
  actorId: string | null = null,
  db: PlanDb = prisma,
): Promise<PublishPlanVersionResult> {
  const draft = await db.plan.findUnique({ where: { id: draftId } });
  if (!draft) return { ok: false, error: "unknown_plan" };
  if (draft.status !== "DRAFT") return { ok: false, error: "not_a_draft", status: draft.status };

  const previous = await db.plan.findFirst({ where: { key: draft.key, status: "ACTIVE", NOT: { id: draft.id } } });

  const run = async (tx: PlanDb) => {
    if (previous) {
      await tx.plan.update({
        where: { id: previous.id },
        data: { status: "RETIRED", effectiveTo: new Date(), recommended: false },
      });
    }
    await tx.plan.update({
      where: { id: draft.id },
      data: {
        status: "ACTIVE",
        publishedAt: new Date(),
        publishedBy: actorId ?? "system",
        effectiveFrom: draft.effectiveFrom ?? new Date(),
        // The recommendation follows the plan, not the version. A draft is
        // created with the flag off, so republishing the recommended plan used
        // to drop the badge off the pricing page without anyone asking.
        ...(previous?.recommended ? { recommended: true } : {}),
      },
    });
  };
  if (db === prisma) await prisma.$transaction(async (tx) => run(tx as PlanDb));
  else await run(db);

  return { ok: true, published: { id: draft.id, key: draft.key, version: draft.version }, retired: previous?.version ?? null };
}
