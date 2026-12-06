/**
 * GET /api/usage/allowance: the bar's limit is about how many conversations a month the subscription's chat credits
 * cover (credits / the rate), the same source as the pricing page (Omer 2026-12-06). Display only.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const state = vi.hoisted(() => ({
  sub: null as any,
  rate: 5,
}));

const plan = {
  id: "p4", key: "ai_workforce", version: 4, includedAiUnits: 1250,
  entitlements: [{ entitlementKey: "config:credit_split", valueType: "CONFIG", value: { chat: 1250, voice: 0 } }],
  volumeOptions: [
    { key: "chat_10", channel: "CHAT", dailyVolume: 10, monthlyVolume: 250, additionalCredits: 0 },
    { key: "chat_25", channel: "CHAT", dailyVolume: 25, monthlyVolume: 625, additionalCredits: 3000 },
  ],
};
const estimationRow = () => ({ id: "e1", version: 2, chatCreditsPerEstimatedConversation: state.rate, voiceCreditsPerEstimatedCall: 20, businessDaysPerMonth: 25 });

// estimation.ts reads prisma from the shared package's own module, not the barrel (see public-pricing.test.ts).
vi.mock("../../../../packages/shared/src/lib/prisma", () => ({
  prisma: { publicEstimationConfig: { findFirst: async ({ where }: any) => (where?.scope && where.scope !== "GLOBAL" ? null : estimationRow()) } },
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
    resolveTenant: (req: any, _res: any, next: any) => { req.tenantId = "t1"; next(); },
    requireActiveTenant: () => pass,
    prisma: {
      billableEntityTenant: { findUnique: async () => (state.sub ? { entity: { subscription: state.sub } } : null) },
      plan: { findUnique: async () => plan },
      publicEstimationConfig: { findFirst: async ({ where }: any) => (where?.scope && where.scope !== "GLOBAL" ? null : estimationRow()) },
      conversation: { count: async () => 12 },
    },
  };
});

import express from "express";
import type { AddressInfo } from "net";
import router from "../routes/usage-allowance";
import { invalidateEstimationCache } from "@chatcenter/shared";

async function getAllowance() {
  const app = express().use("/api", router);
  const server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  try {
    const r = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/usage/allowance`);
    return (await r.json()) as any;
  } finally {
    await new Promise((r) => server.close(r));
  }
}

const sub = (extra: Record<string, unknown> = {}) => ({
  planKey: "ai_workforce", planVersion: 4, snapshotIncludedCredits: 4250, chatVolumeOptionKey: "chat_25", voiceVolumeOptionKey: null,
  snapshotEstimation: null, currentPeriodStart: new Date("2026-12-01T00:00:00Z"), currentPeriodEnd: new Date("2027-01-01T00:00:00Z"),
  ...extra,
});

beforeEach(() => {
  state.sub = null;
  state.rate = 5;
  invalidateEstimationCache(); // the GLOBAL rate is cached for 30s per process
});

describe("the allowance bar's limit comes from the credits", () => {
  it("chat_25 on 1,250: (1,250 + 3,000) / 5 = 850, not the option's 625", async () => {
    state.sub = sub();
    const body = await getAllowance();
    expect(body.data.limit).toBe(850);
    expect(body.data.used).toBe(12);
  });

  it("chat_10 on 1,250: 250", async () => {
    state.sub = sub({ chatVolumeOptionKey: "chat_10", snapshotIncludedCredits: 1250 });
    expect((await getAllowance()).data.limit).toBe(250);
  });

  it("follows the rate", async () => {
    state.rate = 8;
    state.sub = sub();
    expect((await getAllowance()).data.limit).toBe(531); // 4,250 / 8, rounded down
  });

  it("a subscription's own snapshot rate wins, as on its subscription view", async () => {
    state.sub = sub({ snapshotEstimation: { chatCreditsPerEstimatedConversation: 10, voiceCreditsPerEstimatedCall: 20, businessDaysPerMonth: 25 } });
    expect((await getAllowance()).data.limit).toBe(425);
  });

  it("no subscription: no limit", async () => {
    expect((await getAllowance()).data.limit).toBeNull();
  });
});
