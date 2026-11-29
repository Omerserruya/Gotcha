/**
 * A connect block (item 6) has nothing to confirm: the user connects on the
 * connect screen. When the thread is read, each connect block still
 * "proposed" whose target is now connected is settled "done" through the
 * same compare-and-set as every other block change:
 *   - a channel: an active, CONNECTED ChannelAccount of that type for the tenant;
 *   - an integration: a CONNECTED TenantIntegration with that catalogue slug.
 * One batched check per read (one query per target type, only when such a
 * block exists). A failed check leaves every block as it is.
 */
import { prisma } from "@chatcenter/shared";
import type { ChannelType } from "@prisma/client";
import { casBlock } from "./block-cas";
import { isActionBlock, type ConnectDetails, type StoredActionBlock } from "./action-registry";
import { channelTypeOf } from "./action-kinds";

interface Row { id: string; blocks: unknown }

const pendingConnect = (b: unknown): b is StoredActionBlock & { details: ConnectDetails } =>
  isActionBlock(b) && b.presentation === "connect" && b.state === "proposed" && !!(b.details as any)?.target?.slug;

/** The rows with their connect blocks settled where the target is connected now (rows unchanged otherwise). */
export async function settleConnectBlocks<R extends Row>(tenantId: string, rows: R[], now = new Date()): Promise<R[]> {
  const found: Array<{ row: R; block: StoredActionBlock & { details: ConnectDetails } }> = [];
  for (const row of rows) for (const b of Array.isArray(row.blocks) ? row.blocks : []) if (pendingConnect(b)) found.push({ row, block: b });
  if (!found.length) return rows;

  const channelTypes = [...new Set(found.filter((f) => f.block.details.target.type === "channel").map((f) => channelTypeOf(f.block.details.target.slug)).filter((t): t is string => !!t))];
  const slugs = [...new Set(found.filter((f) => f.block.details.target.type === "integration").map((f) => f.block.details.target.slug))];
  let channels: Map<string, string>;
  let integrations: Map<string, string>;
  try {
    const [ca, ti] = await Promise.all([
      channelTypes.length
        ? prisma.channelAccount.findMany({
            where: { tenantId, isActive: true, connectionStatus: "CONNECTED", channel: { in: channelTypes as ChannelType[] } },
            select: { id: true, channel: true },
          })
        : Promise.resolve([] as Array<{ id: string; channel: string }>),
      slugs.length
        ? prisma.tenantIntegration.findMany({
            where: { tenantId, status: "CONNECTED", integration: { slug: { in: slugs } } },
            select: { id: true, integration: { select: { slug: true } } },
          })
        : Promise.resolve([] as Array<{ id: string; integration: { slug: string } }>),
    ]);
    channels = new Map(ca.map((c) => [String(c.channel), c.id]));
    integrations = new Map(ti.map((t) => [t.integration.slug, t.id]));
  } catch (err: any) {
    console.warn("[cc-actions] connect check failed:", err?.message);
    return rows;
  }

  const settled = new Map<string, StoredActionBlock>(); // actionId -> its new block
  for (const { row, block } of found) {
    const t = block.details.target;
    const targetId = t.type === "channel" ? channels.get(channelTypeOf(t.slug) ?? "") : integrations.get(t.slug);
    if (!targetId) continue;
    const result = { targetType: t.type, targetId, label: t.label, linkPath: t.type === "channel" ? block.details.connectPath : `/integrations/${t.slug}` };
    const r = await casBlock(row.id, block.actionId, (b) => (b.state === "proposed" ? { ...b, state: "done", result, decidedBy: null, decidedAt: now.toISOString() } : null)).catch(() => null);
    if (r?.block) settled.set(block.actionId, r.block);
  }
  if (!settled.size) return rows;
  return rows.map((row) => ({
    ...row,
    blocks: (Array.isArray(row.blocks) ? row.blocks : []).map((b) => (isActionBlock(b) && settled.has(b.actionId) ? settled.get(b.actionId)! : b)),
  }));
}
