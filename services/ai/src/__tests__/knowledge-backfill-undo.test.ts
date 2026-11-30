/**
 * The pending-knowledge backfill is undone by its run id (2026-11-30): its candidates back to PENDING, its documents
 * removed (rows and vectors), one audit row; a candidate a person decided since is left alone.
 */
import { describe, it, expect, vi } from "vitest";
const db: any = vi.hoisted(() => ({
  auditLog: { findMany: vi.fn() },
  knowledgeCandidate: { findFirst: vi.fn(), updateMany: vi.fn(async () => ({ count: 1 })) },
  knowledgeDocument: { deleteMany: vi.fn(async () => ({ count: 1 })) },
}));
const audits: any[] = [];
vi.mock("@chatcenter/shared", async (orig) => ({ ...((await orig()) as any), prisma: db, writeAudit: vi.fn(async (a: any) => { audits.push(a); }) }));
import { undoApprovalRun } from "../services/historical-intelligence/approve";

describe("★ undo a backfill run", () => {
  it("only that run's approvals that are still auto-approved; dry writes nothing", async () => {
    db.auditLog.findMany.mockResolvedValue([
      { tenantId: "t1", targetId: "d1", metadata: { candidateId: "c1", runId: "run1" } },
      { tenantId: "t1", targetId: "d2", metadata: { candidateId: "c2", runId: "run1" } },
    ]);
    // c2 was decided by a person since: not undone.
    db.knowledgeCandidate.findFirst.mockImplementation(async ({ where }: any) => (where.id === "c1" ? { id: "c1" } : null));
    const dry = await undoApprovalRun("run1", { dryRun: true });
    expect(dry.tenants).toEqual({ t1: { undone: 1, documents: 1 } });
    expect(db.knowledgeDocument.deleteMany).not.toHaveBeenCalled();
    const vectors = vi.fn(async () => undefined);
    const r = await undoApprovalRun("run1", { deleteVectors: vectors });
    expect(r.tenants).toEqual({ t1: { undone: 1, documents: 1 } });
    expect(vectors).toHaveBeenCalledWith("d1");
    expect(db.knowledgeDocument.deleteMany).toHaveBeenCalledWith({ where: { id: "d1", tenantId: "t1" } });
    expect(db.knowledgeCandidate.updateMany).toHaveBeenCalledWith({ where: { id: "c1", tenantId: "t1", status: "APPROVED", decidedBy: "auto" }, data: { status: "PENDING", decidedAt: null, decidedBy: null, approvedDocumentId: null } });
    expect(audits.at(-1)).toMatchObject({ targetType: "knowledge_backfill_run", targetId: "run1", metadata: { undoRun: true, undone: 1 } });
    expect(db.auditLog.findMany.mock.calls[0][0].where).toMatchObject({ actorId: "auto", metadata: { path: ["runId"], equals: "run1" } });
  });
});
