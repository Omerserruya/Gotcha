/**
 * A channel going away, in one place: the settings delete (routes/agents.ts) and Meta's data-deletion and deauthorize
 * callbacks (meta-user-removal.service.ts) call these. Tenant-scoped writes.
 */
import { prisma, getRedis, getInternalServiceKey, releasePrimaryIfRemoved } from "@chatcenter/shared";
import { unsubscribeChannelAtProvider, sharesProviderSubscription } from "../routes/channels";
import { deleteEmailTemplateFor } from "../routes/email-template";

type Account = { id: string; tenantId: string; channel: string; externalId: string; credentials: unknown; platformMeta?: unknown };

/**
 * Delete the channel and, in a background job, its conversations (Omer, 2026-12-09). The job is queued BEFORE the row
 * goes (the delete SetNulls the conversations' link); not queued, nothing is deleted.
 */
export async function deleteChannelAccount(account: Account): Promise<
  { ok: true; providerUnsubscribed: boolean; purge: { jobId: string; conversations: number } } | { ok: false; code: "CHANNEL_PURGE_UNAVAILABLE" }
> {
  const tenantId = account.tenantId;
  let purge: { jobId: string; conversations: number } | null = null;
  try {
    const r = await fetch(`${process.env.CONVERSATION_SERVICE_URL || "http://conversation:4002"}/internal/channel-purge`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-internal-key": getInternalServiceKey() },
      body: JSON.stringify({ tenantId, channelAccountId: account.id }),
      signal: AbortSignal.timeout(30_000),
    });
    if (r.status === 202) purge = (await r.json()) as any;
  } catch (e: any) { console.error("[channels] purge enqueue failed:", e?.message); }
  if (!purge) return { ok: false, code: "CHANNEL_PURGE_UNAVAILABLE" };

  // The provider side while the token is still here; left alone when another live channel shares the subscription.
  const shared = await sharesProviderSubscription(tenantId, account as any).catch(() => true);
  if (!shared) await unsubscribeChannelAtProvider(account as any);
  await prisma.channelAccount.deleteMany({ where: { id: account.id, tenantId } });
  await getRedis().del(`channel_account:${account.channel}:${account.externalId}`).catch(() => {});
  if (account.channel === "WHATSAPP") await releasePrimaryIfRemoved(tenantId, account.id, prisma).catch(() => {});
  await deleteEmailTemplateFor(tenantId, account.id).catch((e: any) => console.warn("[channels] email template cleanup failed:", e?.message));
  return { ok: true, providerUnsubscribed: !shared, purge };
}

/** Disconnect: the token wiped and the subscription removed; the record and its conversations stay (the UI's Disconnect). */
export async function disconnectChannelAccount(account: Account): Promise<void> {
  const shared = await sharesProviderSubscription(account.tenantId, account as any).catch(() => true);
  if (!shared) await unsubscribeChannelAtProvider(account as any);
  await prisma.channelAccount.updateMany({
    where: { id: account.id, tenantId: account.tenantId },
    data: { connectionStatus: "DISCONNECTED", isActive: false, ...(account.channel === "WEBCHAT" ? {} : { credentials: {} }), lastError: null },
  });
  await getRedis().del(`channel_account:${account.channel}:${account.externalId}`).catch(() => {});
  if (account.channel === "WHATSAPP") await releasePrimaryIfRemoved(account.tenantId, account.id, prisma).catch(() => {});
}
