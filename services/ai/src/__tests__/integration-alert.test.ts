/** The integration bell (2026-12-15): once per connection and kind, when it starts; latched by an audit row. */
import { describe, it, expect, vi, beforeEach } from "vitest";
const emitted = vi.hoisted(() => [] as any[]);
vi.mock("../services/notifications-emit", () => ({ tryEmit: (e: any) => emitted.push(e) }));
vi.mock("@chatcenter/shared", () => ({ prisma: {} }));
import { alertIntegration, checkFailing, LATCH_MS, __resetIntegrationAlerts } from "../services/connectors/integration-alert";

const NOW = new Date("2026-12-15T10:00:00Z").getTime();
function db(o: { status?: string; audits?: any[]; alerts?: any[] } = {}) {
  const alerts: any[] = [...(o.alerts ?? [])];
  const row = { id: "ti1", tenantId: "t1", status: o.status ?? "CONNECTED", lastError: null, lastTestedAt: null, updatedAt: new Date(NOW - 86_400_000), integration: { slug: "airtable", name: "Airtable" } };
  return {
    alerts,
    tenantIntegration: { findUnique: vi.fn(async () => row), findMany: vi.fn(async () => [row]) },
    auditLog: {
      findFirst: vi.fn(async ({ where }: any) => alerts.find((a) => a.metadata.kind === where.metadata.equals && a.createdAt >= where.createdAt.gte) ?? null),
      create: vi.fn(async ({ data }: any) => { alerts.push({ ...data, createdAt: new Date(NOW) }); return data; }),
      findMany: vi.fn(async () => o.audits ?? []),
    },
  };
}
beforeEach(() => { emitted.length = 0; __resetIntegrationAlerts(); });

describe("integration alert", () => {
  it("rings once per kind, with the slug, name and kind; another kind rings too", async () => {
    const d = db();
    expect(await alertIntegration("ti1", "quota", d, () => NOW)).toBe(true);
    expect(await alertIntegration("ti1", "quota", d, () => NOW + 60_000)).toBe(false);
    expect(await alertIntegration("ti1", "auth", d, () => NOW)).toBe(true);
    expect(emitted.map((e) => [e.type, e.data.kind, e.data.slug, e.data.name])).toEqual([["integration.alert", "quota", "airtable", "Airtable"], ["integration.alert", "auth", "airtable", "Airtable"]]);
  });
  it("after the latch window it can ring again; a disconnected row never rings", async () => {
    const d = db({ alerts: [{ metadata: { kind: "quota" }, createdAt: new Date(NOW - LATCH_MS - 1) }] });
    expect(await alertIntegration("ti1", "quota", d, () => NOW)).toBe(true);
    expect(await alertIntegration("ti1", "quota", db({ status: "DISCONNECTED" }), () => NOW)).toBe(false);
  });
  it("failing: rings when the health rule says so, checked at most every 5 minutes", async () => {
    const errs = [1, 2, 3, 4, 5].map((m) => ({ action: "adapter.err.airtable.list_records", createdAt: new Date(NOW - m * 60_000), metadata: { failure: "errored" } }));
    const d = db({ audits: errs });
    expect(await checkFailing("t1", "airtable", d, () => NOW)).toBe(true);
    expect(emitted[0].data.kind).toBe("failing");
    expect(await checkFailing("t1", "airtable", d, () => NOW + 60_000)).toBe(false);
    expect(d.tenantIntegration.findMany).toHaveBeenCalledTimes(1);
  });
  it("four errors are not failing", async () => {
    const errs = [1, 2, 3, 4].map((m) => ({ action: "adapter.err.airtable.list_records", createdAt: new Date(NOW - m * 60_000), metadata: { failure: "errored" } }));
    expect(await checkFailing("t1", "airtable", db({ audits: errs }), () => NOW)).toBe(false);
    expect(emitted).toEqual([]);
  });
  it("never throws", async () => {
    expect(await alertIntegration("ti1", "auth", { tenantIntegration: { findUnique: async () => { throw new Error("db down"); } } }, () => NOW)).toBe(false);
  });
});
