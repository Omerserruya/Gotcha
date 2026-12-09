/** The purge job: held while the channel row exists; status only for its own workspace. */
import { describe, it, expect, vi } from "vitest";
vi.mock("@chatcenter/shared", () => ({ createWorker: vi.fn(), prisma: {}, withHistoricalRecords: (f: any) => f() }));
vi.mock("bullmq", () => ({ Queue: class {} }));
import { assertChannelGone, channelPurgeStatus, enqueueChannelPurge, channelPurgeJobId } from "../lib/channel-purge.queue";

const data = { tenantId: "t1", channelAccountId: "page1", channel: "MESSENGER", conversationIds: ["c1"], externalIds: ["p"] };
describe("channel purge job", () => {
  it("★ held while the channel row is still there (a failed delete purges nothing)", async () => {
    await expect(assertChannelGone(data, { channelAccount: { findFirst: async () => ({ id: "page1" }) } })).rejects.toThrow("purge held");
    await expect(assertChannelGone(data, { channelAccount: { findFirst: async () => null } })).resolves.toBeUndefined();
  });
  it("one job per channel, retried", async () => {
    const add = vi.fn(async () => ({}));
    expect(await enqueueChannelPurge(data, { add })).toBe(channelPurgeJobId("page1"));
    expect(add).toHaveBeenCalledWith("purge", data, expect.objectContaining({ jobId: "channel-purge-page1", attempts: 5 }));
  });
  it("status: own workspace only; progress and result", async () => {
    const job = { data, progress: { phase: "done", done: 1, total: 1 }, returnvalue: { conversations: 1 }, attemptsMade: 1, getState: async () => "completed" };
    const q = { getJob: async () => job };
    expect(await channelPurgeStatus("t2", "channel-purge-page1", q)).toBeNull();
    expect(await channelPurgeStatus("t1", "channel-purge-page1", q)).toEqual({ jobId: "channel-purge-page1", state: "completed", progress: job.progress, result: { conversations: 1 }, attemptsMade: 1 });
  });
});
