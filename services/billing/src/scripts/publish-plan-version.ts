/**
 * Create and publish a new version of a plan from a terminal, without a console session.
 *
 * It calls the same functions the console routes call (services/plan-versions.service.ts): a DRAFT cloned from the
 * newest version (price, entitlements, volume options with their credits and prices, a plan-scoped estimate), the
 * credit rows kept equal to the new total, then publish (the new version ACTIVE, the previous one RETIRED).
 * Subscriptions are NOT touched: they stay on their version until moved (org-creation-plan/move-ai-workforce-1250.sql).
 *
 * Run inside the billing container, from /app/services/billing:
 *   npx tsx src/scripts/publish-plan-version.ts --key ai_workforce --credits 1250 --voice 0 --dry-run
 *   npx tsx src/scripts/publish-plan-version.ts --key ai_workforce --credits 1250 --voice 0
 *
 *   --key       plan key (required)
 *   --credits   included credits a month for the new version (required, whole number >= 0)
 *   --voice     the voice share of those credits (optional; default: keep the source's share, as the console does)
 *   --actor     who to record as the actor (default "supervisor")
 *   --dry-run   do everything inside one transaction, print the result, then roll it back. Nothing is kept,
 *               nothing is audited.
 *
 * Refuses when the newest version of the key is not ACTIVE (a DRAFT is already open: publish or delete it in the
 * console first), so it never clones a half-edited draft. One transaction: either both steps land or neither does.
 * On a real run it writes the same two audit rows the console writes, with actorType "system" and the --actor id.
 */
import { prisma, writeAudit } from "@chatcenter/shared";
import { createPlanVersion, publishPlanVersion, type PlanDb } from "../services/plan-versions.service";

const ROLLBACK = Symbol("dry-run rollback");

function arg(name: string): string | undefined {
  const argv = process.argv.slice(2);
  const eq = argv.find((a) => a.startsWith(`--${name}=`));
  if (eq) return eq.slice(name.length + 3);
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : undefined;
}

function wholeNumber(name: string, raw: string | undefined, required: boolean): number | undefined {
  if (raw == null) {
    if (required) throw new Error(`--${name} is required`);
    return undefined;
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new Error(`--${name} must be a whole number >= 0, got "${raw}"`);
  return n;
}

async function describe(db: PlanDb, planId: string) {
  const p = await db.plan.findUnique({ where: { id: planId }, include: { entitlements: true, volumeOptions: { orderBy: { sortOrder: "asc" } } } });
  if (!p) return null;
  const ent = (k: string) => p.entitlements.find((e) => e.entitlementKey === k)?.value as any;
  return {
    version: p.version,
    status: p.status,
    price: `${String(p.basePrice)} ${p.currency}`,
    includedCredits: p.includedAiUnits,
    limitIncludedAiUnits: ent("limit:included_ai_units")?.count ?? null,
    creditSplit: ent("config:credit_split") ?? null,
    volumeOptions: p.volumeOptions.map((o) => `${o.key} +${o.additionalCredits} @ ${String(o.additionalPrice)}`),
  };
}

async function main(): Promise<void> {
  const key = arg("key");
  if (!key) throw new Error("--key is required");
  const credits = wholeNumber("credits", arg("credits"), true)!;
  const voice = wholeNumber("voice", arg("voice"), false);
  if (voice != null && voice > credits) throw new Error(`--voice (${voice}) is more than --credits (${credits})`);
  const actor = arg("actor") ?? "supervisor";
  const dryRun = process.argv.includes("--dry-run");

  let outcome: { draftId: string; version: number; fromVersion: number; retired: number | null } | null = null;
  try {
    await prisma.$transaction(
      async (tx) => {
        const db = tx as unknown as PlanDb;
        const newest = await db.plan.findFirst({ where: { key }, orderBy: { version: "desc" } });
        if (!newest) throw new Error(`unknown plan key "${key}"`);
        if (newest.status !== "ACTIVE") {
          throw new Error(`the newest ${key} version (v${newest.version}) is ${newest.status}, not ACTIVE; publish or delete it in the console first`);
        }
        console.log(`\n  ${key} v${newest.version} (ACTIVE, the source):`);
        console.log(JSON.stringify(await describe(db, newest.id), null, 2));

        const created = await createPlanVersion(key, { includedCredits: credits, voiceCredits: voice ?? null }, actor, db);
        if (!created.ok) throw new Error(created.error);
        const published = await publishPlanVersion(created.plan.id, actor, db);
        if (!published.ok) throw new Error(published.error);

        console.log(`\n  ${key} v${created.plan.version} (${dryRun ? "would be " : ""}ACTIVE; v${published.retired ?? "-"} ${dryRun ? "would be " : ""}RETIRED):`);
        console.log(JSON.stringify(await describe(db, created.plan.id), null, 2));
        const onPrevious = await db.subscription.count({ where: { planKey: key, planVersion: { lt: created.plan.version }, status: { not: "CANCELED" } } });
        console.log(`\n  subscriptions on older versions (not canceled): ${onPrevious}. Publishing does not move them.`);

        outcome = { draftId: created.plan.id, version: created.plan.version, fromVersion: created.fromVersion, retired: published.retired };
        if (dryRun) throw ROLLBACK;
      },
      { timeout: 60_000 },
    );
  } catch (err) {
    if (err !== ROLLBACK) throw err;
    console.log("\n  DRY RUN: rolled back. Nothing was written or audited.\n");
    return;
  }

  const o = outcome as unknown as { draftId: string; version: number; fromVersion: number; retired: number | null };
  const base = { tenantId: "platform", actorType: "system" as const, actorId: actor, targetType: "plan", targetId: o.draftId };
  await writeAudit({ ...base, action: "pricing.plan_version_created", metadata: { key, version: o.version, from: o.fromVersion, via: "script" } });
  await writeAudit({ ...base, action: "pricing.plan_published", metadata: { key, version: o.version, retiredVersion: o.retired, via: "script" } });
  console.log(`\n  PUBLISHED ${key} v${o.version}; v${o.retired ?? "-"} retired. Audited as ${actor}.\n`);
}

// Exit explicitly: importing @chatcenter/shared opens handles (clients, timers) that keep the process alive after
// main() is done, so a dry run used to sit there until killed.
main()
  .then(async () => {
    await prisma.$disconnect().catch(() => undefined);
    process.exit(0);
  })
  .catch(async (err) => {
    console.error(`\n  FAILED: ${err?.message ?? err}\n`);
    await prisma.$disconnect().catch(() => undefined);
    process.exit(1);
  });
