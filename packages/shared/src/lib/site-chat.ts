/**
 * One site chat per workspace (Omer, 2026-12-16: "the chat is ONE").
 *
 * A workspace's website shows ONE GOTCHA chat: the GOTCHA web chat (snippet or WooCommerce plugin, channel WEBCHAT)
 * or the Shopify app embed (channel SHOPIFY_LIVE_CHAT, one per shop). Turning one on while another is on is
 * REFUSED, never solved by switching the other off behind the owner's back; the owner switches explicitly.
 *
 * And a Shopify workspace never uses the regular web chat (Omer, 2026-12-16): on a workspace with a Shopify store,
 * turning the web chat on is refused and points to the app embed.
 *
 * Both services that turn a site chat on (ai: the Shopify chat and the widget settings; auth: the web chat create)
 * ask here, so the rule is one rule.
 */
import { readShopifyLiveChatConfig } from "./shopify-live-chat";

export type SiteChatChannel = "WEBCHAT" | "SHOPIFY_LIVE_CHAT";
export const SITE_CHAT_CHANNELS: readonly SiteChatChannel[] = ["WEBCHAT", "SHOPIFY_LIVE_CHAT"];
export type SiteChatBlock = "shopify_app_embed";

export interface SiteChat {
  channel: SiteChatChannel;
  accountId: string;
  platform: "shopify" | "woocommerce" | "site";
  shopDomain: string | null;
  lastSeenHost: string | null;
  /** Why this chat cannot be turned on here; null when it can. */
  blocked: SiteChatBlock | null;
}

export interface SiteChatStatus {
  /** The web chat when it is on; otherwise the first Shopify chat that is on (one per site, so one per shop). */
  active: SiteChat | null;
  /** Every Shopify chat that is on: each shop is its own website and has its own chat (Omer: one chat per site). */
  activeShops: SiteChat[];
  inactive: SiteChat[];
}

export interface SiteChatRow {
  id: string;
  /** The public key: the web chat's widget id (its runtime cache key), the Shopify chat's channel key. */
  externalId?: string;
  channel: string;
  isActive: boolean;
  connectionStatus: string;
  platformMeta: unknown;
}

export interface SiteChatFacts {
  rows: SiteChatRow[];
  /** A Shopify store is connected (or a Shopify chat is bound to a shop). */
  shopify: boolean;
  shopDomain: string | null;
  woo: boolean;
}

export const SITE_CHAT_IN_USE = "site_chat_in_use";
export const SITE_CHAT_SHOPIFY_APP_EMBED = "site_chat_shopify_app_embed";

export type SiteChatRefusalBody =
  | { error: typeof SITE_CHAT_IN_USE; code: typeof SITE_CHAT_IN_USE; active: SiteChat }
  | { error: typeof SITE_CHAT_SHOPIFY_APP_EMBED; code: typeof SITE_CHAT_SHOPIFY_APP_EMBED; shopDomain: string | null };

/** Thrown by a write that would turn a second site chat on; routes answer 409 with `body`. */
export class SiteChatRefusedError extends Error {
  readonly status = 409;
  constructor(readonly body: SiteChatRefusalBody) {
    super(body.code);
    this.name = "SiteChatRefusedError";
  }
}

/** Live on the website: the web chat serves PENDING or CONNECTED; the Shopify chat serves enabled + CONNECTED. */
export function isSiteChatActive(row: SiteChatRow): boolean {
  if (!row.isActive) return false;
  if (row.channel === "WEBCHAT") return row.connectionStatus === "PENDING" || row.connectionStatus === "CONNECTED";
  if (row.channel === "SHOPIFY_LIVE_CHAT") {
    return row.connectionStatus === "CONNECTED" && readShopifyLiveChatConfig(row.platformMeta).enabled;
  }
  return false;
}

/**
 * A web chat that never ran on a website: PENDING (the first real load flips it to CONNECTED) and never seen on a
 * host. The onboarding scan makes one for every workspace, so it must not block a Shopify store's chat; turning
 * the Shopify chat on switches it off (siteChatDraftsToRetire).
 */
export function isWebchatDraft(row: SiteChatRow): boolean {
  return row.channel === "WEBCHAT" && row.connectionStatus === "PENDING" && !(row.platformMeta as any)?.webchatInstall?.lastHost;
}

/** The web chat drafts to switch off when `target` goes on: only for a Shopify chat (a Shopify workspace's rule). */
export function siteChatDraftsToRetire(facts: SiteChatFacts, target: { channel: SiteChatChannel }): SiteChatRow[] {
  if (target.channel !== "SHOPIFY_LIVE_CHAT") return [];
  return facts.rows.filter((r) => r.isActive && isWebchatDraft(r));
}

function shopDomainOf(raw: unknown): string | null {
  return typeof raw === "string" && raw.trim() ? raw.trim().toLowerCase() : null;
}

