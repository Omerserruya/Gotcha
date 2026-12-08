/**
 * A provider whose quota is used up is not asked again for an hour (2026-11-30, prod, GOTCHA: 184 airtable
 * list_records answered 429 PUBLIC_API_BILLING_LIMIT_EXCEEDED in a day).
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
const P = vi.hoisted(() => ({ update: vi.fn(async () => ({})), updateMany: vi.fn(async () => ({ count: 1 })) }));
vi.mock("@chatcenter/shared", async (orig) => ({ ...((await orig()) as any), prisma: { tenantIntegration: { update: P.update, updateMany: P.updateMany } } }));
import { quotaExhausted, pauseForQuota, quotaPausedFor, QUOTA_PAUSE_MS, __resetRateLimits, noteQuotaLimit, clearQuotaLimit, __resetQuotaNotes } from "../services/connectors/integration-framework";
import { splitErrorCode } from "../lib/error-code";

beforeEach(() => { __resetRateLimits(); __resetQuotaNotes(); P.update.mockClear(); P.updateMany.mockClear(); });

describe("★ quota exhausted: paused, not retried", () => {
  it("the quota and billing-limit answers; a plain rate limit is not one", () => {
    expect(quotaExhausted('airtable_429: {"errors":[{"error":"PUBLIC_API_BILLING_LIMIT_EXCEEDED"}]}')).toBe(true);
    expect(quotaExhausted("openai_429: insufficient_quota")).toBe(true);
    expect(quotaExhausted("hubspot_429: You have reached your daily usage limit exceeded")).toBe(true);
    expect(quotaExhausted("airtable_429: RATE_LIMIT_REACHED")).toBe(false);
    expect(quotaExhausted("woocommerce_404: product_not_found")).toBe(false);
  });
  it("paused for an hour per tenant and provider, then free again", () => {
    const t0 = Date.parse("2026-11-30T08:00:00Z");
    pauseForQuota("t1", "airtable", t0);
    expect(quotaPausedFor("t1", "airtable", t0 + 1000)).toBe(QUOTA_PAUSE_MS - 1000);
    expect(quotaPausedFor("t2", "airtable", t0 + 1000)).toBe(0);
    expect(quotaPausedFor("t1", "hubspot", t0 + 1000)).toBe(0);
    expect(quotaPausedFor("t1", "airtable", t0 + QUOTA_PAUSE_MS + 1)).toBe(0);
  });
});

describe("★ a used-up quota is visible to the owner (2026-11-30, Omer: alert on Home and on the card)", () => {
  it("noted once with the QUOTA_EXCEEDED code and when; the status is left as it is", async () => {
    await noteQuotaLimit("ti1");
    await noteQuotaLimit("ti1");
    expect(P.update).toHaveBeenCalledTimes(1);
    const data: any = (P.update.mock.calls[0] as any)[0].data;
    expect(splitErrorCode(data.lastError).lastErrorCode).toBe("QUOTA_EXCEEDED");
    expect(data.lastTestedAt).toBeInstanceOf(Date);
    expect(data.status).toBeUndefined();
  });
  it("a successful call clears only a quota note; after a restart one clear, then only when flagged", async () => {
    await clearQuotaLimit("ti2", "t2");
    await clearQuotaLimit("ti2", "t2");
    expect(P.updateMany).toHaveBeenCalledTimes(1);
    expect((P.updateMany.mock.calls[0] as any)[0].where).toEqual({ id: "ti2", tenantId: "t2", lastError: { startsWith: "[QUOTA_EXCEEDED]" } });
    await noteQuotaLimit("ti2");
    await clearQuotaLimit("ti2", "t2");
    expect(P.updateMany).toHaveBeenCalledTimes(2);
  });
});
