/**
 * The "[reaction message]" / "[revoke message]" placeholder rows (support gap 5, 2026-12-09; Omer approved the
 * backfill). Before 26c241e74 a WhatsApp reaction or delete was stored as its own text row.
 *
 * What each row gets:
 *   - a row that names its target (metadata.messageEvent, written by the thin line since 2026-12-08) whose target is
 *     stored: the event is applied with the live code (applyMessageEvent: a reaction moves onto the target; a revoke
 *     marks the target AND erases its content), and the placeholder is removed;
 *   - a row that names no target: removed only. Rows stored before the fix recorded nothing of their target (prod
 *     2026-12-09: 246 rows, metadata null, no reply columns, and no raw webhook is kept), so there is nothing to move
 *     or erase. Nothing is guessed: a guessed target could erase the wrong message.
 *   - a row naming a target that is still not stored: kept (the target may arrive; the live code applies later events).
 *
 * Every removed row is recorded per workspace in TenantSetting "messages:backfill:event-placeholders" (ids, kind,
 * conversation, direction, time; no customer text: the body is the placeholder itself), so the report can be audited.
 *
 * Only the scan across workspaces runs in withCrossTenantAccess (the tenant guard refuses a where without tenantId);
 * every read and write after it names its tenant.
 *
 * Run inside the incoming-worker container (the uploads volume is there, so an erased revoke's stored file goes too).
 * The image has no scripts/ folder: copy the file to /app/services/incoming-worker/scripts first.
 *   /app/node_modules/.bin/tsx scripts/backfill-message-event-placeholders.ts            # dry run: counts per workspace
 *   /app/node_modules/.bin/tsx scripts/backfill-message-event-placeholders.ts --apply    # write
 */
import { prisma, withCrossTenantAccess } from "@chatcenter/shared";
import { applyMessageEvent } from "../src/services/message-event.service";

const RECORD_KEY = "messages:backfill:event-placeholders";
const PLACEHOLDERS: Record<string, "reaction" | "revoke"> = { "[reaction message]": "reaction", "[revoke message]": "revoke" };
const db = prisma as any;

type Plan = "apply_then_remove" | "remove" | "keep_target_missing";
interface Row { id: string; tenantId: string; conversationId: string | null; direction: "INBOUND" | "OUTBOUND"; body: string; createdAt: Date; metadata: any }

export function eventOf(row: Row): { kind: "reaction"; targetExternalId: string; emoji: string } | { kind: "revoke"; targetExternalId: string } | null {
  const e = row.metadata && typeof row.metadata === "object" ? row.metadata.messageEvent : null;
  if (!e || typeof e.targetExternalId !== "string" || !e.targetExternalId) return null;
  if (e.kind === "revoke") return { kind: "revoke", targetExternalId: e.targetExternalId };
  if (e.kind === "reaction") return { kind: "reaction", targetExternalId: e.targetExternalId, emoji: typeof e.emoji === "string" ? e.emoji : "" };
  return null;
}

async function main(write: boolean) {
  const rows: Row[] = await withCrossTenantAccess(() => db.message.findMany({
    where: { body: { in: Object.keys(PLACEHOLDERS) } },
    select: { id: true, tenantId: true, conversationId: true, direction: true, body: true, createdAt: true, metadata: true },
    orderBy: { createdAt: "asc" },
  }));
  const perTenant = new Map<string, Record<string, number>>();
  const bump = (t: string, k: string) => { const m = perTenant.get(t) ?? {}; m[k] = (m[k] ?? 0) + 1; perTenant.set(t, m); };
  const removed = new Map<string, Array<Record<string, unknown>>>();

  for (const r of rows) {
    const kind = PLACEHOLDERS[r.body]!;
    const event = eventOf(r);
    let plan: Plan = "remove";
    if (event) {
      const target = await db.message.findFirst({ where: { tenantId: r.tenantId, externalMessageId: event.targetExternalId }, select: { id: true } });
      plan = target ? "apply_then_remove" : "keep_target_missing";
    }
    bump(r.tenantId, `${kind}:${plan}`);
    if (!write || plan === "keep_target_missing") continue;
    if (plan === "apply_then_remove") {
      const ok = await applyMessageEvent(
        { tenantId: r.tenantId, event: event!, direction: r.direction, at: r.createdAt.toISOString() },
        { db, publish: (async () => undefined) as any },
      );
      if (!ok) { bump(r.tenantId, `${kind}:apply_failed_kept`); continue; }
    }
    await db.message.deleteMany({ where: { id: r.id, tenantId: r.tenantId, body: r.body } });
    const list = removed.get(r.tenantId) ?? [];
    list.push({ id: r.id, kind, plan, conversationId: r.conversationId, direction: r.direction, at: r.createdAt.toISOString() });
    removed.set(r.tenantId, list);
  }

  for (const [tenantId, list] of removed) {
    const prior = await db.tenantSetting.findFirst({ where: { tenantId, key: RECORD_KEY }, select: { value: true } });
    const value = { at: new Date().toISOString(), rows: [...(((prior?.value as any)?.rows ?? []) as unknown[]), ...list] };
    await db.tenantSetting.upsert({
      where: { tenantId_key: { tenantId, key: RECORD_KEY } },
      create: { tenantId, key: RECORD_KEY, value, updatedBy: "script" },
      update: { value, updatedBy: "script" },
    });
  }

  console.log(`[event-placeholders] rows=${rows.length} apply=${write}`);
  for (const [tenantId, counts] of perTenant) console.log(`  ${tenantId} ${JSON.stringify(counts)}`);
}

if (require.main === module) {
  main(process.argv.includes("--apply"))
    .then(() => process.exit(0))
    .catch((err) => { console.error(`[event-placeholders] failed: ${err?.message ?? err}`); process.exit(1); });
}
