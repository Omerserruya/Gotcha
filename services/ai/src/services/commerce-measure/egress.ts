/**
 * The bot's replies, with the tenant's store links tagged (links.ts), where every engine's reply leaves this service:
 * POST /api/ai-bot/reply (v2 and the legacy path, for WhatsApp, Instagram, the website widget and Shopify chat alike)
 * and, on the lines that have it, POST /api/ai-bot/v3/turn (after the turn's last gate: the tag never changes what the
 * gate or the audit saw). The cross-sell cards the widget route writes itself are tagged where they are built.
 * Sandbox turns call the engine directly and are never tagged.
 *
 * Never in the way of a reply: any failure here sends the reply as it was.
 */
import { prisma } from "@chatcenter/shared";
import { hostKey, hostOf, tagMetadataLinks, tagStoreLinks, tagUrl, type LinkTags, type StoreHosts } from "./links";
import { commerceStore } from "./store";
import { listChannels } from "../shopify-live-chat.service";

const HOSTS_TTL_MS = 5 * 60_000;
const hostsCache = new Map<string, { until: number; hosts: Set<string> }>();

/** Tests only. */
export function clearStoreHostsCache(): void { hostsCache.clear(); }

/** The tenant's own store and site hosts: the Woo store, the Shopify shop and its storefront domains, the website. */
export async function storeHostsFor(tenantId: string, db: any = prisma, shopifyChannels = listChannels): Promise<Set<string>> {
  const hit = hostsCache.get(tenantId);
  if (hit && hit.until > Date.now()) return hit.hosts;
  const hosts = new Set<string>();
  const add = (v: unknown) => { const h = typeof v === "string" ? hostOf(v) : null; if (h) hosts.add(h); };
  const [integrations, profile, connections, channels] = await Promise.all([
    db.tenantIntegration.findMany({
      where: { tenantId, status: "CONNECTED", integration: { slug: { in: ["woocommerce", "shopify"] } } },
      select: { config: true },
    }).catch(() => []),
    db.businessProfile.findUnique({ where: { tenantId }, select: { websiteDomain: true } }).catch(() => null),
    db.commerceConnection?.findMany
      ? db.commerceConnection.findMany({ where: { tenantId, status: { in: ["CONNECTED", "BILLING_PENDING"] } }, select: { shopDomain: true } }).catch(() => [])
      : Promise.resolve([]),
    shopifyChannels(tenantId).catch(() => [] as any[]),
  ]);
  for (const i of integrations as any[]) {
    const c = (i?.config ?? {}) as any;
    add(c.storeUrl); add(c.shopDomain); add(c.primaryDomain); add(c.primary_domain);
  }
  add((profile as any)?.websiteDomain);
  for (const c of connections as any[]) add(c?.shopDomain);
  for (const ch of channels as any[]) {
    add(ch?.config?.shopDomain);
    for (const d of ch?.config?.install?.storefrontDomains ?? []) add(d);
  }
  for (const h of [...hosts]) if (!hostKey(h)) hosts.delete(h);
  hostsCache.set(tenantId, { until: Date.now() + HOSTS_TTL_MS, hosts });
  return hosts;
}

export interface TaggableReply {
  reply: string | null;
  interimMessages?: string[];
  structuredMessages?: Array<{ messageType: string; body: string; metadata: Record<string, unknown> }>;
}

/** The conversation's channel, tenant-scoped; null for a conversation that is not this tenant's. */
export async function conversationChannel(tenantId: string, conversationId: string, db: any = prisma): Promise<string | null> {
  const conv = await db.conversation.findFirst({ where: { id: conversationId, tenantId }, select: { channel: true } });
  return conv ? String(conv.channel) : null;
}

/** Tag one reply's text, its interim lines and its cards' links. Returns a new object. */
export function tagReply<T extends TaggableReply>(result: T, hosts: StoreHosts, tags: LinkTags): { result: T; tagged: number } {
  let tagged = 0;
  const text = (s: string) => { const r = tagStoreLinks(s, hosts, tags); tagged += r.tagged; return r.text; };
  const out: T = { ...result };
  if (typeof result.reply === "string") out.reply = text(result.reply);
  if (Array.isArray(result.interimMessages)) out.interimMessages = result.interimMessages.map((m) => (typeof m === "string" ? text(m) : m));
  if (Array.isArray(result.structuredMessages)) {
    out.structuredMessages = result.structuredMessages.map((m) => {
      const r = tagMetadataLinks(m.metadata, hosts, tags);
      tagged += r.tagged;
      return { ...m, body: typeof m.body === "string" ? text(m.body) : m.body, metadata: r.value };
    });
  }
  return { result: out, tagged };
}

/** The /reply route's step: the reply with its store links tagged, or the reply unchanged on any failure. */
export async function tagBotReply<T extends TaggableReply>(tenantId: string, conversationId: string, result: T, db: any = prisma): Promise<T> {
  try {
    const hasText = !!result.reply || !!result.interimMessages?.length || !!result.structuredMessages?.length;
    if (!hasText) return result;
    const hosts = await storeHostsFor(tenantId, db);
    if (!hosts.size) return result;
    const channel = await conversationChannel(tenantId, conversationId, db);
    if (!channel) return result;
    // A token is minted only for a reply that has a store link in it.
    if (!tagReply(result, hosts, { channel, token: null }).tagged) return result;
    const token = await commerceStore().linkToken(tenantId, conversationId, channel).catch(() => null);
    const r = tagReply(result, hosts, { channel, token });
    if (r.tagged) console.log(`[commerce] tagged ${r.tagged} store link(s) conv=${conversationId}`);
    return r.result;
  } catch (err) {
    console.warn(`[commerce] link tagging skipped conv=${conversationId}:`, (err as Error)?.message);
    return result;
  }
}

/** One link the chat hands out (the widget's add-to-cart link), tagged; unchanged on any failure. */
export async function tagLinkForConversation(tenantId: string, conversationId: string, channel: string, url: string): Promise<string> {
  try {
    const hosts = await storeHostsFor(tenantId);
    if (!tagUrl(url, hosts, { channel, token: null })) return url;
    const token = await commerceStore().linkToken(tenantId, conversationId, channel).catch(() => null);
    return tagUrl(url, hosts, { channel, token }) ?? url;
  } catch {
    return url;
  }
}
