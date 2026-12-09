/**
 * One-off (Omer, 2026-12-09): a Website (WEBCHAT) account with no saved hand-over mode gets "inbox" saved, which is
 * what the engine does there today. Before, Channels showed such a widget as "none" (from the widget's
 * allowHumanHandoff, false by default) while the AI still handed over; saving the real behaviour makes the screen and
 * the engine agree, and no business silently stops getting hand-overs now that "none" is live.
 *
 * Only the hand-over setting is written (one durable setting per tenant, keys added, never one replaced). The
 * widget's own allowHumanHandoff (the visitor's "talk to a person" button) is NOT touched. Counts and tenant ids only.
 *   tsx src/scripts/handover-inbox-backfill.ts            -> DRY: what would be saved, per tenant
 *   tsx src/scripts/handover-inbox-backfill.ts --apply    -> save it
 *   --tenant <id>                                         -> one tenant only
 * Re-running is a no-op for accounts already saved. Rollback: remove the listed ids from the tenant's channelHandover
 * setting (the screen then falls back to the widget's flag again).
 */
import { prisma, withCrossTenantAccess, readChannelHandovers, writeDurableSetting, HANDOVER_SETTING_KEY, normalizeWebchatConfig, type SavedHandover } from "@chatcenter/shared";

export interface WebchatRow { id: string; tenantId: string; credentials: unknown }
export interface TenantPlan { tenantId: string; unsaved: string[]; shownAsNone: number }

/** Per tenant, the WEBCHAT accounts with no saved mode, and how many of them the screen shows as "none" today. */
export function planBackfill(rows: WebchatRow[], saved: Record<string, Record<string, SavedHandover>>): TenantPlan[] {
  const by = new Map<string, TenantPlan>();
  for (const r of rows) {
    if (saved[r.tenantId]?.[r.id]) continue;
    const p = by.get(r.tenantId) ?? { tenantId: r.tenantId, unsaved: [], shownAsNone: 0 };
    p.unsaved.push(r.id);
    if (normalizeWebchatConfig(r.credentials).behaviour.allowHumanHandoff === false) p.shownAsNone++;
    by.set(r.tenantId, p);
  }
  return [...by.values()].sort((a, b) => a.tenantId.localeCompare(b.tenantId));
}

/** The tenant's setting with "inbox" added for the given ids; an id saved meanwhile is kept as saved. */
export function withInbox(current: Record<string, SavedHandover>, ids: string[]): { next: Record<string, SavedHandover>; added: number } {
  const next = { ...current };
  let added = 0;
  for (const id of ids) if (!next[id]) { next[id] = { mode: "inbox", message: null }; added++; }
  return { next, added };
}

async function main() {
  const apply = process.argv.includes("--apply");
  const ti = process.argv.indexOf("--tenant");
  const only = ti > 0 ? process.argv[ti + 1] : null;
  const rows: WebchatRow[] = await withCrossTenantAccess(() => prisma.channelAccount.findMany({
    where: { channel: "WEBCHAT" as any, ...(only ? { tenantId: only } : {}) },
    select: { id: true, tenantId: true, credentials: true },
  }));
  const tenants = [...new Set(rows.map((r) => r.tenantId))];
  const saved: Record<string, Record<string, SavedHandover>> = {};
  for (const t of tenants) saved[t] = await readChannelHandovers(t);
  const plan = planBackfill(rows, saved);
  let accounts = 0, asNone = 0, added = 0, failed = 0;
  for (const p of plan) {
    accounts += p.unsaved.length;
    asNone += p.shownAsNone;
    let line = `[handover-backfill] tenant=${p.tenantId} unsaved=${p.unsaved.length} shownAsNoneToday=${p.shownAsNone}`;
    if (apply) {
      try {
        // Read again just before the write: a mode an owner saved since the plan stays as saved.
        const r = withInbox(await readChannelHandovers(p.tenantId), p.unsaved);
        if (r.added) await writeDurableSetting(p.tenantId, HANDOVER_SETTING_KEY, JSON.stringify(r.next), "script:handover-inbox-backfill");
        added += r.added;
        line += ` saved=${r.added}`;
      } catch (e: any) {
        failed++;
        line += ` FAILED=${String(e?.message ?? e).slice(0, 80)}`;
      }
    }
    console.log(line);
  }
  console.log(`[handover-backfill] ${apply ? "APPLIED" : "DRY"} webchatAccounts=${rows.length} tenants=${plan.length} unsaved=${accounts} shownAsNoneToday=${asNone}${apply ? ` saved=${added} failedTenants=${failed}` : ""}`);
}

if (require.main === module) main().then(() => process.exit(0)).catch((e) => { console.error("FAILED:", e?.message ?? e); process.exit(1); });
