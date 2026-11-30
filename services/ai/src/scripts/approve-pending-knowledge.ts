/**
 * The import's knowledge that has no conflict goes in; only real conflicts stay for the owner (2026-11-30, Omer: "אם
 * אין סתירות בייבוא ויחסית בטוח, הייתי כבר מזין"). For the candidates already PENDING from imports that ran before the
 * rule, through the same path as the import's own step (autoApproveImport -> approveOne: a knowledge document, the
 * duplicate check, the embedding, the audit, decidedBy "auto"; a person can undo it like any approval).
 *
 *   npx tsx src/scripts/approve-pending-knowledge.ts --all                     dry run: counts per tenant, writes nothing
 *   npx tsx src/scripts/approve-pending-knowledge.ts --tenant <id>             dry run for one tenant
 *   npx tsx src/scripts/approve-pending-knowledge.ts --all --write             approve everywhere (WRITES); prints the run id
 *   npx tsx src/scripts/approve-pending-knowledge.ts --undo <runId> [--write]  undo that run (dry unless --write)
 *
 * Safe to run again: only PENDING candidates are read, so a second run approves only what is new (an import that
 * landed since). Every approval's audit row carries the run id; --undo puts that run's candidates back to PENDING
 * and removes the documents it created (rows and vectors). A candidate a person decided since is never touched.
 * The console prints counts only: pending, eligible, approved, why each held one stays. On prod only on Omer's word.
 */
import { prisma, withCrossTenantAccess } from "@chatcenter/shared";
import { initAIService } from "../services/ai.service";
import { autoApproveImport, undoApprovalRun } from "../services/historical-intelligence/approve";
import { deleteByDocumentId } from "../services/qdrant.service";

export function parseApprovePendingArgs(argv: string[]): { tenant: string | null; all: boolean; write: boolean; undo: string | null } {
  const i = argv.indexOf("--tenant");
  const tenant = i >= 0 ? String(argv[i + 1] ?? "").trim() || null : null;
  const u = argv.indexOf("--undo");
  const undo = u >= 0 ? String(argv[u + 1] ?? "").trim() || null : null;
  const all = argv.includes("--all");
  if (u >= 0 && !undo) throw new Error("--undo needs the run id");
  if (!tenant && !all && !undo) throw new Error("usage: approve-pending-knowledge.ts --tenant <id> | --all [--write] | --undo <runId> [--write]");
  if (tenant && all) throw new Error("--tenant and --all together: choose one");
  return { tenant, all, write: argv.includes("--write"), undo };
}

/** The held reasons in the owner's words: a conflict, live data, or not safe to learn without a person. */
export function heldSummary(held: Record<string, number>): { conflict: number; live_data: number; unsafe: number } {
  return {
    conflict: (held.conflict ?? 0) + (held.document_conflict ?? 0),
    live_data: held.live_data ?? 0,
    // No person's line behind it (a bot's answer), or the curation did not keep it.
    unsafe: (held.not_human ?? 0) + (held.not_curated ?? 0),
  };
}

async function main(): Promise<void> {
  const a = parseApprovePendingArgs(process.argv.slice(2));
  initAIService({
    apiKey: process.env.OPENAI_API_KEY!,
    baseURL: process.env.OPENAI_BASE_URL || undefined,
    defaultModel: process.env.OPENAI_DEFAULT_MODEL || undefined,
    defaultEmbeddingModel: process.env.EMBEDDING_MODEL || undefined,
  });
  if (a.undo) {
    const r = await withCrossTenantAccess(() => undoApprovalRun(a.undo!, { tenantId: a.tenant ?? undefined, dryRun: !a.write, deleteVectors: deleteByDocumentId }));
    for (const [tenantId, t] of Object.entries(r.tenants)) console.log(`[approve-pending] undo run=${r.runId} tenant=${tenantId} ${a.write ? "WRITE" : "dry"} ${JSON.stringify(t)}`);
    console.log(`[approve-pending] undo run=${r.runId} tenants=${Object.keys(r.tenants).length} ${a.write ? "written" : "dry run, nothing written"}`);
    return;
  }
  const runId = `backfill-${new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}`;
  const imports = await withCrossTenantAccess(() => prisma.historicalImport.findMany({
    where: { ...(a.tenant ? { tenantId: a.tenant } : {}), candidates: { some: { status: "PENDING" } } },
    select: { id: true, tenantId: true },
    orderBy: { createdAt: "asc" },
  }));
  const perTenant = new Map<string, { pending: number; eligible: number; approved: number; duplicates: number; held: Record<string, number>; skipped: Record<string, number> }>();
  for (const imp of imports as Array<{ id: string; tenantId: string }>) {
    const r = await autoApproveImport({ tenantId: imp.tenantId, importId: imp.id, dryRun: !a.write, force: true, runId, countDuplicates: !a.write });
    const t = perTenant.get(imp.tenantId) ?? { pending: 0, eligible: 0, approved: 0, duplicates: 0, held: {}, skipped: {} };
    t.pending += r.pending; t.eligible += r.eligible; t.approved += r.approved; t.duplicates += r.duplicates;
    for (const [k, v] of Object.entries(r.held)) t.held[k] = (t.held[k] ?? 0) + v;
    for (const [k, v] of Object.entries(r.skipped)) t.skipped[k] = (t.skipped[k] ?? 0) + v;
    perTenant.set(imp.tenantId, t);
  }
  for (const [tenantId, t] of perTenant) {
    const h = heldSummary(t.held);
    // Dry: "to_approve" is what a write would approve, less the duplicates it would mark already covered.
    const line = a.write
      ? { approved: t.approved, duplicates: t.duplicates, skipped_conflict: h.conflict, skipped_live_data: h.live_data, skipped_unsafe: h.unsafe, failed: t.skipped, pending_before: t.pending }
      : { to_approve: t.eligible - t.duplicates, duplicates: t.duplicates, skipped_conflict: h.conflict, skipped_live_data: h.live_data, skipped_unsafe: h.unsafe, pending: t.pending };
    console.log(`[approve-pending] tenant=${tenantId} ${a.write ? `WRITE run=${runId}` : "dry"} ${JSON.stringify(line)} held=${JSON.stringify(t.held)}`);
  }
  console.log(`[approve-pending] imports=${imports.length} tenants=${perTenant.size} ${a.write ? `written run=${runId} (undo: --undo ${runId} --write)` : "dry run, nothing written"}`);
}

if (require.main === module) {
  main().then(() => process.exit(0)).catch((err) => { console.error("[approve-pending] failed:", err?.message ?? err); process.exit(1); });
}
