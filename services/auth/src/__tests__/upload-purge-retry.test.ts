/** Failed upload purges at tenant erasure are retried (upload-purge-retry.service, 2026-12-09, Meta deletion item 3). */
import { describe, it, expect, vi } from "vitest";
vi.mock("@chatcenter/shared", () => ({ createWorker: vi.fn() }));
vi.mock("bullmq", () => ({ Queue: class { add = vi.fn(); } }));
import { enqueueUploadRetry, runUploadRetry, UPLOAD_PURGE_ATTEMPTS } from "../services/upload-purge-retry.service";

describe("upload purge retry", () => {
  it("queues the names left, with attempts and backoff; nothing for none", async () => {
    const q = { add: vi.fn(async () => ({})) };
    expect(await enqueueUploadRetry("t1", ["a.jpg"], q)).toBe(true);
    expect(q.add).toHaveBeenCalledWith("purge", { tenantId: "t1", files: ["a.jpg"] }, expect.objectContaining({ attempts: UPLOAD_PURGE_ATTEMPTS, backoff: { type: "exponential", delay: 60_000 } }));
    expect(await enqueueUploadRetry("t1", [], q)).toBe(true);
    expect(q.add).toHaveBeenCalledTimes(1);
  });
  it("a failed enqueue never throws", async () => {
    expect(await enqueueUploadRetry("t1", ["a.jpg"], { add: async () => { throw new Error("redis down"); } })).toBe(false);
  });
  it("an attempt keeps only the names still left and throws to back off; done when all went", async () => {
    const updates: any[] = [];
    const job = { data: { tenantId: "t1", files: ["a.jpg", "b.jpg"] }, attemptsMade: 0, updateData: async (d: any) => { updates.push(d); } };
    await expect(runUploadRetry(job, async () => ({ ok: false, left: ["b.jpg"] }))).rejects.toThrow("1 file(s) still left");
    expect(updates[0].files).toEqual(["b.jpg"]);
    await expect(runUploadRetry({ ...job, data: { tenantId: "t1", files: ["b.jpg"] } }, async () => ({ ok: true, left: [] }))).resolves.toBeUndefined();
  });
});
