/**
 * Set every poc organization's first charge date to its POC end (2026-12-06, Omer: "set each org's first charge date
 * to its trial (POC) end; I'll look after").
 *
 * Per non-canceled poc subscription it calls provisionConsoleBilling exactly as the console edit does
 * (PATCH /api/system/tenants/:id/billing with no plan): planVersionId null, so the tenant moves to the newest ACTIVE
 * ai_workforce version, a console trial ending on the chosen date, enforcement on, the plan's credits snapshot.
 *
 *   date      the POC end (currentPeriodEnd) as a calendar date in Israel time.
 *   CLAMPED   a POC end more than 365 days out is set to today + 365 (the console's own maximum).
 *   SKIPPED   a POC end today or in the past (the edit would stop the AI at once), no POC end, or a tenant the edit
 *             refuses (the dry run shows the refusal).
 *
 * Run inside the billing container, from /app/services/billing:
 *   npx tsx src/scripts/set-charge-dates-from-poc.ts --dry-run
 *   npx tsx src/scripts/set-charge-dates-from-poc.ts
 *   --actor "supervisor (Omer 06.12)"   who the edit records (this is the default)
 *   --tenant <id>                        only this tenant (repeatable)
 *
 * --dry-run writes nothing: it prices each edit with the same quote, edit guard and currency check the edit uses, and
 * prints what would change. (The currency check may store a fresh official USD to ILS rate, as any quote does.)
 * A real run edits one tenant at a time; a failure on one is printed and the rest go on. provisionConsoleBilling is
 * not one database transaction (the console's edit is not either); a tenant that fails part way is printed, and running
 * the script again for it (--tenant) repeats the same edit.
 */
import { prisma, withCrossTenantAccess } from "@chatcenter/shared";
import { provisionConsoleBilling, consoleQuote, defaultPlanVersionId, editGuard, israelDate, chargeableCurrency, ConsoleBillingRefusal, MAX_TRIAL_DAYS } from "../services/console-billing.service";

const DEFAULT_ACTOR = "supervisor (Omer 06.12)";
export const CLAMP_DAYS = 365;

function args(argv = process.argv.slice(2)) {
  const out = { dryRun: false, actor: DEFAULT_ACTOR, tenants: [] as string[] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") out.dryRun = true;
    else if (a === "--actor") out.actor = String(argv[++i] ?? "").trim() || DEFAULT_ACTOR;
    else if (a === "--tenant") out.tenants.push(String(argv[++i] ?? ""));
    else throw new Error(`unknown argument ${a}`);
  }
  return out;
}

/** Whole days from one YYYY-MM-DD to another. Pure. */
function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}
function addDays(d: string, n: number): string {
  return new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
}

export type Choice =
  | { kind: "set"; date: string; clamped: boolean }
  | { kind: "skip"; why: "no_poc_end" | "poc_end_today_or_past" };

/** The first charge date for a POC end, as of `now`. Pure. */
export function chooseDate(pocEnd: Date | null, now: Date, max = Math.min(CLAMP_DAYS, MAX_TRIAL_DAYS)): Choice {
  if (!pocEnd) return { kind: "skip", why: "no_poc_end" };
  const today = israelDate(now);
  const end = israelDate(pocEnd);
  const days = daysBetween(today, end);
  if (days <= 0) return { kind: "skip", why: "poc_end_today_or_past" };
  if (days > max) return { kind: "set", date: addDays(today, max), clamped: true };
  return { kind: "set", date: end, clamped: false };
}

export interface Row {
  subscriptionId: string;
  tenantId: string;
  tenantStatus: string | null;
  pocEnd: string | null;
  date: string | null;
  clamped: boolean;
  credits: string;
  outcome: string;
}

/** Each non-canceled poc subscription with its tenants. */
async function pocSubscriptions(only: string[]) {
  return withCrossTenantAccess(async () => {
    const subs = await prisma.subscription.findMany({
      where: { planKey: "poc", status: { not: "CANCELED" } },
      select: { id: true, billableEntityId: true, status: true, currentPeriodEnd: true },
      orderBy: { currentPeriodEnd: "asc" },
    });
    const out: Array<{ sub: (typeof subs)[number]; tenantId: string; tenantStatus: string | null }> = [];
    for (const sub of subs) {
      const links = await prisma.billableEntityTenant.findMany({ where: { billableEntityId: sub.billableEntityId }, select: { tenantId: true } });
      for (const l of links) {
        if (only.length && !only.includes(l.tenantId)) continue;
        const t = await prisma.tenant.findUnique({ where: { id: l.tenantId }, select: { status: true } });
        out.push({ sub, tenantId: l.tenantId, tenantStatus: t?.status ?? null });
      }
    }
    return out;
  });
}

