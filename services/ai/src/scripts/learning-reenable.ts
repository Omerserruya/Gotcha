/**
 * Turn daily learning back on where it was switched off, once learning writes
 * knowledge only (2026-12-09). "On" is the absent setting (daily-learning
 * ENABLED_KEY: only a stored "false" is off), so a switched-off workspace gets
 * its "learning:enabled" row removed through writeDurableSetting (row and
 * cache together).
 *
 * Dry run by default: counts only, no tenant names, no writes.
 *   npx tsx src/scripts/learning-reenable.ts                       # dry run, every workspace
 *   npx tsx src/scripts/learning-reenable.ts --since 2026-12-09T00:00:00Z   # only rows switched off since then
 *   npx tsx src/scripts/learning-reenable.ts --tenant <id> [--tenant <id>]  # these workspaces only
 *   npx tsx src/scripts/learning-reenable.ts --apply ...           # writes
 */
import { prisma, withCrossTenantAccess, writeDurableSetting } from "@chatcenter/shared";
import { ENABLED_KEY } from "../services/learning/daily-learning.service";

export interface SwitchRow { tenantId: string; value: unknown; updatedAt: Date }

export const isOff = (v: unknown) => v === false || v === "false";

/** The rows to clear: switched off, inside the tenant list (when given), switched since `since` (when given). */
export function planReenable(rows: SwitchRow[], opts: { tenants?: string[]; since?: Date | null } = {}): { off: number; skippedOlder: number; clear: string[] } {
  const only = opts.tenants?.length ? new Set(opts.tenants) : null;
  const off = rows.filter((r) => isOff(r.value) && (!only || only.has(r.tenantId)));
  const since = opts.since ?? null;
  const fresh = since ? off.filter((r) => new Date(r.updatedAt).getTime() >= since.getTime()) : off;
  return { off: off.length, skippedOlder: off.length - fresh.length, clear: [...new Set(fresh.map((r) => r.tenantId))] };
}

export function parseArgs(argv: string[]): { apply: boolean; tenants: string[]; since: Date | null } {
  const tenants: string[] = [];
  let since: Date | null = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--tenant" && argv[i + 1]) tenants.push(argv[++i]!);
    else if (argv[i] === "--since" && argv[i + 1]) {
      since = new Date(argv[++i]!);
      if (!Number.isFinite(since.getTime())) throw new Error("--since is not a date");
    }
  }
  return { apply: argv.includes("--apply"), tenants, since };
}

async function main() {
  const { apply, tenants, since } = parseArgs(process.argv.slice(2));
  const rows: SwitchRow[] = await withCrossTenantAccess(() => prisma.tenantSetting.findMany({
    where: { key: ENABLED_KEY, ...(tenants.length ? { tenantId: { in: tenants } } : {}) },
    select: { tenantId: true, value: true, updatedAt: true },
  }));
  const plan = planReenable(rows, { tenants, since });
  console.log(JSON.stringify({ mode: apply ? "apply" : "dry", switchedOff: plan.off, olderThanSince: plan.skippedOlder, toTurnOn: plan.clear.length }));
  if (!apply) return;
  let done = 0;
  let failed = 0;
  for (const tenantId of plan.clear) {
    try {
      await withCrossTenantAccess(() => writeDurableSetting(tenantId, ENABLED_KEY, null, "script:learning-reenable"));
      done++;
    } catch {
      failed++;
    }
  }
  console.log(JSON.stringify({ turnedOn: done, failed }));
}

if (require.main === module) main().then(() => process.exit(0)).catch((e) => { console.error("FAILED:", e?.message ?? e); process.exit(1); });
