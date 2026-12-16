/**
 * The bell when a connection starts needing the owner (2026-12-15, Supervisor approved; contract with Frontend):
 * once when it enters auth (status ERROR), quota (QUOTA_EXCEEDED stored) or failing (the health rule). Emitted where
 * the transition is seen: setConnectionStatus, noteQuotaLimit, and after an errored adapter call. Event
 * "integration.alert" with { tenantIntegrationId, slug, name, kind }; the notifications service sends it in-app to
 * the admins. Latched by an audit row per connection and kind for LATCH_MS, so a flapping connection rings once.
 * Never throws: a failed alert is logged, never the call's problem.
 */
import { prisma } from "@chatcenter/shared";
import { tryEmit } from "../notifications-emit";
import { computeIntegrationHealth, HEALTH_WINDOW_HOURS } from "./integration-health";

export type IntegrationAlertKind = "auth" | "quota" | "failing";
export const LATCH_MS = 24 * 3600_000;
const FAILING_CHECK_GAP_MS = 5 * 60_000;
const lastFailingCheck = new Map<string, number>();
export function __resetIntegrationAlerts() { lastFailingCheck.clear(); }

export async function alertIntegration(tenantIntegrationId: string, kind: IntegrationAlertKind, db: any = prisma, now: () => number = Date.now): Promise<boolean> {
  try {
    const row = await db.tenantIntegration.findUnique({
      where: { id: tenantIntegrationId },
      select: { id: true, tenantId: true, status: true, integration: { select: { slug: true, name: true } } },
    });
    if (!row || row.status === "DISCONNECTED") return false;
    const since = new Date(now() - LATCH_MS);
    const prior = await db.auditLog.findFirst({
      where: { tenantId: row.tenantId, action: "integration.alert", targetType: "tenant_integration", targetId: row.id, createdAt: { gte: since }, metadata: { path: ["kind"], equals: kind } },
      select: { id: true },
    });
    if (prior) return false;
    const slug = String(row.integration?.slug ?? "");
    const name = String(row.integration?.name ?? slug);
    await db.auditLog.create({
      data: { tenantId: row.tenantId, actorType: "system", action: "integration.alert", targetType: "tenant_integration", targetId: row.id, metadata: { kind, slug } },
    });
    tryEmit({ type: "integration.alert", tenantId: row.tenantId, data: { tenantIntegrationId: row.id, slug, name, displayName: name, kind } });
    return true;
  } catch (e: any) {
    console.warn(`[integration-alert] ${kind} alert failed for ${tenantIntegrationId}: ${e?.message ?? e}`);
    return false;
  }
}

/** After an errored adapter call: does this connection now meet the "failing" rule? At most once per 5 minutes per connection. */
export async function checkFailing(tenantId: string, slug: string, db: any = prisma, now: () => number = Date.now): Promise<boolean> {
  const key = `${tenantId}:${slug}`;
  const t = now();
  if (t - (lastFailingCheck.get(key) ?? 0) < FAILING_CHECK_GAP_MS) return false;
  lastFailingCheck.set(key, t);
  try {
    const rows = await db.tenantIntegration.findMany({
      where: { tenantId, status: { not: "DISCONNECTED" }, integration: { slug } },
      select: { id: true, status: true, lastError: true, lastTestedAt: true, updatedAt: true, integration: { select: { slug: true, name: true } } },
    });
    if (!rows.length) return false;
    const audits = await db.auditLog.findMany({
      where: { tenantId, createdAt: { gte: new Date(t - HEALTH_WINDOW_HOURS * 3600_000) }, action: { startsWith: `adapter.` , contains: `.${slug}.` } },
      select: { action: true, createdAt: true, metadata: true },
      orderBy: { createdAt: "desc" },
      take: 2000,
    });
    const items = computeIntegrationHealth(
      rows.map((r: any) => ({ id: r.id, status: String(r.status), lastError: r.lastError, lastTestedAt: r.lastTestedAt, updatedAt: r.updatedAt, slug: r.integration?.slug ?? slug, name: r.integration?.name ?? slug })),
      audits.map((a: any) => ({ action: a.action, createdAt: a.createdAt, failure: (a.metadata as any)?.failure ?? null })),
      new Date(t),
    );
    let rang = false;
    for (const it of items) if (it.kind === "failing") rang = (await alertIntegration(it.key.replace(/^integration:/, ""), "failing", db, now)) || rang;
    return rang;
  } catch (e: any) {
    console.warn(`[integration-alert] failing check failed for ${key}: ${e?.message ?? e}`);
    return false;
  }
}
