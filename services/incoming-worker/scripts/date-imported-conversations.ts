/**
 * Dates every imported WhatsApp history conversation by its last message (item 2, 2026-12-09).
 *
 * Imported conversations were written CLOSED with closedAt = the moment of the import and no lastMessageAt. Resolved
 * now lists them (conversation.service listWhere), sorted by lastMessageAt, so undated they would all sit at the very
 * end, "resolved" on the import day. The import itself dates them from now on (dateHistoricalConversation); this
 * script dates the ones already stored: lastMessageAt = closedAt = the conversation's latest message.
 *
 * No migration: two existing columns, imported rows only (origin HISTORICAL_IMPORT). A conversation with no message
 * is left as it is. Re-running is a no-op once dated.
 *
 * Only the scan across workspaces runs in withCrossTenantAccess; every read and write after it names its tenant.
 *
 * Run inside the incoming-worker container. The image has no scripts/ folder: copy the file to
 * /app/services/incoming-worker/scripts first.
 *   /app/node_modules/.bin/tsx scripts/date-imported-conversations.ts                 # dry run: counts per workspace
 *   /app/node_modules/.bin/tsx scripts/date-imported-conversations.ts --apply         # write
 *   ... --tenant <id> (repeatable) limits it to those workspaces
 */
import { prisma, withCrossTenantAccess, withHistoricalRecords } from "@chatcenter/shared";

const db = prisma as any;
const ANY_ORIGIN = { in: ["LIVE", "HISTORICAL_IMPORT"] };
const CHUNK = 500;

export interface ImportedRow { id: string; tenantId: string; lastMessageAt: Date | null; closedAt: Date | null }
export type Verdict = "date" | "already_dated" | "no_messages";

/** What one conversation needs, given its latest message time. */
export function planRow(row: ImportedRow, latest: Date | null): Verdict {
  if (!latest) return "no_messages";
  const same = (d: Date | null) => !!d && d.getTime() === latest.getTime();
  return same(row.lastMessageAt) && same(row.closedAt) ? "already_dated" : "date";
}

export function parseArgs(argv: string[]): { apply: boolean; tenants: string[] } {
  const tenants: string[] = [];
  for (let i = 0; i < argv.length; i++) if (argv[i] === "--tenant" && argv[i + 1]) tenants.push(argv[++i]!);
  return { apply: argv.includes("--apply"), tenants };
}

async function latestPerConversation(tenantId: string, ids: string[]): Promise<Map<string, Date>> {
  const out = new Map<string, Date>();
  for (let i = 0; i < ids.length; i += CHUNK) {
    const groups: Array<{ conversationId: string; _max: { createdAt: Date | null } }> = await db.message.groupBy({
      by: ["conversationId"],
      where: { tenantId, conversationId: { in: ids.slice(i, i + CHUNK) }, origin: ANY_ORIGIN },
      _max: { createdAt: true },
    });
    for (const g of groups) if (g._max.createdAt) out.set(g.conversationId, new Date(g._max.createdAt));
  }
  return out;
}

export async function run(opts: { apply: boolean; tenants: string[] }) {
  const rows: ImportedRow[] = await withCrossTenantAccess(() => db.conversation.findMany({
    where: { origin: "HISTORICAL_IMPORT", ...(opts.tenants.length ? { tenantId: { in: opts.tenants } } : {}) },
    select: { id: true, tenantId: true, lastMessageAt: true, closedAt: true },
  }));
  const byTenant = new Map<string, ImportedRow[]>();
  for (const r of rows) byTenant.set(r.tenantId, [...(byTenant.get(r.tenantId) ?? []), r]);

  const report: Record<string, Record<Verdict | "written", number>> = {};
  for (const [tenantId, list] of byTenant) {
    const latest = await latestPerConversation(tenantId, list.map((r) => r.id));
    const counts = { date: 0, already_dated: 0, no_messages: 0, written: 0 };
    for (const r of list) {
      const at = latest.get(r.id) ?? null;
      const v = planRow(r, at);
      counts[v] += 1;
      if (v !== "date" || !opts.apply) continue;
      const res = await db.conversation.updateMany({
        where: { id: r.id, tenantId, origin: "HISTORICAL_IMPORT" },
        data: { lastMessageAt: at, closedAt: at },
      });
      counts.written += res.count;
    }
    report[tenantId] = counts;
  }
  return report;
}

if (require.main === module) {
  const opts = parseArgs(process.argv.slice(2));
  withHistoricalRecords(() => run(opts))
    .then((report) => {
      console.log(JSON.stringify({ mode: opts.apply ? "apply" : "dry-run", workspaces: report }, null, 2));
      process.exit(0);
    })
    .catch((err) => {
      console.error("[date-imported-conversations] failed:", err?.message ?? err);
      process.exit(1);
    });
}
