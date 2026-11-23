/** The PENDING re-learn script (2026-11-23, Alea): only the learning stage runs, and only behind its guards. */
import { describe, it, expect, vi, beforeEach } from "vitest";

const H = vi.hoisted(() => ({
  prisma: {
    historicalImport: { findFirst: vi.fn() },
    historicalCustomer: { count: vi.fn(), groupBy: vi.fn() },
    aiUnitLot: { findMany: vi.fn() },
  },
  queue: { getJobs: vi.fn(), close: vi.fn() },
  stage: vi.fn(),
  init: vi.fn(),
}));
vi.mock("@chatcenter/shared", () => ({ prisma: H.prisma, historicalIntelligenceQueue: H.queue, withHistoricalRecords: (f: any) => f() }));
vi.mock("../services/ai.service", () => ({ initAIService: H.init, getDefaultModel: () => "m" }));
vi.mock("../services/historical-intelligence/customer-learning.stage", () => ({ runCustomerLearningStage: H.stage }));

import { relearnPending } from "../scripts/relearn-pending";

const ENV = { IMPORT_ID: "imp2", TENANT_ID: "t1", EXPECT_PENDING: "440", OPENAI_API_KEY: "k", HISTORICAL_IMPORT_PLATFORM_PAID: "1" } as any;
beforeEach(() => {
  vi.clearAllMocks();
  H.prisma.historicalImport.findFirst.mockResolvedValue({ tenantId: "t1", status: "REVIEW_READY" });
  H.prisma.historicalCustomer.count.mockImplementation(async (a: any) => (a.where.inboundCount ? 300 : 440));
  H.prisma.historicalCustomer.groupBy.mockResolvedValue([{ learningStatus: "DONE", _count: 453 }]);
  H.queue.getJobs.mockResolvedValue([]);
  H.stage.mockResolvedValue({ ok: true, done: true, detail: { learned: 60 } });
});
const log = () => {};

describe("relearn-pending", () => {
  it("dry run: no stage call", async () => {
    expect(await relearnPending(ENV, log)).toBeNull();
    expect(H.stage).not.toHaveBeenCalled();
  });
  it("apply: only the learning stage, for that import, until done", async () => {
    H.stage.mockResolvedValueOnce({ ok: true, done: false, detail: { learned: 60 } });
    await relearnPending({ ...ENV, APPLY: "1" }, log);
    expect(H.stage).toHaveBeenCalledTimes(2);
    expect(H.stage).toHaveBeenCalledWith({ tenantId: "t1", importId: "imp2" });
  });
  it.each([
    ["a PENDING count not the expected one", () => H.prisma.historicalCustomer.count.mockResolvedValue(441), /expected 440/],
    ["an unsettled import", () => H.prisma.historicalImport.findFirst.mockResolvedValue({ tenantId: "t1", status: "CUSTOMER_LEARNING" }), /settled/],
    ["another tenant's import", () => H.prisma.historicalImport.findFirst.mockResolvedValue({ tenantId: "t2", status: "REVIEW_READY" }), /tenant/],
    ["a queued job for the import", () => H.queue.getJobs.mockResolvedValue([{ data: { importId: "imp2" } }]), /queued or running/],
  ])("stops on %s, before any call", async (_n, arrange, msg) => {
    arrange();
    await expect(relearnPending({ ...ENV, APPLY: "1" }, log)).rejects.toThrow(msg);
    expect(H.stage).not.toHaveBeenCalled();
  });
  it("stops after a round that only failed", async () => {
    H.stage.mockResolvedValue({ ok: true, done: false, detail: { learned: 0, skipped: 0, failed: 60 } });
    await expect(relearnPending({ ...ENV, APPLY: "1" }, log)).rejects.toThrow(/learned nothing/);
    expect(H.stage).toHaveBeenCalledTimes(1);
  });
  it("a paying tenant without the units stops", async () => {
    H.prisma.aiUnitLot.findMany.mockResolvedValue([{ unitsRemaining: 10 }]);
    await expect(relearnPending({ ...ENV, HISTORICAL_IMPORT_PLATFORM_PAID: "", APPLY: "1" }, log)).rejects.toThrow(/units/);
  });
});
