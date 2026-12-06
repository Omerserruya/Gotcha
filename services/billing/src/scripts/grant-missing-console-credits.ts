/**
 * Grant the console edit's promised credits where the edit granted nothing (2026-12-06).
 *
 * provisionConsoleBilling grants the plan's credits when a tenant holds no live included credits, through
 * rolloverIncludedOnce(tenant, month.key, credits, month.end, "console:<plan>"). That call is once per (tenant, PLAN
 * lot, period key): a poc tenant whose monthly roll had already written a 0-unit PLAN lot for 2026-12 made it return
 * false, so the edit granted nothing and the AI stayed silent.
 *
 * This grants exactly what the edit meant to: an INCLUDED PLAN lot of the subscription's credits (creditsOverride, else
 * the snapshot), for the same credit month and expiry, source "console:<plan>", through grantUnits (lot + GRANT ledger
 * + snapshot), for every tenant of a console-dated (chargeDateSetAt) TRIALING subscription with NO included lot holding
 * units. A tenant with any live included units is left alone, so running it twice grants once.
 *
 * Run inside the billing container, from /app/services/billing:
 *   npx tsx src/scripts/grant-missing-console-credits.ts --dry-run
 *   npx tsx src/scripts/grant-missing-console-credits.ts
 *   --tenant <id>   only this tenant (repeatable)
 */
import { prisma, withCrossTenantAccess, grantUnits } from "@chatcenter/shared";
import { creditMonthOf } from "../lib/period";

export interface Row { tenantId: string; plan: string; credits: number | null; periodKey: string | null; expiresAt: string | null; outcome: string }

export async function run(opts: { dryRun: boolean; tenants: string[] }, now = new Date(), deps = { grant: grantUnits }): Promise<Row[]> {
  return withCrossTenantAccess(async () => {
    const subs = await prisma.subscription.findMany({
      where: { chargeDateSetAt: { not: null }, status: "TRIALING" },
      select: { id: true, billableEntityId: true, planKey: true, planVersion: true, trialEndsAt: true, creditsOverride: true, snapshotIncludedCredits: true },
    });
    const rows: Row[] = [];
    for (const sub of subs) {
      const links = await prisma.billableEntityTenant.findMany({ where: { billableEntityId: sub.billableEntityId }, select: { tenantId: true } });
      for (const { tenantId } of links) {
        if (opts.tenants.length && !opts.tenants.includes(tenantId)) continue;
        const credits = sub.creditsOverride ?? sub.snapshotIncludedCredits ?? null;
        const row: Row = { tenantId, plan: `${sub.planKey} v${sub.planVersion}`, credits, periodKey: null, expiresAt: null, outcome: "" };
        rows.push(row);
        const live = await prisma.aiUnitLot.findFirst({
          where: { tenantId, bucket: "INCLUDED", unitsRemaining: { gt: 0 }, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
          select: { unitsRemaining: true },
        });
        if (live) { row.outcome = "SKIPPED has live included credits"; continue; }
        if (!credits || credits < 1) { row.outcome = "REFUSED no credits on the subscription"; continue; }
        // The edit's own month: from now to the next month or the first charge, whichever is first.
        const month = creditMonthOf(now, sub.trialEndsAt && sub.trialEndsAt > now ? sub.trialEndsAt : null, now);
        row.periodKey = month.key;
        row.expiresAt = month.end.toISOString();
        if (opts.dryRun) { row.outcome = `WOULD GRANT ${credits}`; continue; }
        const { lotId } = await deps.grant({
          tenantId, bucket: "INCLUDED", grantType: "PLAN", units: credits, periodKey: month.key, expiresAt: month.end,
          source: `console:${sub.planKey}`, includedAllowance: credits,
        });
        row.outcome = `GRANTED ${credits} (lot ${lotId})`;
      }
    }
    return rows;
  });
}

async function main() {
  const argv = process.argv.slice(2);
  const opts = { dryRun: false, tenants: [] as string[] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--dry-run") opts.dryRun = true;
    else if (argv[i] === "--tenant") opts.tenants.push(String(argv[++i] ?? ""));
    else throw new Error(`unknown argument ${argv[i]}`);
  }
  const rows = await run(opts);
  console.log(opts.dryRun ? "DRY RUN: nothing written." : "GRANTING.");
  console.log("tenant | plan | credits | period | expires | outcome");
  for (const r of rows) console.log([r.tenantId, r.plan, r.credits ?? "-", r.periodKey ?? "-", r.expiresAt ?? "-", r.outcome].join(" | "));
  const n = (p: string) => rows.filter((r) => r.outcome.startsWith(p)).length;
  console.log(`total ${rows.length}: ${opts.dryRun ? `would grant ${n("WOULD GRANT")}` : `granted ${n("GRANTED")}`}, skipped ${n("SKIPPED")}, refused ${n("REFUSED")}`);
}

if (require.main === module) {
  main().then(() => prisma.$disconnect()).then(() => process.exit(0)).catch(async (e) => {
    console.error(e?.message ?? e);
    await prisma.$disconnect().catch(() => undefined);
    process.exit(1);
  });
}
