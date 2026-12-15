/** GET /api/integrations/health's rules (2026-12-15, contract with Frontend). */
import { describe, it, expect } from "vitest";
import { computeIntegrationHealth, auditSlug, HEALTH_WINDOW_HOURS } from "../services/connectors/integration-health";

const now = new Date("2026-12-15T10:00:00Z");
const ago = (min: number) => new Date(now.getTime() - min * 60_000);
const conn = (o: Partial<any> = {}) => ({ id: "ti1", status: "CONNECTED", lastError: null, lastTestedAt: null, updatedAt: ago(10_000), slug: "airtable", name: "Airtable", ...o });
const err = (min: number, slug = "airtable", failure = "errored") => ({ action: `adapter.err.${slug}.list_records`, createdAt: ago(min), failure });
const ok = (min: number, slug = "airtable") => ({ action: `adapter.ok.${slug}.list_records`, createdAt: ago(min) });

describe("integration health", () => {
  it("parses the provider from the audit action", () => {
    expect(auditSlug("adapter.err.airtable.list_records")).toEqual({ slug: "airtable", ok: false });
    expect(auditSlug("adapter.ok.shopify.get_order")).toEqual({ slug: "shopify", ok: true });
    expect(auditSlug("ai.team_question")).toBeNull();
  });

  it("quota: listed while the code is stored, with the window's errored count", () => {
    const items = computeIntegrationHealth([conn({ lastError: "[QUOTA_EXCEEDED] The plan's limit is used up.", lastTestedAt: ago(120) })], [err(100), err(50), err(30, "airtable", "refused")], now);
    expect(items).toEqual([{ key: "integration:ti1", slug: "airtable", name: "Airtable", kind: "quota", since: ago(120).toISOString(), lastAt: ago(50).toISOString(), failures: 2, windowHours: HEALTH_WINDOW_HOURS }]);
  });

  it("auth: status ERROR wins over a stored quota code", () => {
    const items = computeIntegrationHealth([conn({ status: "ERROR", lastError: "[QUOTA_EXCEEDED] x", lastTestedAt: ago(30) })], [], now);
    expect(items[0]!.kind).toBe("auth");
  });

  it("failing: 5 errored and at least half of the calls; refused never counts", () => {
    const five = [1, 2, 3, 4, 5].map((m) => err(m * 10));
    expect(computeIntegrationHealth([conn()], [...five, ok(5), ok(6)], now)[0]).toMatchObject({ kind: "failing", failures: 5, since: ago(50).toISOString(), lastAt: ago(10).toISOString() });
    expect(computeIntegrationHealth([conn()], [...five, ...[1, 2, 3, 4, 5, 6].map((m) => ok(m))], now)).toEqual([]);
    expect(computeIntegrationHealth([conn()], [1, 2, 3, 4, 5].map((m) => err(m, "airtable", "refused")), now)).toEqual([]);
    expect(computeIntegrationHealth([conn()], [1, 2, 3, 4].map((m) => err(m)), now)).toEqual([]);
  });

  it("failing: only inside the window, and cleared by a later successful test", () => {
    const old = [1, 2, 3, 4, 5].map((m) => err(HEALTH_WINDOW_HOURS * 60 + m));
    expect(computeIntegrationHealth([conn()], old, now)).toEqual([]);
    const recent = [10, 20, 30, 40, 50].map((m) => err(m));
    expect(computeIntegrationHealth([conn({ lastTestedAt: ago(5) })], recent, now)).toEqual([]);
  });

  it("a disconnected row is never listed, and another provider's failures are not this one's", () => {
    expect(computeIntegrationHealth([conn({ status: "DISCONNECTED", lastError: "[QUOTA_EXCEEDED] x" })], [], now)).toEqual([]);
    expect(computeIntegrationHealth([conn()], [1, 2, 3, 4, 5].map((m) => err(m, "shopify")), now)).toEqual([]);
  });

  it("worst first", () => {
    const items = computeIntegrationHealth([
      conn({ id: "a" }),
      conn({ id: "b", slug: "shopify", name: "Shopify", status: "ERROR" }),
      conn({ id: "c", slug: "monday", name: "Monday", lastError: "[QUOTA_EXCEEDED] x" }),
    ], [1, 2, 3, 4, 5].map((m) => err(m)), now);
    expect(items.map((i) => i.kind)).toEqual(["auth", "quota", "failing"]);
  });
});
