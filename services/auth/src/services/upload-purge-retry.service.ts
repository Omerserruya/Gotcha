/**
 * A tenant's stored files whose removal failed at erasure (2026-12-09, Meta deletion review item 3): retried in the
 * background instead of only logged. The rows are already gone, so a job carries the file names only (stored upload
 * names, no customer data) and never reads tenant rows. Up to 8 attempts, backing off from one minute (about 4 hours in
 * all); each attempt retries only the names still left. After the last, the names are logged for removal by hand.
 */
import { Queue } from "bullmq";
import { createWorker } from "@chatcenter/shared";

const REDIS_URL = process.env.REDIS_URL || "redis://redis:6379";
export const UPLOAD_PURGE_RETRY_QUEUE = "upload-purge-retry";
export const UPLOAD_PURGE_ATTEMPTS = 8;
let queue: Queue | null = null;
const getQueue = () => (queue ??= new Queue(UPLOAD_PURGE_RETRY_QUEUE, { connection: { url: REDIS_URL } }));

export interface PurgeJob { tenantId: string; files: string[] }

/** Queue the names left behind. Never throws: a failed enqueue is logged with the names, as before. */
export async function enqueueUploadRetry(tenantId: string, files: string[], q: { add: (...a: any[]) => Promise<any> } = getQueue()): Promise<boolean> {
  if (!files.length) return true;
  try {
    // Bounded: Redis away must never hold the erasure's answer.
    await Promise.race([
      q.add("purge", { tenantId, files } satisfies PurgeJob, {
        attempts: UPLOAD_PURGE_ATTEMPTS,
        backoff: { type: "exponential", delay: 60_000 },
        removeOnComplete: { count: 100 },
        removeOnFail: { count: 500 },
      }),
      new Promise((_, rej) => setTimeout(() => rej(new Error("enqueue timed out")), 3000).unref?.()),
    ]);
    return true;
  } catch (err: any) {
    console.error(`[gdpr] upload purge retry NOT queued for tenant ${tenantId}: ${err?.message ?? err}; names: ${JSON.stringify(files)}`);
    return false;
  }
}

/** One attempt: purge, keep only the names still left on the job, and throw so BullMQ backs off and tries again. */
export async function runUploadRetry(job: { data: PurgeJob; attemptsMade?: number; updateData?: (d: PurgeJob) => Promise<void> }, purge: (files: string[]) => Promise<{ ok: boolean; left: string[] }>): Promise<void> {
  const r = await purge(job.data.files);
  if (r.ok) { console.log(`[gdpr] upload purge retry done for tenant ${job.data.tenantId} (${job.data.files.length} file(s))`); return; }
  if (job.updateData) await job.updateData({ ...job.data, files: r.left });
  if ((job.attemptsMade ?? 0) + 1 >= UPLOAD_PURGE_ATTEMPTS) console.error(`[gdpr] uploads NOT removed after ${UPLOAD_PURGE_ATTEMPTS} attempts for deleted tenant ${job.data.tenantId}: ${JSON.stringify(r.left)}`);
  throw new Error(`${r.left.length} file(s) still left`);
}

export function startUploadPurgeRetryWorker(purge: (files: string[]) => Promise<{ ok: boolean; left: string[] }>): void {
  try {
    createWorker<PurgeJob>(UPLOAD_PURGE_RETRY_QUEUE, (job) => runUploadRetry(job as any, purge), 1);
    console.log("[gdpr] upload purge retry worker started");
  } catch (err: any) {
    console.error("[gdpr] upload purge retry worker failed to start:", err?.message);
  }
}
