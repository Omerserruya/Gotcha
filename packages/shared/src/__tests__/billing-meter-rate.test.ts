/**
 * The billing meter rate is pinned (Omer, 2026-12-14): the platform moved to gpt-6-luna, and customers' AI Units keep
 * burning at today's rate. Same tokens in, same Units out, for every model with no billable_models row.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({ models: [] as any[], units: null as any }));
vi.mock("../lib/prisma", () => ({
  prisma: {
    billableModel: { findMany: vi.fn(async () => h.models) },
    unitPricingConfig: { findFirst: vi.fn(async () => h.units) },
  },
}));

import { BILLING_METER_RATE, FALLBACK_MODEL_PRICING, FALLBACK_UNIT_PRICING, loadModelPricing, loadUnitPricing, priceUsage, invalidatePricingCache } from "../lib/billing/pricing";
import { AI_MODEL_PRICING } from "../lib/ai-usage";

beforeEach(() => { h.models = []; h.units = null; invalidatePricingCache(); });

describe("★ the billing meter rate", () => {
  it("is today's rate, exactly", () => {
    expect(BILLING_METER_RATE).toMatchObject({ inputCostPer1M: 0.25, outputCostPer1M: 2.0, cachedInputCostPer1M: 0.025, categoryMultiplier: 1 });
    expect(FALLBACK_UNIT_PRICING).toEqual({ unitCostBasisUsd: 0.006, marginFactor: 1 });
    const { model: _a, ...meter } = BILLING_METER_RATE;
    const { model: _b, ...legacy } = FALLBACK_MODEL_PRICING;
    expect(legacy).toEqual(meter);
    expect(FALLBACK_MODEL_PRICING.model).toBe("__fallback__");
  });

  it("★ gpt-6-luna (no row) is metered at it, not at its cost: 10k tokens at 80/20 = 1 Unit, as on gpt-5-mini", async () => {
    const unit = await loadUnitPricing();
    for (const model of ["gpt-6-luna", "gpt-5-mini", "some-new-model", null]) {
      const p = await loadModelPricing(model);
      expect(p).toMatchObject({ inputCostPer1M: 0.25, outputCostPer1M: 2.0, cachedInputCostPer1M: 0.025, categoryMultiplier: 1 });
      const r = priceUsage(p, unit, 8000, 2000);
      expect(r.providerCostUsd).toBeCloseTo(0.006, 10);
      expect(r.unitsConsumed).toBeCloseTo(1, 10);
    }
    const cached = priceUsage(await loadModelPricing("gpt-6-luna"), unit, 8000, 2000, 4000);
    expect(cached.unitsConsumed).toBeCloseTo((4000 * 0.25 + 4000 * 0.025 + 2000 * 2.0) / 1e6 / 0.006, 10);
    // The model's own cost is different and is never what the meter reads.
    expect(AI_MODEL_PRICING["gpt-6-luna"]!.prompt).not.toBe(BILLING_METER_RATE.inputCostPer1M);
  });

  it("a billable_models row still decides for its model (a commercial choice, not this code's)", async () => {
    h.models = [{ model: "gpt-6-luna", inputCostPer1M: 1, outputCostPer1M: 4, cachedInputCostPer1M: null, categoryMultiplier: 2, effectiveFrom: new Date(0) }];
    expect(await loadModelPricing("gpt-6-luna")).toMatchObject({ inputCostPer1M: 1, outputCostPer1M: 4, categoryMultiplier: 2 });
    expect(await loadModelPricing("gpt-5-mini")).toMatchObject({ inputCostPer1M: 0.25, outputCostPer1M: 2.0 });
  });
});
