import { prisma, withCrossTenantAccess, writeAudit } from "@chatcenter/shared";
import { withErrorCode } from "./error-code";

/**
 * A Meta account connected by one workspace and then connected by another
 * (2026-12-14, Omer via Supervisor).
 *
 * The person connecting has just passed Meta's own login for that account
 * (Instagram, a Facebook Page, a WhatsApp number), so they own it: a new
 * connect ALWAYS takes the account over, wherever it was, in any state
 * (connected, ERROR, disconnected, inactive).
 *
 * Before, a row is unique on (channel, externalId) and any other workspace's
 * row refused the connect forever, even a disconnected one; the only way out
 * was deleting that workspace's channel with its history.
 *
 * Taking over, the other workspace's row is disconnected the way the
 * disconnect route does it (inactive, DISCONNECTED, credentials cleared) and
 * its externalId is released (renamed out of the way), then the new workspace
 * gets a NEW row of its own:
 *   - the old row keeps its conversations, with its own workspace: nothing
 *     crosses workspaces;
 *   - inbound routing finds a row by (channel, externalId), so from then on
 *     every webhook reaches the new row only; the released id is never a real
 *     Meta id;
 *   - both workspaces get an audit entry.
 * This workspace's own row is never released: reconnecting reuses it, with its
 * history.
 */
export interface ClaimRow {
  id: string;
  tenantId: string;
  channel: string;
  externalId: string;
  isActive: boolean;
  connectionStatus: string;
}

/** The released form of an externalId: unique, and never a real Meta id. */
export function releasedExternalId(externalId: string, now: Date = new Date()): string {
  return `${externalId}:released:${now.getTime()}`;
}

/** Whether a row found by (channel, externalId) is another workspace's, which this connect takes over. */
export function heldElsewhere(existing: ClaimRow | null | undefined, tenantId: string): boolean {
  return !!existing && existing.tenantId !== tenantId;
}

/**
 * Take the account over from another workspace's row. Returns whether the row
 * was taken over (false: it was not another workspace's, or it moved meanwhile).
 */
export async function takeOverFromOtherTenant(
  existing: ClaimRow,
  tenantId: string,
  actorUserId: string | null,
  deps: { db?: any; audit?: typeof writeAudit; now?: Date } = {},
): Promise<boolean> {
  if (!heldElsewhere(existing, tenantId)) return false;
  const db = deps.db ?? prisma;
  const audit = deps.audit ?? writeAudit;
  const now = deps.now ?? new Date();
  const released = releasedExternalId(existing.externalId, now);
  // The row belongs to another tenant: the TenantGuard would refuse a plain update.
  const r = await withCrossTenantAccess(async () =>
    db.channelAccount.updateMany({
      // Only if it still holds the account: a concurrent change wins.
      where: { id: existing.id, externalId: existing.externalId },
      data: {
        externalId: released,
        isActive: false,
        connectionStatus: "DISCONNECTED",
        credentials: {},
        lastError: withErrorCode("CHANNEL_TAKEN_OVER"),
      },
    }),
  );
  if ((r?.count ?? 0) === 0) return false;
  console.log(`[channel-claim] ${existing.channel} ${existing.externalId} taken over from tenant ${existing.tenantId} (row ${existing.id}) by tenant ${tenantId}`);
  const metadata = { channel: existing.channel, externalId: existing.externalId, releasedAs: released, previousStatus: existing.connectionStatus, previousActive: existing.isActive };
  await Promise.all([
    Promise.resolve(audit({
      tenantId: existing.tenantId, actorType: "system", actorId: null,
      action: "channel.taken_over", targetType: "channel_account", targetId: existing.id,
      metadata: { ...metadata, byTenantId: tenantId },
    })).catch(() => {}),
    Promise.resolve(audit({
      tenantId, actorType: "user", actorId: actorUserId,
      action: "channel.took_over", targetType: "channel_account", targetId: existing.id,
      metadata: { ...metadata, fromTenantId: existing.tenantId },
    })).catch(() => {}),
  ]);
  return true;
}
