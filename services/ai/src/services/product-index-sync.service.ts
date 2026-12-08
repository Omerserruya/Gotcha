/**
 * Keeps every connected store's product index (product-index.service) up to
 * date: a repeatable BullMQ tick, every 4 hours by default
 * (PRODUCT_INDEX_SYNC_CRON), reads each connected WooCommerce / Shopify
 * store's whole catalogue through its adapter and syncs it: only products
 * whose doc text changed are embedded again, gone products are removed.
 *
 * Started only when PRODUCT_INDEX_SEARCH is on: the table exists only after
 * its migration is applied, and the index is read only with the switch on.
 *
 * A product webhook can call upsertIndexedProduct / removeIndexedProduct
 * (product-index.service) for one product between ticks; that wiring is not
 * built yet.
 */
import { Queue } from "bullmq";
import { createWorker, prisma, withCrossTenantAccess, SHOPIFY_OPERATION } from "@chatcenter/shared";
import { loadConnection, withFreshCredentials } from "./connectors/integration-framework";
import { productIndexSearchOn, syncProductIndex, type SyncResult } from "./product-index.service";

const REDIS_URL = process.env.REDIS_URL || "redis://localhost:6379";
const QUEUE_NAME = "product-index-sync";
const SYNC_CRON = process.env.PRODUCT_INDEX_SYNC_CRON || "0 */4 * * *";

type Reader = (credentials: Record<string, any>, config: Record<string, any>) => Promise<{ storeKey: string; products: any[]; complete: boolean; currency?: string | null } | null>;

export interface IndexSyncDeps {
  stores?: () => Promise<Array<{ tenantId: string; slug: "woocommerce" | "shopify" }>>;
  load?: typeof loadConnection;
  readers?: Partial<Record<"woocommerce" | "shopify", Reader>>;
  sync?: typeof syncProductIndex;
  ensureWooHooks?: (tenantId: string) => Promise<unknown>;
  fresh?: typeof withFreshCredentials;
}

/** Every tenant's CONNECTED WooCommerce or Shopify store. */
async function connectedStores(): Promise<Array<{ tenantId: string; slug: "woocommerce" | "shopify" }>> {
  const where = { status: "CONNECTED", integration: { slug: { in: ["woocommerce", "shopify"] } } };
  const select = { tenantId: true, integration: { select: { slug: true } } };
  const rows: any[] = await withCrossTenantAccess(() => prisma.tenantIntegration.findMany({ where, select } as any));
  const seen = new Set<string>();
  const out: Array<{ tenantId: string; slug: "woocommerce" | "shopify" }> = [];
  for (const r of rows) {
    const slug = r?.integration?.slug;
    const key = `${r.tenantId}|${slug}`;
    if ((slug === "woocommerce" || slug === "shopify") && !seen.has(key)) { seen.add(key); out.push({ tenantId: r.tenantId, slug }); }
  }
  return out;
}

async function defaultReader(slug: "woocommerce" | "shopify"): Promise<Reader> {
  if (slug === "woocommerce") return (await import("./connectors/woocommerce.adapter")).readWooCatalogueForIndex;
  return (await import("./connectors/shopify.adapter")).readShopifyCatalogueForIndex;
}

/** One pass over every connected store, one at a time. A store that fails is logged; the next tick tries again. */
export async function syncAllProductIndexes(deps: IndexSyncDeps = {}): Promise<Array<{ tenantId: string; slug: string; result: SyncResult | null }>> {
  const stores = await (deps.stores ?? connectedStores)().catch((err: any) => { console.warn(`[product-index-sync] store list failed: ${err?.message ?? err}`); return []; });
  const out: Array<{ tenantId: string; slug: string; result: SyncResult | null }> = [];
  for (const s of stores) {
    try {
      const conn = await (deps.load ?? loadConnection)({ tenantId: s.tenantId, slug: s.slug, ...(s.slug === "shopify" ? { capability: SHOPIFY_OPERATION.CATALOG } : {}) });
      if (!conn) { out.push({ ...s, result: null }); continue; }
      const read = deps.readers?.[s.slug] ?? (await defaultReader(s.slug));
      // The token refreshed as executeAdapterTool does (Shopify's expiring tokens last about an hour).
      const got = await (deps.fresh ?? withFreshCredentials)(conn as any, s.slug, (credentials) => read(credentials, conn.config));
      if (!got) { out.push({ ...s, result: null }); continue; }
      const result = await (deps.sync ?? syncProductIndex)({ tenantId: s.tenantId, storeKey: got.storeKey, products: got.products, complete: got.complete, currency: got.currency ?? null });
      out.push({ ...s, result });
      // The store's product webhooks keep the copy current between ticks (WOO_PRODUCT_WEBHOOKS; Shopify's come
      // from the app's TOML). Checked here, so existing stores get them and a hook Woo disabled comes back.
      if (s.slug === "woocommerce") await (deps.ensureWooHooks ?? (await import("./product-copy-events.service")).ensureWooProductWebhooks)(s.tenantId).catch(() => undefined);
    } catch (err: any) {
      console.warn(`[product-index-sync] tenant=${s.tenantId} ${s.slug} failed: ${err?.message ?? err}`);
      out.push({ ...s, result: null });
    }
  }
  return out;
}

let started = false;
export async function startProductIndexScheduler(): Promise<void> {
  if (started || !productIndexSearchOn()) return;
  started = true;
  const queue = new Queue(QUEUE_NAME, { connection: { url: REDIS_URL } });
  // BullMQ dedupes by the repeat key: restarts and extra replicas do not stack schedules.
  await queue
    .add("sync-tick", { type: "sync_tick" }, { repeat: { pattern: SYNC_CRON }, removeOnComplete: { count: 10 }, removeOnFail: { count: 20 } })
    .catch((err) => console.error("[product-index-sync] failed to schedule tick:", err?.message));
  // Spans tenants (each row is written with its own tenantId). One tick at a time.
  createWorker(QUEUE_NAME, async () => {
    const r = await syncAllProductIndexes();
    console.log(`[product-index-sync] tick: ${r.map((x) => `${x.tenantId}:${x.slug}:${x.result ? `${x.result.total}/${x.result.embedded}/-${x.result.removed}` : "skipped"}`).join(" ") || "no stores"}`);
  }, 1);
  console.log(`[product-index-sync] scheduler started (cron="${SYNC_CRON}")`);
}
