/**
 * The deleted channel's purge as a BullMQ job (channel-purge.ts): enqueued by auth's channel delete through the
 * internal route before the channel row goes (its conversations lose the link when it does), run here, progress on
 * the job. One job per channel (jobId), 5 attempts; an attempt starts again from the conversations still present.
 */
import { Queue } from "bullmq";
import { createWorker, prisma } from "@chatcenter/shared";
import { purgeChannel, type ChannelPurgeProgress } from "./channel-purge";

const REDIS_URL = process.env.REDIS_URL || "redis://redis:6379";
export const CHANNEL_PURGE_QUEUE = "channel-purge";
let queue: Queue | null = null;
export const channelPurgeQueue = () => (queue ??= new Queue(CHANNEL_PURGE_QUEUE, { connection: { url: REDIS_URL } }));

export interface ChannelPurgeJob { tenantId: string; channelAccountId: string; channel: string; conversationIds: string[]; externalIds: string[] }
export const channelPurgeJobId = (channelAccountId: string) => `channel-purge-${channelAccountId}`;

export async function enqueueChannelPurge(data: ChannelPurgeJob, q: { add: (...a: any[]) => Promise<any> } = channelPurgeQueue()): Promise<string> {
  const jobId = channelPurgeJobId(data.channelAccountId);
  await Promise.race([
    q.add("purge", data, { jobId, delay: 5_000, attempts: 5, backoff: { type: "exponential", delay: 30_000 }, removeOnComplete: { age: 7 * 86400 }, removeOnFail: { age: 30 * 86400 } }),
    new Promise((_, rej) => setTimeout(() => rej(new Error("enqueue timed out")), 5000).unref?.()),
  ]);
  return jobId;
}

/** The job's state for its own workspace only (null for another's or none). Ids and counts, no customer data. */
export async function channelPurgeStatus(tenantId: string, jobId: string, q: any = channelPurgeQueue()) {
  const job = await q.getJob(jobId);
  if (!job || job.data?.tenantId !== tenantId) return null;
  const state = await job.getState();
  const progress = (job.progress && typeof job.progress === "object" ? job.progress : null) as ChannelPurgeProgress | null;
  return { jobId, state, progress, result: state === "completed" ? job.returnvalue ?? null : null, attemptsMade: job.attemptsMade ?? 0 };
}

/**
 * Queued before the channel row is deleted: run only once it is gone. A delete that failed after the queueing leaves
 * the row, and the purge then deletes nothing (it retries with backoff, then fails).
 */
export async function assertChannelGone(data: ChannelPurgeJob, db: any = prisma): Promise<void> {
  const still = await db.channelAccount.findFirst({ where: { id: data.channelAccountId, tenantId: data.tenantId }, select: { id: true } });
  if (still) throw new Error("channel still present: purge held");
}

export function startChannelPurgeWorker(): void {
  try {
    createWorker<ChannelPurgeJob>(CHANNEL_PURGE_QUEUE, async (job) => {
      await assertChannelGone(job.data);
      const counts = await purgeChannel(job.data, (p) => job.updateProgress(p as any));
      console.log(`[channel-purge] done tenant=${job.data.tenantId} account=${job.data.channelAccountId} ${JSON.stringify({ ...counts, uploadsLeftBehind: counts.uploadsLeftBehind.length })}`);
      return counts as any;
    }, 1);
    console.log("[channel-purge] worker started");
  } catch (err: any) {
    console.error("[channel-purge] worker failed to start:", err?.message);
  }
}
