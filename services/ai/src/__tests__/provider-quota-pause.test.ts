/**
 * A provider whose quota is used up is not asked again for an hour (2026-11-30, prod, GOTCHA: 184 airtable
 * list_records answered 429 PUBLIC_API_BILLING_LIMIT_EXCEEDED in a day).
 */
import { describe, it, expect, beforeEach } from "vitest";
import { quotaExhausted, pauseForQuota, quotaPausedFor, QUOTA_PAUSE_MS, __resetRateLimits } from "../services/connectors/integration-framework";

beforeEach(() => __resetRateLimits());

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
