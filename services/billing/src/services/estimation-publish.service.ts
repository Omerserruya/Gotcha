/**
 * Publish a public estimation ratio: a new active PublicEstimationConfig version for a scope, the previous one
 * deactivated. The console route (`POST /admin/pricing/estimation`) and the operator script
 * (`scripts/publish-estimation.ts`) both call this, so a ratio published from a terminal is the one the console
 * would have published. It writes the estimation config and nothing else: never the ledger, an invoice, a plan
 * version or a subscription. Auditing and the in-process cache stay with the caller.
 */
import { prisma } from "@chatcenter/shared";
import type { PlanDb } from "./plan-versions.service";

export type EstimationScope = "GLOBAL" | "PLAN" | "VOLUME_OPTION";

export interface PublishEstimationInput {
  chatCreditsPerEstimatedConversation: unknown;
  voiceCreditsPerEstimatedCall: unknown;
  businessDaysPerMonth?: unknown;
  scope?: EstimationScope;
  planId?: string | null;
  volumeOptionId?: string | null;
  effectiveFrom?: string | Date | null;
  internalNote?: string | null;
}

export type PublishEstimationResult =
  | { ok: false; error: "ratios_must_be_positive" }
  | {
      ok: true;
      config: { id: string; version: number; scope: EstimationScope };
      previousVersion: number | null;
      ratios: { chatRatio: number; voiceRatio: number; businessDays: number };
      scope: EstimationScope;
      planId: string | null;
      volumeOptionId: string | null;
    };

export async function publishEstimation(
  input: PublishEstimationInput,
  actorId: string | null = null,
  db: PlanDb = prisma,
): Promise<PublishEstimationResult> {
  const chatRatio = Number(input.chatCreditsPerEstimatedConversation);
  const voiceRatio = Number(input.voiceCreditsPerEstimatedCall);
  const businessDays = Number(input.businessDaysPerMonth ?? 25);
  if (!(chatRatio > 0) || !(voiceRatio > 0) || !(businessDays > 0)) return { ok: false, error: "ratios_must_be_positive" };

  const scope = (input.scope ?? "GLOBAL") as EstimationScope;
  const planId = input.planId ?? null;
  const volumeOptionId = input.volumeOptionId ?? null;
  const effectiveFrom = input.effectiveFrom ? new Date(input.effectiveFrom) : new Date();

  const run = async (tx: PlanDb) => {
    const previous = await tx.publicEstimationConfig.findFirst({
      where: { scope, planId, volumeOptionId, active: true },
      orderBy: { version: "desc" },
    });
    if (previous) await tx.publicEstimationConfig.update({ where: { id: previous.id }, data: { active: false } });
    const created = await tx.publicEstimationConfig.create({
      data: {
        scope, planId, volumeOptionId,
        version: (previous?.version ?? 0) + 1,
        chatCreditsPerEstimatedConversation: chatRatio.toFixed(4),
        voiceCreditsPerEstimatedCall: voiceRatio.toFixed(4),
        businessDaysPerMonth: businessDays,
        effectiveFrom,
        internalNote: input.internalNote ?? null,
        createdBy: actorId ?? undefined,
        publishedAt: new Date(),
        publishedBy: actorId ?? undefined,
      },
    });
    return { created, previous };
  };
  const { created, previous } = db === prisma ? await prisma.$transaction(async (tx) => run(tx as PlanDb)) : await run(db);

  return {
    ok: true,
    config: { id: created.id, version: created.version, scope },
    previousVersion: previous?.version ?? null,
    ratios: { chatRatio, voiceRatio, businessDays },
    scope,
    planId,
    volumeOptionId,
  };
}
