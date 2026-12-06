/**
 * The console's labels (Omer 2026-12-06, rate 5): GET /admin/pricing/provisioning/plans gives each chat option its
 * figures, and POST /admin/pricing/provisioning/quote gives the monthly and daily figure, counting a credits override.
 * The same five figures as the public pricing page.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const state = vi.hoisted(() => ({ rate: 5 }));

const opt = (key: string, daily: number, add: number, price: string, isDefault = false) => ({
  id: `vo-${key}`, key, channel: "CHAT", dailyVolume: daily, monthlyVolume: daily * 25, businessDaysPerMonth: 25,
  creditsPerUnit: "8.0000", additionalCredits: add, additionalPrice: price, currency: "USD", isDefault,
  enabled: true, sortOrder: daily, activeFrom: null, activeTo: null,
});
const PLAN = vi.hoisted(() => ({ value: null as any }));
const estimationRow = () => ({ id: "e1", scope: "GLOBAL", version: 2, active: true, chatCreditsPerEstimatedConversation: state.rate, voiceCreditsPerEstimatedCall: 20, businessDaysPerMonth: 25 });

// estimation.ts and currency.ts read prisma from the shared package's own module (see public-pricing.test.ts).
vi.mock("../../../../packages/shared/src/lib/prisma", () => ({
  prisma: {
    publicEstimationConfig: { findFirst: async ({ where }: any) => (where?.scope && where.scope !== "GLOBAL" ? null : estimationRow()) },
    pricingCurrencyConfig: { findFirst: async () => null },
    fxRateSnapshot: { findFirst: async () => null, upsert: async () => ({}) },
    taxRate: { findFirst: async () => ({ countryCode: "IL", percent: "18.00", label: "VAT", active: true, updatedAt: new Date(0) }) },
  },
  withCrossTenantAccess: (fn: any) => fn(),
  crossTenantMiddleware: {},
  withHistoricalRecords: (fn: any) => fn(),
}));

vi.mock("@chatcenter/shared", async () => {
  const actual: any = await vi.importActual("@chatcenter/shared");
  const pass = (_req: any, _res: any, next: any) => next();
  return {
    ...actual,
    authenticate: pass,
    requirePlatformPermission: () => pass,
    writeAudit: async () => {},
    prisma: {
      plan: { findMany: async () => [PLAN.value], findFirst: async () => PLAN.value, findUnique: async () => PLAN.value },
      publicEstimationConfig: { findFirst: async ({ where }: any) => (where?.scope && where.scope !== "GLOBAL" ? null : estimationRow()) },
      pricingCurrencyConfig: { findFirst: async () => null },
      fxRateSnapshot: { findFirst: async () => null },
      taxRate: { findFirst: async () => ({ countryCode: "IL", percent: "18.00", label: "VAT", active: true, updatedAt: new Date(0) }) },
      billableEntityTenant: { findUnique: async () => null },
      billingProfile: { findUnique: async () => null },
    },
  };
});

vi.mock("../services/console-billing.service", async () => {
  const actual: any = await vi.importActual("../services/console-billing.service");
  return { ...actual, consoleQuote: async () => ({}), publicQuote: () => ({}), editQuoteContext: async () => null };
});
vi.mock("../services/paid-provisioning.service", async () => {
  const actual: any = await vi.importActual("../services/paid-provisioning.service");
  return { ...actual, resolveAndValidatePlan: async () => PLAN.value };
});

import express from "express";
import request from "supertest";
import { invalidateEstimationCache } from "@chatcenter/shared";
import router from "../routes/admin-pricing";

const app = () => express().use(express.json()).use("/api", router);

beforeEach(() => {
  state.rate = 5;
  invalidateEstimationCache();
  PLAN.value = {
    id: "p4", key: "ai_workforce", version: 4, name: "AI Workforce", nameHe: null, status: "ACTIVE", kind: "PUBLIC",
    tenantId: null, salesOnly: false, basePrice: "499.00", currency: "USD", includedAiUnits: 1250, billingInterval: "MONTHLY",
    annualDiscountPercent: null, chatVolumeEnabled: true, voiceVolumeEnabled: false,
    entitlements: [{ entitlementKey: "config:credit_split", valueType: "CONFIG", value: { chat: 1250, voice: 0 } }],
    volumeOptions: [
      opt("chat_10", 10, 0, "0.00", true), opt("chat_25", 25, 3000, "79.00"), opt("chat_50", 50, 8000, "179.00"),
      opt("chat_100", 100, 18000, "349.00"), opt("chat_200", 200, 38000, "649.00"),
    ],
  };
});

const FIVE = [
  ["chat_10", 250, 10],
  ["chat_25", 850, 34],
  ["chat_50", 1850, 74],
  ["chat_100", 3850, 154],
  ["chat_200", 7850, 314],
] as const;

describe("console provisioning: the chat figures", () => {
  it("GET /provisioning/plans: each chat option's estimate, dailyVolume kept as the key", async () => {
    const res = await request(app()).get("/api/admin/pricing/provisioning/plans");
    expect(res.status).toBe(200);
    const options = res.body.data[0].chatOptions;
    expect(options.map((o: any) => [o.key, o.estimate.monthly, o.estimate.daily])).toEqual(FIVE.map((f) => [...f]));
    expect(options.map((o: any) => o.dailyVolume)).toEqual([10, 25, 50, 100, 200]);
  });

  it.each(FIVE)("POST /provisioning/quote with %s: about %i a month, %i a day", async (key, monthly, daily) => {
    const res = await request(app()).post("/api/admin/pricing/provisioning/quote").send({ planVersionId: "p4", chatVolumeOptionKey: key });
    expect(res.status).toBe(200);
    expect(res.body.data.estimatedChatsMonthly).toBe(monthly);
    expect(res.body.data.estimatedChatsDaily).toBe(daily);
  });

  it("POST /provisioning/quote counts the console's credits override (it replaces the whole grant)", async () => {
    const res = await request(app())
      .post("/api/admin/pricing/provisioning/quote")
      .send({ planVersionId: "p4", chatVolumeOptionKey: "chat_25", monthlyCreditsOverride: 2500 });
    expect(res.body.data.estimatedChatsMonthly).toBe(500); // 2,500 / 5, not (1,250 + 3,000) / 5
    expect(res.body.data.estimatedChatsDaily).toBe(20);
  });
});
