/**
 * Switching the workspace's one site chat (2026-12-16, "the chat is ONE"; contract v1.1 with Frontend).
 *
 * POST /api/website-widget/site-chat/switch { accountId } | { channel: "WEBCHAT" }: in one transaction every
 * other site chat goes off and the target goes on, with one audit row. The old loader on the website stays
 * loaded but silent (the Shopify bootstrap needs enabled + CONNECTED, the web chat's /init PENDING or CONNECTED),
 * so `cleanup` is advice for tidiness only.
 *
 * The rule itself lives in @chatcenter/shared (lib/site-chat.ts): a Shopify workspace never switches to the web
 * chat (SiteChatRefusedError, site_chat_shopify_app_embed).
 */
import {
  prisma,
  getRedis,
  auditUser,
  isSiteChatActive,
  isWebchatDraft,
  readSiteChatFacts,
  siteChatStatusOf,
  readShopifyLiveChatConfig,
  normalizeShopifyLiveChatConfig,
  SiteChatRefusedError,
  SITE_CHAT_SHOPIFY_APP_EMBED,
  type SiteChatRow,
  type SiteChatFacts,
  type SiteChatStatus,
} from "@chatcenter/shared";
import { webchatCreateData } from "./website-widget.service";

export type SiteChatCleanup = "disable_app_embed" | "remove_snippet" | "deactivate_plugin";

export class SiteChatSwitchError extends Error {
  constructor(readonly status: 400 | 404 | 422, readonly code: string) {
    super(code);
    this.name = "SiteChatSwitchError";
  }
}

export interface SiteChatSwitchResult {
  siteChat: SiteChatStatus;
  cleanup: SiteChatCleanup | null;
}

function cleanupFor(row: SiteChatRow, facts: SiteChatFacts): SiteChatCleanup {
  if (row.channel === "SHOPIFY_LIVE_CHAT") return "disable_app_embed";
  return facts.woo ? "deactivate_plugin" : "remove_snippet";
}

/** The Shopify chat's stored config with `enabled` set, written the way saveChannelConfig writes it. */
function shopifyData(row: SiteChatRow, enabled: boolean) {
  const next = normalizeShopifyLiveChatConfig({ enabled }, readShopifyLiveChatConfig(row.platformMeta));
  return {
    platformMeta: { ...((row.platformMeta as any) ?? {}), shopifyLiveChat: next } as any,
    connectionStatus: (enabled ? "CONNECTED" : "DISCONNECTED") as any,
    isActive: enabled,
  };
}

export async function switchSiteChat(
  tenantId: string,
  actorId: string | null,
  body: { accountId?: unknown; channel?: unknown },
): Promise<SiteChatSwitchResult> {
  const accountId = typeof body?.accountId === "string" && body.accountId.trim() ? body.accountId.trim() : null;
  const byChannel = body?.channel === "WEBCHAT";
  if ((accountId ? 1 : 0) + (byChannel ? 1 : 0) !== 1 || (body?.channel !== undefined && !byChannel)) {
    throw new SiteChatSwitchError(400, "site_chat_switch_invalid");
  }

  const facts = await readSiteChatFacts(prisma, tenantId);
  const target = accountId
    ? facts.rows.find((r) => r.id === accountId) ?? null
    : facts.rows.find((r) => r.channel === "WEBCHAT") ?? null;
  if (accountId && !target) throw new SiteChatSwitchError(404, "site_chat_not_found");
  const channel = target?.channel ?? "WEBCHAT";

  if (channel === "WEBCHAT" && facts.shopify) {
    throw new SiteChatRefusedError({ error: SITE_CHAT_SHOPIFY_APP_EMBED, code: SITE_CHAT_SHOPIFY_APP_EMBED, shopDomain: facts.shopDomain });
  }
  if (target && channel === "SHOPIFY_LIVE_CHAT" && !readShopifyLiveChatConfig(target.platformMeta).shopDomain) {
    throw new SiteChatSwitchError(422, "site_chat_not_ready");
  }

  // What goes off: to a Shopify chat, the web chat (live or a draft) and never another shop (one chat per site,
  // each shop its own); to the web chat, every Shopify chat that is on.
  const others = facts.rows.filter((r) => {
    if (r === target) return false;
    if (channel === "SHOPIFY_LIVE_CHAT") return r.channel === "WEBCHAT" && r.isActive && (isSiteChatActive(r) || isWebchatDraft(r));
    return isSiteChatActive(r);
  });
  if (target && isSiteChatActive(target) && !others.length) {
    return { siteChat: siteChatStatusOf(facts), cleanup: null };
  }

  const targetId = await prisma.$transaction(async (tx: any) => {
    for (const r of others) {
      await tx.channelAccount.update({
        where: { id: r.id },
        data: r.channel === "SHOPIFY_LIVE_CHAT" ? shopifyData(r, false) : { connectionStatus: "DISCONNECTED", isActive: false },
      });
    }
    if (!target) {
      const made = await tx.channelAccount.create({ data: await webchatCreateData(tx, tenantId) });
      return made.id as string;
    }
    await tx.channelAccount.update({
      where: { id: target.id },
      data: target.channel === "SHOPIFY_LIVE_CHAT"
        ? shopifyData(target, true)
        // A web chat comes back as a draft until a page loads it (as /channels/webchat/create revives one).
        : { connectionStatus: target.connectionStatus === "CONNECTED" ? "CONNECTED" : "PENDING", isActive: true, lastError: null },
    });
    return target.id;
  });

  // The web chat's runtime caches its account by widget id; drop the touched ones so the change shows now.
  const redis = getRedis();
  for (const r of [...others, ...(target ? [target] : [])]) {
    if (r.channel === "WEBCHAT" && r.externalId) await redis.del(`channel_account:WEBCHAT:${r.externalId}`).catch(() => undefined);
  }

  await auditUser(tenantId, actorId, "site_chat.switched", { type: "channel_account", id: targetId }, {
    to: { channel, accountId: targetId, created: !target },
    from: others.map((r) => ({ channel: r.channel, accountId: r.id })),
  });

  const after = await readSiteChatFacts(prisma, tenantId);
  const wasLive = others.find((r) => !isWebchatDraft(r));
  return { siteChat: siteChatStatusOf(after), cleanup: wasLive ? cleanupFor(wasLive, facts) : null };
}