/** What the edit does to the wallet: a live included lot stays this month; none, the plan's credits now. */
async function creditsOnEdit(tenantId: string, planCredits: number, now: Date): Promise<string> {
  const live = await prisma.aiUnitLot.findMany({
    where: { tenantId, bucket: "INCLUDED", unitsRemaining: { gt: 0 }, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
    select: { unitsRemaining: true, expiresAt: true },
  });
  if (!live.length) return `gets ${planCredits} now`;
  const left = live.reduce((s, l) => s + Number(l.unitsRemaining), 0);
  const exp = live.map((l) => (l.expiresAt ? israelDate(l.expiresAt) : "never")).sort()[0];
  return `keeps ${Math.round(left)} (expires ${exp}); ${planCredits}/month from the next credit month`;
}

export async function run(opts: { dryRun: boolean; actor: string; tenants: string[] }, now = new Date(), deps = { provision: provisionConsoleBilling }): Promise<Row[]> {
  const rows: Row[] = [];
  for (const { sub, tenantId, tenantStatus } of await pocSubscriptions(opts.tenants)) {
    const pocEnd = sub.currentPeriodEnd ? israelDate(sub.currentPeriodEnd) : null;
    const c = chooseDate(sub.currentPeriodEnd, now);
    const row: Row = { subscriptionId: sub.id, tenantId, tenantStatus, pocEnd, date: c.kind === "set" ? c.date : null, clamped: c.kind === "set" && c.clamped, credits: "-", outcome: "" };
    rows.push(row);
    if (c.kind === "skip") { row.outcome = `SKIPPED ${c.why}`; continue; }
    try {
      await withCrossTenantAccess(async () => {
        const planVersionId = await defaultPlanVersionId(tenantId);
        const q = await consoleQuote({ tenantId, planVersionId, firstChargeAt: c.date }, now);
        const before = await prisma.subscription.findUnique({ where: { id: sub.id } });
        editGuard(before, q._trialEndsAt, now);
        // The edit's own currency check (provisionConsoleBilling), so the dry run refuses what the run would.
        if (!(await chargeableCurrency(q.currency, q.fullAmount, now))) throw new ConsoleBillingRefusal("currency_not_chargeable", 400, { currency: q.currency });
        row.credits = await creditsOnEdit(tenantId, q.planIncludedCredits, now);
        if (opts.dryRun) { row.outcome = `WOULD SET ${q.plan.key} v${q.plan.version}${c.clamped ? " CLAMPED" : ""}`; return; }
        const r = await deps.provision({ tenantId, actor: opts.actor, action: "edit", planVersionId: null as any, firstChargeAt: c.date });
        row.outcome = `SET ${r.quote.plan.key} v${r.quote.plan.version} first charge ${r.firstChargeAt}${c.clamped ? " CLAMPED" : ""}`;
      });
    } catch (e: any) {
      row.outcome = `REFUSED ${e?.code ?? String(e?.message ?? e).slice(0, 120)}`;
    }
  }
  return rows;
}

async function main() {
  const opts = args();
  const rows = await run(opts);
  console.log(opts.dryRun ? "DRY RUN: nothing written." : `Actor: ${opts.actor}`);
  console.log(["subscription", "tenant", "tenant status", "poc end", "first charge", "clamped", "credits on edit", "outcome"].join(" | "));
  for (const r of rows) console.log([r.subscriptionId, r.tenantId, r.tenantStatus ?? "-", r.pocEnd ?? "-", r.date ?? "-", r.clamped ? "yes" : "no", r.credits, r.outcome].join(" | "));
  const n = (p: string) => rows.filter((r) => r.outcome.startsWith(p)).length;
  console.log(`total ${rows.length}: ${opts.dryRun ? `would set ${n("WOULD SET")}` : `set ${n("SET")}`}, clamped ${rows.filter((r) => r.clamped).length}, skipped ${n("SKIPPED")}, refused ${n("REFUSED")}`);
}

if (require.main === module) {
  main().then(() => prisma.$disconnect()).then(() => process.exit(0)).catch(async (e) => {
    console.error(e?.message ?? e);
    await prisma.$disconnect().catch(() => undefined);
    process.exit(1);
  });
}