/** Everything the rule needs, in two reads. `db` is the caller's client or transaction. */
export async function readSiteChatFacts(db: any, tenantId: string): Promise<SiteChatFacts> {
  const [rows, integrations] = await Promise.all([
    db.channelAccount.findMany({
      where: { tenantId, channel: { in: [...SITE_CHAT_CHANNELS] } },
      select: { id: true, externalId: true, channel: true, isActive: true, connectionStatus: true, platformMeta: true },
      orderBy: { createdAt: "asc" },
    }),
    db.tenantIntegration.findMany({
      where: { tenantId, status: { in: ["CONNECTED", "ERROR"] }, integration: { slug: { in: ["shopify", "woocommerce"] } } },
      select: { status: true, config: true, integration: { select: { slug: true } } },
    }),
  ]);
  const shopifyRow = integrations.find((i: any) => i.integration?.slug === "shopify");
  const boundShop = (rows as SiteChatRow[])
    .filter((r) => r.channel === "SHOPIFY_LIVE_CHAT")
    .map((r) => shopDomainOf(readShopifyLiveChatConfig(r.platformMeta).shopDomain))
    .find(Boolean) ?? null;
  return {
    rows,
    shopify: !!shopifyRow || !!boundShop,
    shopDomain: shopDomainOf((shopifyRow?.config as any)?.shopDomain) ?? boundShop,
    woo: integrations.some((i: any) => i.integration?.slug === "woocommerce" && i.status === "CONNECTED"),
  };
}

export function toSiteChat(row: SiteChatRow, facts: SiteChatFacts): SiteChat {
  if (row.channel === "SHOPIFY_LIVE_CHAT") {
    const config = readShopifyLiveChatConfig(row.platformMeta);
    return {
      channel: "SHOPIFY_LIVE_CHAT",
      accountId: row.id,
      platform: "shopify",
      shopDomain: shopDomainOf(config.shopDomain),
      lastSeenHost: config.install?.storefrontDomains?.[0] ?? null,
      blocked: null,
    };
  }
  const host = (row.platformMeta as any)?.webchatInstall?.lastHost;
  return {
    channel: "WEBCHAT",
    accountId: row.id,
    platform: facts.woo ? "woocommerce" : "site",
    shopDomain: null,
    lastSeenHost: typeof host === "string" && host ? host : null,
    blocked: facts.shopify ? "shopify_app_embed" : null,
  };
}

/**
 * The status the settings screens draw. One chat per site (Omer, 2026-12-16): the web chat is the site chat of a
 * workspace without Shopify, and each Shopify shop has its own. `active` keeps its meaning for the web chat case and
 * names the first live shop otherwise; `activeShops` lists every live shop.
 */
export function siteChatStatusOf(facts: SiteChatFacts): SiteChatStatus {
  const live = facts.rows.filter(isSiteChatActive);
  const shops = live.filter((r) => r.channel === "SHOPIFY_LIVE_CHAT");
  const web = live.find((r) => r.channel === "WEBCHAT" && !(facts.shopify && isWebchatDraft(r)));
  const pick = (facts.shopify ? shops[0] ?? web : web ?? shops[0]) ?? null;
  return {
    active: pick ? toSiteChat(pick, facts) : null,
    activeShops: shops.map((r) => toSiteChat(r, facts)),
    inactive: facts.rows.filter((r) => !live.includes(r) || (r.channel === "WEBCHAT" && r !== pick)).map((r) => toSiteChat(r, facts)),
  };
}

export async function siteChatStatus(db: any, tenantId: string): Promise<SiteChatStatus> {
  return siteChatStatusOf(await readSiteChatFacts(db, tenantId));
}

/**
 * Why turning `target` on is refused, or null when it may go on. `accountId` is the row being turned on (absent
 * for a web chat about to be created). Turning a chat off is never asked here.
 */
export function siteChatRefusalOf(
  facts: SiteChatFacts,
  target: { channel: SiteChatChannel; accountId?: string | null },
): SiteChatRefusalBody | null {
  if (target.channel === "WEBCHAT" && facts.shopify) {
    return { error: SITE_CHAT_SHOPIFY_APP_EMBED, code: SITE_CHAT_SHOPIFY_APP_EMBED, shopDomain: facts.shopDomain };
  }
  // One chat per site: Shopify chats never block each other (each shop is its own site); the web chat and a Shopify
  // chat exclude each other. A web chat draft never blocks the Shopify chat: it goes off with it.
  const other = facts.rows.find((r) => {
    if (r.id === target.accountId || !isSiteChatActive(r)) return false;
    if (target.channel === "SHOPIFY_LIVE_CHAT") return r.channel === "WEBCHAT" && !isWebchatDraft(r);
    return true;
  });
  if (other) return { error: SITE_CHAT_IN_USE, code: SITE_CHAT_IN_USE, active: toSiteChat(other, facts) };
  return null;
}

/**
 * Throws SiteChatRefusedError when `target` may not go on. Otherwise returns the web chat drafts the caller switches
 * off in the same write (siteChatDraftsToRetire).
 */
export async function assertSiteChatMayActivate(
  db: any,
  tenantId: string,
  target: { channel: SiteChatChannel; accountId?: string | null },
): Promise<SiteChatRow[]> {
  const facts = await readSiteChatFacts(db, tenantId);
  const refusal = siteChatRefusalOf(facts, target);
  if (refusal) throw new SiteChatRefusedError(refusal);
  return siteChatDraftsToRetire(facts, target);
}
