/**
 * GET /api/integrations/health (2026-12-15, contract agreed with Frontend for the Home alert). The trigger: a tenant's
 * Airtable answered a billing limit 109 times in 14 days and nobody saw it.
 *
 * One item per connection that needs the owner, worst first: auth (status ERROR) > quota (lastError carries
 * QUOTA_EXCEEDED, cleared by the next success) > failing (>= 5 errored calls in the window and at least half of its
 * calls). Refused calls (HITL, rate limit, the quota pause) never count. A DISCONNECTED row is never listed. A
 * successful test after the last failure clears "failing".
 */
export const HEALTH_WINDOW_HOURS = 6;
export const FAILING_MIN = 5;

export interface HealthConnection {
  id: string;
  status: string;
  lastError: string | null;
  lastTestedAt: Date | null;
  updatedAt: Date;
  slug: string;
  name: string;
}
export interface HealthAudit {
  action: string; // adapter.ok.<slug>.<tool> | adapter.err.<slug>.<tool>
  createdAt: Date;
  failure?: string | null;
}
export interface HealthItem {
  key: string;
  slug: string;
  name: string;
  kind: "quota" | "auth" | "failing";
  since: string;
  lastAt: string;
  failures: number;
  windowHours: number;
}

/** The provider slug of an adapter audit action, or null. */
export function auditSlug(action: string): { slug: string; ok: boolean } | null {
  const m = /^adapter\.(ok|err)\.([a-z0-9_-]+)\./i.exec(action);
  return m ? { slug: m[2]!.toLowerCase(), ok: m[1] === "ok" } : null;
}

export function computeIntegrationHealth(rows: HealthConnection[], audits: HealthAudit[], now: Date = new Date()): HealthItem[] {
  const from = now.getTime() - HEALTH_WINDOW_HOURS * 3600_000;
  const per = new Map<string, { ok: number; errored: number; first: Date | null; last: Date | null }>();
  for (const a of audits) {
    if (a.createdAt.getTime() < from) continue;
    const s = auditSlug(a.action);
    if (!s) continue;
    const e = per.get(s.slug) ?? { ok: 0, errored: 0, first: null, last: null };
    if (s.ok) e.ok++;
    else if (a.failure === "errored") {
      e.errored++;
      if (!e.first || a.createdAt < e.first) e.first = a.createdAt;
      if (!e.last || a.createdAt > e.last) e.last = a.createdAt;
    }
    per.set(s.slug, e);
  }
  const items: HealthItem[] = [];
  const rank = { auth: 0, quota: 1, failing: 2 } as const;
  for (const r of rows) {
    if (r.status === "DISCONNECTED") continue;
    const c = per.get(r.slug.toLowerCase()) ?? { ok: 0, errored: 0, first: null, last: null };
    const seen = r.lastTestedAt ?? r.updatedAt;
    const base = { key: `integration:${r.id}`, slug: r.slug, name: r.name, failures: c.errored, windowHours: HEALTH_WINDOW_HOURS };
    if (r.status === "ERROR") {
      items.push({ ...base, kind: "auth", since: seen.toISOString(), lastAt: (c.last && c.last > seen ? c.last : seen).toISOString() });
      continue;
    }
    if (String(r.lastError ?? "").startsWith("[QUOTA_EXCEEDED]")) {
      items.push({ ...base, kind: "quota", since: seen.toISOString(), lastAt: (c.last && c.last > seen ? c.last : seen).toISOString() });
      continue;
    }
    const testedSince = r.lastTestedAt && c.last && r.lastTestedAt > c.last && !r.lastError;
    if (c.errored >= FAILING_MIN && c.errored * 2 >= c.ok + c.errored && !testedSince) {
      items.push({ ...base, kind: "failing", since: c.first!.toISOString(), lastAt: c.last!.toISOString() });
    }
  }
  return items.sort((a, b) => rank[a.kind] - rank[b.kind] || b.lastAt.localeCompare(a.lastAt));
}
