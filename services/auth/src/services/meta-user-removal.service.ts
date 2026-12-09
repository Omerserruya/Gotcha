/**
 * Meta's data-deletion and deauthorize callbacks, acted on (2026-12-09, Meta deletion review item 1). The webhook
 * service verifies the signed request, records it (data_deletion_requests) and queues its id here.
 *
 * The id Meta sends is app-scoped and names the business owner who removed the app, never a customer. Their channels
 * are the ones connected through that login: platformMeta.metaUserId (stored at connect), or an Instagram-Login
 * account's own id. Deauthorize disconnects them (token wiped, subscription removed, conversations kept). Deletion
 * deletes them and their conversations (channel-removal.service: the same path as the settings delete).
 */
import { prisma, createWorker, withCrossTenantAccess } from "@chatcenter/shared";
import { deleteChannelAccount, disconnectChannelAccount } from "./channel-removal.service";

export const META_USER_REMOVAL_QUEUE = "meta-user-removal";
export const META_REMOVAL_ATTEMPTS = 6;

/** The channels connected through this Meta login, across workspaces. */
export async function channelsOfMetaUser(metaUserId: string, app: string, db: any = prisma): Promise<any[]> {
  if (!metaUserId) return [];
  const or: any[] = [{ platformMeta: { path: ["metaUserId"], equals: metaUserId } }];
  if (app === "instagram") or.push({ channel: "INSTAGRAM", externalId: metaUserId });
  return withCrossTenantAccess(() => db.channelAccount.findMany({ where: { OR: or } }));
}

export async function runMetaUserRemoval(
  job: { data: { requestId: string }; attemptsMade?: number },
  deps: { db?: any; remove?: typeof deleteChannelAccount; disconnect?: typeof disconnectChannelAccount } = {},
): Promise<{ status: string; channelsMatched: number }> {
  const db = deps.db ?? prisma;
  const remove = deps.remove ?? deleteChannelAccount;
  const disconnect = deps.disconnect ?? disconnectChannelAccount;
  const req = await db.dataDeletionRequest.findUnique({ where: { id: job.data.requestId } });
  if (!req || req.status === "completed" || req.status === "no_data") return { status: req?.status ?? "missing", channelsMatched: req?.channelsMatched ?? 0 };
  try {
    const accounts = await channelsOfMetaUser(req.metaUserId, req.app, db);
    const purgeJobs: string[] = [];
    for (const a of accounts) {
      if (req.kind === "deletion") {
        const r = await remove(a);
        if (!r.ok) throw new Error(`channel ${a.id}: ${r.code}`);
        purgeJobs.push(r.purge.jobId);
      } else {
        await disconnect(a);
      }
    }
    const status = accounts.length ? "completed" : "no_data";
    const byChannel: Record<string, number> = {};
    for (const a of accounts) byChannel[a.channel] = (byChannel[a.channel] ?? 0) + 1;
    await db.dataDeletionRequest.update({
      where: { id: req.id },
      data: { status, channelsMatched: Math.max(req.channelsMatched ?? 0, accounts.length), completedAt: new Date(), detail: { workspaces: new Set(accounts.map((a: any) => a.tenantId)).size, byChannel, purgeJobs } },
    });
    console.log(`[meta-removal] ${req.kind} ${req.id}: ${status}, ${accounts.length} channel(s)`);
    return { status, channelsMatched: accounts.length };
  } catch (err: any) {
    if ((job.attemptsMade ?? 0) + 1 >= META_REMOVAL_ATTEMPTS) {
      await db.dataDeletionRequest.update({ where: { id: req.id }, data: { status: "failed", detail: { error: String(err?.message ?? err).slice(0, 200) } } }).catch(() => {});
      console.error(`[meta-removal] ${req.kind} ${req.id} FAILED after ${META_REMOVAL_ATTEMPTS} attempts: ${err?.message}`);
    }
    throw err;
  }
}

export function startMetaUserRemovalWorker(): void {
  try {
    createWorker<{ requestId: string }>(META_USER_REMOVAL_QUEUE, async (job) => { await runMetaUserRemoval(job as any); }, 1);
    console.log("[meta-removal] worker started");
  } catch (err: any) {
    console.error("[meta-removal] worker failed to start:", err?.message);
  }
}
